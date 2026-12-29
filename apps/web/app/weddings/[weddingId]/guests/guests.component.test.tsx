import { directoryMessages } from "../../../../lib/guest-directory-messages";
import { defaultGuestLabels } from "@vowora/contracts";
import { labelMessages } from "../../../../lib/guest-label-messages";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { guestMessages } from "../../../../lib/guest-messages";
import { GuestEditor } from "./editor";
import { Guests } from "./guests";
import { Manager } from "./manager";

vi.mock("../../../../components/app-shell", () => ({
  useNavigationPromptOpen: () => false,
  useWorkspaceNavigationGuard: () => null,
}));
afterEach(() => vi.unstubAllGlobals());
const weddingId = "019a1f5e-70a0-7000-8000-000000000002";
const group = {
  id: "019a1f5e-70a0-7000-8000-000000000003",
  name: "Synthetic",
  adults: 1,
  children: 2,
  confirmed: true,
  version: 1,
};
const meta = { correlationId: weddingId };
const zero = { adults: 0, children: 0, total: 0 };
const data = {
  catalog: {
    labels: [],
    version: 0,
    plannerManagement: false,
    canManageParts: false,
    canGrant: false,
    assigned: [],
  },
  items: [],
  editable: false,
  exportable: false,
  matchingGroups: 0,
  attendance: [],
  dietary: [],
  totals: { confirmed: zero, unconfirmed: zero, listed: zero },
  nextCursor: null,
};
const props = { api: "/guests", tag: "scope", restoreFocus: vi.fn() };
it("distinguishes loading, recovery and an empty view without creation access", async () => {
  let end!: (response: Response) => void;
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          end = resolve;
        }),
    )
    .mockResolvedValueOnce(Response.json({ data, meta }));
  vi.stubGlobal("fetch", fetch);
  render(<Guests weddingId={weddingId} tag="session" locale="en" />);
  expect(screen.getByRole("status")).toHaveTextContent("Loading guests");
  end(new Response(null, { status: 503 }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not load guests",
  );
  fireEvent.click(screen.getByText("Try again"));
  await screen.findByText("No guest groups yet");
  expect(screen.queryByText("Add group")).not.toBeInTheDocument();
});
it("retries a linked group after directory failure and respects dismissal", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ data, meta }))
    .mockResolvedValueOnce(
      Response.json({
        data: { ...group, catalog: { version: 0, labels: [] } },
        meta,
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ data, meta }));
  vi.stubGlobal("fetch", fetch);
  render(
    <Guests
      weddingId={weddingId}
      tag="session"
      locale="en"
      initialGroup={group.id}
    />,
  );
  fireEvent.click(await screen.findByText("Try again"));
  expect(await screen.findByRole("dialog", { name: group.name })).toBeVisible();
  expect(fetch.mock.calls[2][0]).toBe(
    "/api/v1/weddings/" + weddingId + "/guests/" + group.id,
  );
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent(window, new Event("focus"));
  fireEvent.click(await screen.findByText("Try again"));
  await screen.findByText("No guest groups yet");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(5);
});
it.each(["en", "nl", "de", "fr"] as const)(
  "preserves the draft with localized validation in %s",
  (locale) => {
    const l = guestMessages[locale];
    render(
      <GuestEditor
        {...props}
        locale={locale}
        group={group}
        onClose={vi.fn()}
      />,
    );
    const children = screen.getByRole("textbox", { name: l.children });
    fireEvent.change(children, { target: { value: "-1" } });
    fireEvent.click(screen.getByText(l.save));
    expect(children).toHaveFocus();
    expect(children).toHaveAttribute("aria-invalid", "true");
    expect(children).toHaveAccessibleDescription(l.invalidCount);
    expect(screen.getByRole("textbox", { name: l.name })).toHaveValue(
      group.name,
    );
  },
);
it("replays one pending creation with the same request ID only after reconnection", async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(Response.json({ data: group, meta }));
  const onClose = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("navigator", { ...navigator, onLine: false });
  render(
    <GuestEditor {...props} group={undefined} onClose={onClose} locale="en" />,
  );
  for (const [name, value] of [
    ["Group name", group.name],
    ["Adults", "1"],
    ["Children", "2"],
  ])
    fireEvent.change(screen.getByRole("textbox", { name }), {
      target: { value },
    });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByText("Save group"));
  await screen.findByText(/Offline/);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent(window, new Event("online"));
  await waitFor(() => expect(onClose).toHaveBeenCalledWith("saved"));
  expect(fetch.mock.calls[0][1].body).toBe(fetch.mock.calls[1][1].body);
});
it("retries a disjoint update with the current version and preserves a concurrent rename", async () => {
  const current = { ...group, name: "Renamed", version: 2 };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: current, meta }))
    .mockResolvedValueOnce(
      Response.json({ data: { ...current, adults: 4, version: 3 }, meta }),
    );
  vi.stubGlobal("fetch", fetch);
  const onClose = vi.fn();
  render(
    <GuestEditor {...props} group={group} onClose={onClose} locale="en" />,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Adults" }), {
    target: { value: "4" },
  });
  fireEvent.click(screen.getByText("Save group"));
  await waitFor(() => expect(onClose).toHaveBeenCalledWith("saved"));
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({
    name: "Renamed",
    adults: 4,
    children: 2,
    confirmed: true,
    expectedVersion: 2,
  });
});

it("consumes a reconnect attempt even if the draft needs correction, then waits for Save", async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(
      Response.json({ data: { ...group, children: 4, version: 2 }, meta }),
    );
  const onClose = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("navigator", { ...navigator, onLine: false });
  render(
    <GuestEditor {...props} group={group} onClose={onClose} locale="en" />,
  );
  const children = screen.getByRole("textbox", { name: "Children" });
  fireEvent.change(children, { target: { value: "3" } });
  fireEvent.click(screen.getByText("Save group"));
  await screen.findByText(/Offline/);
  fireEvent.change(children, { target: { value: "" } });
  vi.stubGlobal("navigator", { ...navigator, onLine: true });
  fireEvent(window, new Event("online"));
  expect(children).toHaveFocus();
  expect(children).toHaveAttribute("aria-invalid", "true");
  expect(screen.queryByText(/Offline/)).not.toBeInTheDocument();
  fireEvent.change(children, { target: { value: "4" } });
  fireEvent(window, new Event("offline"));
  fireEvent(window, new Event("online"));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Save group"));
  await waitFor(() => expect(onClose).toHaveBeenCalledWith("saved"));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(JSON.parse(fetch.mock.calls[1][1].body).children).toBe(4);
});

it("retains explicit reversals through consecutive network failures until Use saved values", async () => {
  const committed = {
    ...group,
    name: "Changed",
    adults: 5,
    children: 0,
    confirmed: false,
    version: 2,
  };
  const newer = { ...committed, name: "Renamed", confirmed: true, version: 3 };
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError())
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: committed, meta }))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: newer, meta }))
    .mockResolvedValueOnce(
      Response.json({ data: { ...newer, children: 4, version: 4 }, meta }),
    );
  vi.stubGlobal("fetch", fetch);
  const onClose = vi.fn();
  render(
    <GuestEditor {...props} group={group} onClose={onClose} locale="en" />,
  );
  const name = screen.getByRole("textbox", { name: "Group name" });
  const adults = screen.getByRole("textbox", { name: "Adults" });
  const children = screen.getByRole("textbox", { name: "Children" });
  const checkbox = screen.getByRole("checkbox");
  const save = screen.getByText("Save group");
  for (const values of [committed, group]) {
    fireEvent.change(name, { target: { value: values.name } });
    fireEvent.change(adults, { target: { value: String(values.adults) } });
    fireEvent.change(children, { target: { value: String(values.children) } });
    fireEvent.click(checkbox);
    fireEvent.click(save);
    await screen.findByText(guestMessages.en.saveError);
  }
  fireEvent.click(save);
  await screen.findByText(guestMessages.en.conflict);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(onClose).not.toHaveBeenCalled();
  expect(name).toHaveValue(group.name);
  expect(adults).toHaveValue("1");
  expect(children).toHaveValue("2");
  expect(checkbox).toBeChecked();

  fireEvent.click(screen.getByText("Use saved values"));
  expect(name).toHaveValue(committed.name);
  expect(checkbox).not.toBeChecked();
  fireEvent.change(children, { target: { value: "4" } });
  fireEvent.click(save);
  await waitFor(() => expect(onClose).toHaveBeenCalledWith("saved"));
  expect(JSON.parse(fetch.mock.calls[6][1].body)).toEqual({
    name: "Renamed",
    adults: 5,
    children: 4,
    confirmed: true,
    expectedVersion: 3,
  });
});

it("still merges untouched fields after editing an interrupted save", async () => {
  const current = { ...group, name: "Renamed", confirmed: false, version: 2 };
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: current, meta }))
    .mockResolvedValueOnce(
      Response.json({ data: { ...current, adults: 3, version: 3 }, meta }),
    );
  vi.stubGlobal("fetch", fetch);
  const onClose = vi.fn();
  render(
    <GuestEditor {...props} group={group} onClose={onClose} locale="en" />,
  );
  const adults = screen.getByRole("textbox", { name: "Adults" });
  fireEvent.change(adults, { target: { value: "2" } });
  fireEvent.click(screen.getByText("Save group"));
  await screen.findByText(guestMessages.en.saveError);
  fireEvent.change(adults, { target: { value: "3" } });
  fireEvent.click(screen.getByText("Save group"));
  await waitFor(() => expect(onClose).toHaveBeenCalledWith("saved"));
  expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({
    name: "Renamed",
    adults: 3,
    children: 2,
    confirmed: false,
    expectedVersion: 2,
  });
});

it("reviews a possible reversal when an automatic merge loses its response", async () => {
  const renamed = { ...group, name: "Renamed", version: 2 };
  const reversed = { ...renamed, children: 1, version: 4 };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: renamed, meta }))
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: reversed, meta }));
  vi.stubGlobal("fetch", fetch);
  const onClose = vi.fn();
  render(
    <GuestEditor {...props} group={group} onClose={onClose} locale="en" />,
  );
  const adults = screen.getByRole("textbox", { name: "Adults" });
  fireEvent.change(adults, { target: { value: "5" } });
  fireEvent.click(screen.getByText("Save group"));
  await screen.findByText(guestMessages.en.saveError);
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toMatchObject({
    name: "Renamed",
    expectedVersion: 2,
    adults: 5,
  });
  fireEvent.click(screen.getByText("Save group"));
  await screen.findByText(guestMessages.en.conflict);
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(onClose).not.toHaveBeenCalled();
  expect(adults).toHaveValue("5");
  expect(screen.getByRole("textbox", { name: "Children" })).toHaveValue("1");
  fireEvent.click(screen.getByText("Use saved values"));
  expect(adults).toHaveValue("1");
});

it("does not mistake fields first edited after a failed save for reversed changes", async () => {
  const current = { ...group, adults: 3, name: "Renamed", version: 3 };
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: current, meta }))
    .mockResolvedValueOnce(
      Response.json({ data: { ...current, children: 4, version: 4 }, meta }),
    );
  vi.stubGlobal("fetch", fetch);
  const onClose = vi.fn();
  render(
    <GuestEditor {...props} group={group} onClose={onClose} locale="en" />,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Adults" }), {
    target: { value: "3" },
  });
  fireEvent.click(screen.getByText("Save group"));
  await screen.findByText(guestMessages.en.saveError);
  fireEvent.change(screen.getByRole("textbox", { name: "Children" }), {
    target: { value: "4" },
  });
  fireEvent.click(screen.getByText("Save group"));
  await waitFor(() => expect(onClose).toHaveBeenCalledWith("saved"));
  expect(JSON.parse(fetch.mock.calls[3][1].body)).toMatchObject({
    name: "Renamed",
    adults: 3,
    children: 4,
    expectedVersion: 3,
  });
});

it("retains a pending field when the server briefly matches it between two lost responses", async () => {
  const committed = { ...group, confirmed: false, version: 2 };
  const reversed = { ...group, version: 3 };
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: committed, meta }))
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: reversed, meta }));
  vi.stubGlobal("fetch", fetch);
  const onClose = vi.fn();
  render(
    <GuestEditor {...props} group={group} onClose={onClose} locale="en" />,
  );
  const confirmed = screen.getByRole("checkbox");
  fireEvent.click(confirmed);
  const save = screen.getByText("Save group");
  fireEvent.click(save);
  await screen.findByText(guestMessages.en.saveError);
  fireEvent.click(save);
  await screen.findByText(guestMessages.en.saveError);
  fireEvent.click(save);
  await screen.findByText(guestMessages.en.conflict);
  expect(confirmed).not.toBeChecked();
  expect(fetch).toHaveBeenCalledTimes(6);
  expect(onClose).not.toHaveBeenCalled();
});

it.each(["conflict", "lost response"])(
  "preserves a matching name through an automatic retry followed by %s",
  async (outcome) => {
    const matched = { ...group, name: "Agreed", version: 2 };
    const reversed = { ...group, children: 1, version: 3 };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ data: matched, meta }));
    if (outcome === "lost response")
      fetch.mockRejectedValueOnce(new TypeError());
    fetch
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ data: reversed, meta }));
    vi.stubGlobal("fetch", fetch);
    const onClose = vi.fn();
    render(
      <GuestEditor {...props} group={group} onClose={onClose} locale="en" />,
    );
    const name = screen.getByRole("textbox", { name: "Group name" });
    const adults = screen.getByRole("textbox", { name: "Adults" });
    const save = screen.getByText("Save group");
    fireEvent.change(name, { target: { value: "Agreed" } });
    fireEvent.change(adults, { target: { value: "4" } });
    fireEvent.click(save);
    if (outcome === "lost response") {
      await screen.findByText(guestMessages.en.saveError);
      fireEvent.click(save);
    }
    await screen.findByText(guestMessages.en.conflict);
    expect(name).toHaveValue("Agreed");
    expect(adults).toHaveValue("4");
    expect(screen.getByRole("textbox", { name: "Children" })).toHaveValue("1");
    expect(onClose).not.toHaveBeenCalled();
  },
);

it("does not count a name already matched before the lost PATCH as changed by that PATCH", async () => {
  const matched = { ...group, name: "Agreed", version: 2 };
  const newer = { ...matched, adults: 4, children: 1, version: 4 };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: matched, meta }))
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: newer, meta }))
    .mockResolvedValueOnce(
      Response.json({ data: { ...newer, name: "Updated", version: 5 }, meta }),
    );
  vi.stubGlobal("fetch", fetch);
  const onClose = vi.fn();
  render(
    <GuestEditor {...props} group={group} onClose={onClose} locale="en" />,
  );
  const name = screen.getByRole("textbox", { name: "Group name" });
  const save = screen.getByText("Save group");
  fireEvent.change(name, { target: { value: "Agreed" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Adults" }), {
    target: { value: "4" },
  });
  fireEvent.click(save);
  await screen.findByText(guestMessages.en.saveError);
  fireEvent.change(name, { target: { value: "Updated" } });
  fireEvent.click(save);
  await waitFor(() => expect(onClose).toHaveBeenCalledWith("saved"));
  expect(JSON.parse(fetch.mock.calls[5][1].body)).toMatchObject({
    name: "Updated",
    adults: 4,
    children: 1,
    expectedVersion: 4,
  });
});

it.each(["en", "nl", "de", "fr"] as const)(
  "shows ordered, localized parts and the separate hidden filter in %s",
  async (locale) => {
    const l = labelMessages[locale];
    const labels = defaultGuestLabels();
    labels[4].hidden = true;
    labels[5].hidden = true;
    const catalog = { ...data.catalog, labels, assigned: ["vegan"] };
    const details = {
      labels: ["dinner", "ceremony"],
      people: [],
      dietary: [{ id: "vegan", count: 1 }],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          data: { ...data, catalog, items: [{ ...group, details }] },
          meta,
        }),
      ),
    );
    render(<Guests weddingId={weddingId} tag="session" locale={locale} />);
    const summary = await screen.findByRole("rowheader");
    expect(summary.textContent!.indexOf(l.ceremony)).toBeLessThan(
      summary.textContent!.indexOf(l.dinner),
    );
    expect(summary).toHaveTextContent(l.vegan);
    expect(summary).not.toHaveTextContent(l.full);
    fireEvent.click(screen.getByText(l.filter));
    const section = screen.getByRole("group", { name: l.hidden });
    expect(section).toHaveTextContent(l.vegan);
    expect(section).not.toHaveTextContent(l.vegetarian);
    expect(screen.queryByText(l.manage)).not.toBeInTheDocument();
  },
);

it("keeps overlapping attendance edits for review and shows the latest saved parts", async () => {
  const catalog = { ...data.catalog, labels: defaultGuestLabels() };
  const details = { labels: ["reception"], people: [], dietary: [] };
  const saved = {
    ...group,
    version: 2,
    details,
    catalog: { labels: catalog.labels, version: catalog.version },
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: saved, meta }));
  vi.stubGlobal("fetch", fetch);
  render(
    <GuestEditor
      {...props}
      locale="en"
      catalog={catalog}
      group={group}
      onClose={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByText(labelMessages.en.details));
  const dinner = screen.getByRole("checkbox", { name: /Dinner/ });
  fireEvent.click(dinner);
  fireEvent.click(screen.getByText("Save group"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Reception");
  expect(dinner).toBeChecked();
  expect(fetch).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByText("Use saved values"));
  expect(dinner).not.toBeChecked();
  expect(screen.getByRole("checkbox", { name: /Reception/ })).toBeChecked();
});

it.each(["en", "nl", "de", "fr"] as const)(
  "associates dietary and optional person validation with each input in %s",
  (locale) => {
    const catalog = { ...data.catalog, labels: defaultGuestLabels() };
    const l = labelMessages[locale];
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(
      <GuestEditor
        {...props}
        locale={locale}
        catalog={catalog}
        group={group}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText(l.details));
    fireEvent.click(screen.getByText(l.addAdult));
    const vegan = screen.getByRole("spinbutton", { name: new RegExp(l.vegan) });
    const person = screen.getByRole("textbox", { name: l.personName });
    fireEvent.change(person, { target: { value: "  " } });
    fireEvent.input(vegan, { target: { value: "-1" } });
    fireEvent.click(screen.getByText(guestMessages[locale].save));
    expect(vegan).toHaveFocus();
    expect(vegan).toHaveValue(-1);
    expect(vegan).toHaveAccessibleDescription(
      l.range.replace("{min}", "0").replace("{max}", "3"),
    );
    expect(person).toHaveAccessibleDescription(l.invalidName);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("retains a saved hidden assignment, showing the rejected increase and the allowed proposal", async () => {
  const catalog = { ...data.catalog, labels: defaultGuestLabels() };
  const latest = defaultGuestLabels();
  latest[4].hidden = true;
  const details = {
    labels: ["dinner"],
    people: [],
    dietary: [{ id: "vegan", count: 1 }],
  };
  const current = {
    ...group,
    details,
    catalog: { labels: latest, version: 1 },
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: current, meta }))
    .mockResolvedValueOnce(
      Response.json({ data: { ...group, details, version: 2 }, meta }),
    );
  vi.stubGlobal("fetch", fetch);
  const onClose = vi.fn();
  render(
    <GuestEditor
      {...props}
      locale="en"
      catalog={catalog}
      group={{ ...group, details }}
      onClose={onClose}
    />,
  );
  fireEvent.click(screen.getByText(labelMessages.en.details));
  const vegan = screen.getByRole("spinbutton", { name: /Vegan/ });
  fireEvent.input(vegan, { target: { value: "2" } });
  const save = screen.getByText("Save group");
  fireEvent.click(save);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Vegan × 2");
  expect(alert).toHaveTextContent("Vegan (Hidden labels) × 1");
  expect(save).toBeDisabled();
  expect(vegan).toHaveValue(1);
  fireEvent.click(screen.getByText(labelMessages.en.accept));
  fireEvent.click(save);
  await waitFor(() => expect(onClose).toHaveBeenCalledWith("saved"));
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toMatchObject({
    catalogVersion: 1,
    details,
  });
});

it("displays an overlapping saved allergy even if the draft has no such category", async () => {
  const catalog = { ...data.catalog, labels: defaultGuestLabels() };
  const custom = {
    id: weddingId,
    name: "Allergy",
    type: "dietary",
    hidden: false,
    color: "#123456",
  };
  const details = {
    labels: [],
    people: [],
    dietary: [{ id: custom.id, count: 1 }],
  };
  const current = {
    ...group,
    version: 2,
    details,
    catalog: { labels: [...catalog.labels, custom], version: 1 },
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ data: current, meta }));
  vi.stubGlobal("fetch", fetch);
  render(
    <GuestEditor
      {...props}
      locale="en"
      catalog={catalog}
      group={group}
      onClose={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByText(labelMessages.en.details));
  fireEvent.input(screen.getByRole("spinbutton", { name: /Vegan/ }), {
    target: { value: "2" },
  });
  const save = screen.getByText("Save group");
  fireEvent.click(save);
  expect(await screen.findByRole("alert")).toHaveTextContent("Allergy × 1");
  expect(save).toBeDisabled();
  fireEvent.click(screen.getByText("Use saved values"));
  expect(screen.getByRole("spinbutton", { name: /Allergy/ })).toHaveValue(1);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("shows unresolved identifiers and quantities and never writes an incomplete snapshot", () => {
  const catalog = { ...data.catalog, labels: defaultGuestLabels() };
  const details = {
    labels: [],
    people: [],
    dietary: [{ id: weddingId, count: 2 }],
  };
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  render(
    <GuestEditor
      {...props}
      locale="en"
      catalog={catalog}
      group={{ ...group, details }}
      onClose={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByText(labelMessages.en.details));
  expect(screen.getByRole("alert")).toHaveTextContent(weddingId + " × 2");
  fireEvent.click(screen.getByText("Save group"));
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["en", "nl", "de", "fr"] as const)(
  "reviews localised affected parts including hidden ones and cancels without a write in %s",
  async (locale) => {
    const l = labelMessages[locale];
    const labels = defaultGuestLabels();
    labels[2].hidden = true;
    const catalog = {
      ...data.catalog,
      canGrant: true,
      canManageParts: true,
      plannerManagement: true,
      labels,
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ data: { ...data, editable: true, catalog }, meta }),
      );
    vi.stubGlobal("fetch", fetch);
    render(<Guests weddingId={weddingId} tag="session" locale={locale} />);
    fireEvent.click(await screen.findByText(l.manage));
    fireEvent.click(screen.getByRole("checkbox", { name: l.grant }));
    const dialog = screen.getByRole("dialog", { name: l.disable });
    expect(dialog).toHaveAccessibleDescription(l.disableInfo);
    expect(dialog).toHaveTextContent(l.affected);
    expect(dialog).toHaveTextContent(l.dinner);
    expect(dialog).toHaveTextContent(l.hidden);
    fireEvent.click(screen.getByText(guestMessages[locale].cancel));
    expect(screen.getByRole("checkbox", { name: l.grant })).toBeChecked();
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it.each(["order", "delete"])(
  "retains an offline %s through Stay and retries the original command exactly once",
  async (action) => {
    const labels = defaultGuestLabels();
    labels.push({ ...labels[0], id: weddingId, name: "Tea" });
    const catalog = {
      ...data.catalog,
      labels,
      version: 4,
      canManageParts: true,
    };
    const close = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(<Manager {...props} locale="en" catalog={catalog} close={close} />);
    if (action === "delete") {
      const removal = { groups: [], preview: "a".repeat(64) };
      fetch.mockResolvedValueOnce(
        Response.json({ data: { version: 4, removal }, meta }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Delete label · Tea" }),
      );
      await screen.findByText("Confirm deletion");
      fetch.mockClear();
    }
    fetch
      .mockRejectedValueOnce(new TypeError())
      .mockResolvedValueOnce(Response.json({ data: { version: 5 }, meta }));
    vi.stubGlobal("navigator", { ...navigator, onLine: false });
    const name =
      action === "delete" ? "Confirm deletion" : "Move earlier · Dinner";
    fireEvent.click(screen.getByRole("button", { name }));
    await screen.findByText(/Offline/);
    fireEvent.click(screen.getByText("Close"));
    fireEvent.click(screen.getByText("Stay"));
    expect(close).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.stubGlobal("navigator", { ...navigator, onLine: true });
    fireEvent(window, new Event("online"));
    fireEvent(window, new Event("online"));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({
      expectedVersion: 4,
      change: { action },
    });
  },
);

it("undo carries the opening order, returned version and session and respects revoked access", async () => {
  const labels = defaultGuestLabels();
  const catalog = { ...data.catalog, labels, version: 4, canManageParts: true };
  const snapshot = (version: number) =>
    Response.json({
      data: { ...data, editable: true, catalog: { ...catalog, version } },
      meta,
    });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(snapshot(4))
    .mockResolvedValueOnce(Response.json({ data: { version: 5 }, meta }))
    .mockResolvedValueOnce(snapshot(5))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  render(<Guests weddingId={weddingId} tag="session" locale="en" />);
  fireEvent.click(await screen.findByText("Manage labels"));
  fireEvent.click(
    screen.getByRole("button", { name: "Move earlier · Dinner" }),
  );
  fireEvent.click(await screen.findByText(labelMessages.en.undo));
  await screen.findByText(guestMessages.en.denied);
  expect(screen.queryByText(labelMessages.en.undo)).not.toBeInTheDocument();
  expect(screen.getByText(labelMessages.en.unavailable)).toBeInTheDocument();
  const [, request] = fetch.mock.calls[3];
  expect(request.headers["x-vowora-guest-session"]).toBe("session");
  expect(JSON.parse(request.body)).toEqual({
    expectedVersion: 5,
    change: {
      action: "order",
      parts: ["ceremony", "reception", "dinner", "dance"],
    },
  });
});

const directory = {
  ...data,
  exportable: true,
  editable: true,
  catalog: { ...data.catalog, labels: defaultGuestLabels() },
  items: [group],
  matchingGroups: 1,
  dietary: [{ id: "vegan", confirmed: 3, unconfirmed: 0 }],
};

it("cancels a stale preview check on return and never exposes a denied directory", async () => {
  let finish!: (response: Response) => void;
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: directory, meta }))
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  render(<Guests weddingId={weddingId} tag="session" locale="en" />);
  const button = await screen.findByText(directoryMessages.en.preview);
  fireEvent.click(screen.getByText(directoryMessages.en.categories));
  expect(document.querySelector(".guest-categories")).toHaveTextContent(
    /Vegan.*Confirmed 3/,
  );
  fireEvent.click(button);
  expect(document.querySelector(".guest-categories")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  await screen.findByText(guestMessages.en.denied);
  expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  await act(async () => finish(Response.json({ data: directory, meta })));
  expect(screen.queryByText(directoryMessages.en.categories)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.body).not.toHaveTextContent(group.name);
});

it("does not restore a removed label or transfer its focus to another filter", async () => {
  const hidden = {
    ...directory,
    catalog: {
      ...directory.catalog,
      version: 1,
      labels: directory.catalog.labels.map((label) =>
        label.id === "vegan" ? { ...label, hidden: true } : label,
      ),
    },
    dietary: [],
  };
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: directory, meta }))
      .mockResolvedValueOnce(Response.json({ data: hidden, meta }))
      .mockResolvedValueOnce(new Response(null, { status: 403 })),
  );
  render(<Guests weddingId={weddingId} tag="session" locale="en" />);
  fireEvent.click(await screen.findByText(labelMessages.en.filter));
  const vegan = screen.getByRole("checkbox", { name: /Vegan/ });
  vegan.focus();
  expect(vegan).toHaveFocus();
  fireEvent(window, new Event("focus"));
  const remaining = await screen.findByRole("checkbox", { name: /Vegetarian/ });
  expect(screen.queryByRole("checkbox", { name: /Vegan/ })).toBeNull();
  expect(document.body).toHaveFocus();
  remaining.focus();
  fireEvent(window, new Event("focus"));
  await screen.findByText(guestMessages.en.denied);
  expect(remaining).not.toBeInTheDocument();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("withholds the export draft and count until a fresh directory response", async () => {
  const snapshot = () => Response.json({ data: directory, meta });
  let finish!: (response: Response) => void;
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(Response.json({ data: { matchingGroups: 1 }, meta }))
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
  vi.stubGlobal("fetch", fetch);
  render(<Guests weddingId={weddingId} tag="session" locale="en" />);
  const d = directoryMessages.en;
  fireEvent.click(await screen.findByText(d.preview));
  const check = await screen.findByRole("button", { name: d.check });
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "Private search" } });
  fireEvent.click(screen.getByRole("checkbox", { name: d.capacity }));
  fireEvent.click(check);
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent(d.results + " · 1"),
  );
  fireEvent(window, new Event("focus"));
  expect(search).toHaveValue("");
  expect(search).toHaveAttribute("readonly");
  expect(check).toBeDisabled();
  expect(screen.getByRole("checkbox", { name: d.capacity })).not.toBeChecked();
  expect(screen.getByRole("dialog")).toHaveTextContent(
    guestMessages.en.loading,
  );
  expect(document.body).not.toHaveTextContent(
    /Vegan|Synthetic|Matching groups/,
  );
  await act(async () => finish(snapshot()));
  expect(check).toBeEnabled();
  expect(search).toHaveValue("Private search");
  expect(screen.getByRole("checkbox", { name: d.capacity })).toBeChecked();
  expect(screen.queryByRole("status")).toBeNull();
});

it("aborts an in-flight export check on revalidation and ignores a late count", async () => {
  const snapshot = () => Response.json({ data: directory, meta });
  let finish!: (response: Response) => void;
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(snapshot())
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(
      Response.json({ data: { matchingGroups: 0 }, meta }),
    );
  vi.stubGlobal("fetch", fetch);
  render(<Guests weddingId={weddingId} tag="session" locale="en" />);
  const d = directoryMessages.en;
  fireEvent.click(await screen.findByText(d.preview));
  const check = await screen.findByRole("button", { name: d.check });
  fireEvent.click(screen.getByRole("checkbox", { name: d.capacity }));
  fireEvent.click(check);
  expect(check).toBeDisabled();
  fireEvent(window, new Event("focus"));
  const next = await screen.findByRole("button", { name: d.check });
  expect(next).toBeEnabled();
  expect(fetch.mock.calls[2][1].signal.aborted).toBe(true);
  expect(screen.getByRole("checkbox", { name: d.capacity })).toBeChecked();
  fireEvent.click(next);
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent(d.results + " · 0"),
  );
  await act(async () =>
    finish(Response.json({ data: { matchingGroups: 1 }, meta })),
  );
  expect(screen.getByRole("status")).toHaveTextContent(d.results + " · 0");
});

it("discards a delayed detail response even after the group leaves the directory selection", async () => {
  let finish!: (response: Response) => void;
  const detail = (name: string) =>
    Response.json({
      data: { ...group, name, catalog: { labels: [], version: 0 } },
      meta,
    });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: directory, meta }))
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(Response.json({ data, meta }))
    .mockResolvedValueOnce(detail("Updated"));
  vi.stubGlobal("fetch", fetch);
  render(<Guests weddingId={weddingId} tag="session" locale="en" />);
  fireEvent.click(
    (
      await screen.findAllByRole("button", { name: /View details Synthetic/ })
    )[0],
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  fireEvent(window, new Event("focus"));
  await screen.findByRole("dialog", { name: "Updated" });
  expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  expect(fetch.mock.calls[3][0]).toBe(fetch.mock.calls[1][0]);
  await act(async () => finish(detail("Outdated")));
  expect(screen.getByRole("dialog")).toHaveAccessibleName("Updated");
  expect(document.body).not.toHaveTextContent("Outdated");
});

it.each(["manager", "editor"])(
  "keeps the %s draft on connection failure but closes it on revocation",
  async (view) => {
    const snapshot = () => Response.json({ data: directory, meta });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(snapshot())
      .mockRejectedValueOnce(new TypeError())
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    render(<Guests weddingId={weddingId} tag="session" locale="en" />);
    await screen.findByText(labelMessages.en.manage);
    if (view === "manager") {
      fireEvent.click(screen.getByText(labelMessages.en.manage));
      fireEvent.click(
        screen.getByRole("button", { name: /Add label · General/ }),
      );
    } else {
      fireEvent.click(
        screen.getAllByRole("button", { name: /Edit group.*Synthetic/ })[0],
      );
    }
    const field = screen.getByRole("textbox", {
      name: view === "manager" ? /Label name/ : /Group name/,
    });
    fireEvent.change(field, { target: { value: "Private draft" } });
    fireEvent(window, new Event("focus"));
    await screen.findByText(guestMessages.en.failed);
    expect(field).toHaveValue("Private draft");
    fireEvent(window, new Event("online"));
    await screen.findByText(directoryMessages.en.categories);
    expect(field).toHaveValue("Private draft");
    expect(field).toBeInTheDocument();
    fireEvent(document, new Event("visibilitychange"));
    await screen.findByText(guestMessages.en.denied);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByDisplayValue("Private draft")).toBeNull();
    expect(document.body).not.toHaveTextContent(group.name);
  },
);

it("removes edit controls on downgrade while retaining the authorized list", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: directory, meta }))
    .mockResolvedValueOnce(
      Response.json({ data: { ...directory, editable: false }, meta }),
    );
  vi.stubGlobal("fetch", fetch);
  render(<Guests weddingId={weddingId} tag="session" locale="en" />);
  fireEvent.click(await screen.findByText(guestMessages.en.add));
  fireEvent(window, new Event("focus"));
  await screen.findByText(directoryMessages.en.changed);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText(guestMessages.en.add)).toBeNull();
  expect(screen.queryByText(labelMessages.en.manage)).toBeNull();
  expect(
    screen.getByRole("rowheader", { name: group.name }),
  ).toBeInTheDocument();
  expect(screen.getByText(directoryMessages.en.preview)).toBeEnabled();
});

it.each(["en", "nl", "fr", "de"] as const)(
  "localizes the directory and keeps the preview limited to exportable readers in %s",
  async (locale) => {
    const d = directoryMessages[locale],
      l = guestMessages[locale];
    const snapshot = {
      ...data,
      exportable: true,
      catalog: { ...data.catalog, labels: defaultGuestLabels() },
      items: [group],
      matchingGroups: 1,
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: snapshot, meta }))
      .mockResolvedValueOnce(Response.json({ data: snapshot, meta }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        Response.json({ data: { matchingGroups: 1 }, meta }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetch);
    render(<Guests weddingId={weddingId} tag="session" locale={locale} />);
    await screen.findByRole("searchbox", { name: d.search });
    expect(screen.getByRole("combobox", { name: l.status })).toHaveValue("");
    expect(screen.getByText(d.categories)).toBeInTheDocument();
    expect(screen.queryByText(l.add)).toBeNull();
    expect(
      screen.getAllByRole("button", { name: d.view + " " + group.name }),
    ).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: d.preview }));
    await screen.findByRole("dialog", { name: d.preview });
    fireEvent.click(screen.getByRole("checkbox", { name: d.capacity }));
    const check = screen.getByRole("button", { name: d.check });
    fireEvent.click(check);
    await screen.findByText(d.error);
    fireEvent.click(check);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(d.results + " · 1"),
    );
    fireEvent.click(check);
    await screen.findByText(l.denied);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(group.name)).toBeNull();
    expect(screen.queryByText(d.preview)).toBeNull();
    expect(fetch.mock.calls[1][1].headers["x-vowora-guest-session"]).toBe(
      "session",
    );
    expect(fetch.mock.calls[1][0]).toBe(`/api/v1/weddings/${weddingId}/guests`);
    expect(fetch.mock.calls[2][1].headers["x-vowora-guest-session"]).toBe(
      "session",
    );
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({
      format: "pdf",
      includeCapacity: true,
      catalogVersion: 0,
      filters: { search: "", labels: [] },
    });
  },
);

it("retains a deleted active criterion until explicitly cleared", async () => {
  const id = "019a1f5e-70a0-7000-8000-000000000022";
  const label = {
    id,
    name: "Family",
    type: "general",
    color: "#123456",
    hidden: false,
  };
  const before = {
    ...data,
    catalog: { ...data.catalog, labels: [label] },
    items: [group],
    matchingGroups: 1,
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: before, meta }))
    .mockResolvedValueOnce(Response.json({ data, meta }))
    .mockResolvedValueOnce(
      Response.json({ data: { ...before, catalog: data.catalog }, meta }),
    );
  vi.stubGlobal("fetch", fetch);
  render(<Guests weddingId={weddingId} tag="session" locale="en" />);
  fireEvent.click(await screen.findByText(labelMessages.en.filter));
  fireEvent.click(screen.getByRole("checkbox", { name: /Family/ }));
  await screen.findByText(labelMessages.en.none);
  expect(
    screen.getByRole("button", { name: /Unknown label/ }),
  ).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: labelMessages.en.clear }));
  await screen.findByRole("rowheader", { name: group.name });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("reuses filters on Next and resets the cursor when confirmation changes", async () => {
  const catalog = { ...data.catalog, labels: defaultGuestLabels() };
  const page = (name: string, nextCursor: string | null) =>
    Response.json({
      meta,
      data: {
        ...data,
        catalog,
        items: [{ ...group, name }],
        nextCursor,
        matchingGroups: 2,
      },
    });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(page("First", "unfiltered"))
    .mockResolvedValueOnce(page("Filtered", "bound"))
    .mockResolvedValueOnce(page("Next group", null))
    .mockResolvedValueOnce(page("Confirmed first", null));
  vi.stubGlobal("fetch", fetch);
  render(<Guests weddingId={weddingId} tag="session" locale="en" />);
  fireEvent.click(await screen.findByText(labelMessages.en.filter));
  fireEvent.click(screen.getByRole("checkbox", { name: /Vegan/ }));
  await screen.findByRole("rowheader", { name: "Filtered" });
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("rowheader", { name: "Next group" });
  expect(fetch.mock.calls[2][0]).toMatch(/\/filter\?cursor=bound$/);
  expect(fetch.mock.calls[2][1].body).toBe(fetch.mock.calls[1][1].body);
  fireEvent.change(screen.getByRole("combobox", { name: "Confirmation" }), {
    target: { value: "true" },
  });
  await screen.findByRole("rowheader", { name: "Confirmed first" });
  expect(fetch.mock.calls[3][0]).toMatch(/\/filter$/);
  expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({
    labels: ["vegan"],
    search: "",
    confirmed: true,
  });
});
