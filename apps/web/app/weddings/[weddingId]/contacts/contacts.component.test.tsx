import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ContactView } from "@vowora/contracts";
import { contactMessages } from "../../../../lib/contact-messages";
import { ContactDirectory, ContactResults } from "./directory";
import { ContactEditor } from "./record";

const guard = vi.hoisted(() => ({
  register: () => () => {},
  setDirty: vi.fn(),
  replaceAfterSave: vi.fn(),
}));
vi.mock("../../../../components/app-shell", () => ({
  useWorkspaceNavigationGuard: () => guard,
}));

const weddingId = "019a1f5e-70a0-7000-8000-000000000002";
const contact: ContactView = {
  id: "019a1f5e-70a0-7000-8000-000000000003",
  name: "Shared musician",
  role: null,
  company: null,
  address: null,
  notes: null,
  emergencySelected: false,
  methods: [],
  types: ["vendor"],
  visibility: "private",
  editable: true,
  isOwner: false,
  version: 4,
  archived: false,
};
afterEach(() => vi.unstubAllGlobals());

it("distinguishes loading, recovery, empty and filtered results and rechecks repeated searches", async () => {
  let respond!: (response: Response) => void;
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    )
    .mockResolvedValueOnce(
      Response.json({ data: { items: [], nextCursor: null } }),
    )
    .mockImplementation(() =>
      Promise.resolve(Response.json({ data: { items: [], nextCursor: null } })),
    );
  vi.stubGlobal("fetch", fetch);
  render(
    <ContactDirectory
      directoryScope="synthetic-scope"
      weddingId={weddingId}
      locale="nl"
      canCreate={false}
    />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Contacten laden");
  expect(screen.queryByRole("link", { name: "Contact toevoegen" })).toBeNull();
  respond(new Response(null, { status: 503 }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Contacten konden niet worden geladen",
  );
  fireEvent.click(screen.getByRole("button", { name: "Opnieuw proberen" }));
  expect(
    await screen.findByText("Er zijn nog geen contacten om te tonen."),
  ).toBeVisible();
  fireEvent.change(screen.getByLabelText("Filteren op type"), {
    target: { value: "Leverancier" },
  });
  for (let i = 0; i < 2; i++) {
    fireEvent.click(screen.getByRole("button", { name: "Zoeken" }));
    await screen.findByText("Geen overeenkomende contacten.");
    expect(JSON.parse(fetch.mock.calls.at(-1)![1].body)).toEqual({
      type: "vendor",
      limit: 30,
    });
  }
  expect(fetch).toHaveBeenCalledTimes(4);
  fireEvent.click(screen.getByRole("button", { name: "Filters wissen" }));
  await screen.findByText("Er zijn nog geen contacten om te tonen.");
});

it("retains a delegated editor's source fields on conflict, omits sharing changes, and clears the form on denial", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  render(
    <ContactEditor
      weddingId={weddingId}
      locale="en"
      contact={contact}
      canDefineTypes={false}
    />,
  );
  expect(screen.queryByLabelText("Visibility")).toBeNull();
  fireEvent.change(screen.getByLabelText("Notes"), {
    target: { value: "Updated music notes" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save contact" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This contact changed.",
  );
  expect(screen.getByRole("link", { name: "Reload contact" })).toHaveAttribute(
    "href",
    `/weddings/${weddingId}/contacts/${contact.id}/edit`,
  );
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    name: contact.name,
    role: null,
    company: null,
    address: null,
    notes: "Updated music notes",
    methods: [],
    types: ["vendor"],
    visibility: "private",
    emergencySelected: false,
    expectedVersion: 4,
  });
  fireEvent.click(screen.getByRole("button", { name: "Save contact" }));
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent(
      "These contacts are unavailable.",
    ),
  );
  expect(screen.queryByDisplayValue(contact.name)).toBeNull();
  expect(guard.replaceAfterSave).toHaveBeenCalledWith(
    `/weddings/${weddingId}/contacts/${contact.id}/edit`,
  );
});

it("lets a delegated editor reuse a visible custom label and keeps an unrelated draft when a label is unavailable", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: { items: [] } }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ data: { items: [{ ...contact, types: ["Quartet"] }] } }),
    )
    .mockResolvedValueOnce(
      Response.json({ code: "CONTACT_TYPE_INVALID" }, { status: 400 }),
    );
  vi.stubGlobal("fetch", fetch);
  render(
    <ContactEditor
      weddingId={weddingId}
      locale="en"
      contact={contact}
      canDefineTypes={false}
    />,
  );
  fireEvent.change(screen.getByLabelText("Notes"), {
    target: { value: "A draft" },
  });
  expect(screen.queryByRole("button", { name: "Add a type" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Existing type"), {
    target: { value: "Unknown" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Use existing type" }));
  await screen.findByText("No visible contact uses this type.");
  expect(screen.getByLabelText("Notes")).toHaveValue("A draft");
  fireEvent.change(screen.getByLabelText("Existing type"), {
    target: { value: "quartet" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Use existing type" }));
  await screen.findByText(contactMessages.en.typeLookupFailed);
  const existingType = screen.getByRole("textbox", { name: "Existing type" });
  expect(existingType).toHaveFocus();
  expect(existingType).toHaveAccessibleDescription(
    expect.stringContaining(contactMessages.en.typeLookupFailed),
  );
  expect(screen.getByLabelText("Notes")).toHaveValue("A draft");
  fireEvent.click(screen.getByRole("button", { name: "Use existing type" }));
  expect(
    await screen.findByRole("checkbox", { name: "Quartet" }),
  ).toBeChecked();
  expect(screen.queryByText(contactMessages.en.typeLookupFailed)).toBeNull();
  expect(existingType).not.toHaveAttribute("aria-invalid", "true");
  fireEvent.click(screen.getByRole("button", { name: "Save contact" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    contactMessages.en.invalidType,
  );
  const types = screen.getByRole("group", { name: "Contact types" });
  expect(types).toHaveFocus();
  expect(types).toHaveAccessibleDescription(contactMessages.en.invalidType);
  expect(JSON.parse(fetch.mock.calls[3][1].body).types).toEqual([
    "vendor",
    "Quartet",
  ]);
  expect(screen.getByLabelText("Notes")).toHaveValue("A draft");
});

it.each(["en", "nl", "fr", "de"] as const)(
  "identifies the invalid method in %s without changing another method or the draft",
  async (locale) => {
    const labels = contactMessages[locale];
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(
      <ContactEditor
        weddingId={weddingId}
        locale={locale}
        contact={{
          ...contact,
          notes: "Retain the note",
          methods: [
            {
              kind: "phone",
              label: "Studio",
              value: "+32 2 555 11 22",
              preferred: false,
            },
            {
              kind: "email",
              label: "Work",
              value: "musician@example.test",
              preferred: true,
            },
          ],
        }}
        canDefineTypes={false}
      />,
    );
    const email = screen.getByRole("textbox", {
      name: labels.email,
    });
    fireEvent.change(email, { target: { value: "bad-address" } });
    fireEvent.click(screen.getByRole("button", { name: labels.save }));
    expect(email).toHaveFocus();
    expect(email).toHaveAccessibleDescription(
      expect.stringContaining(labels.invalidEmail),
    );
    expect(email).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("textbox", { name: labels.phone })).toHaveValue(
      "+32 2 555 11 22",
    );
    expect(screen.getByLabelText(labels.notes)).toHaveValue("Retain the note");
    fireEvent.change(
      screen.getAllByRole("combobox", { name: labels.method })[1],
      { target: { value: "phone" } },
    );
    expect(
      screen.getAllByRole("textbox", { name: labels.phone })[1],
    ).not.toHaveAttribute("aria-invalid", "true");
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(["en", "nl", "fr", "de"] as const)(
  "selects a typed suggested label in %s without looking up a custom type",
  async (locale) => {
    const labels = contactMessages[locale];
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    render(
      <ContactEditor
        weddingId={weddingId}
        locale={locale}
        contact={{ ...contact, types: [] }}
        canDefineTypes={false}
      />,
    );
    const vendor = screen.getByRole("checkbox", { name: labels.vendor });
    const input = screen.getByRole("textbox", { name: labels.existingType });
    expect(vendor).not.toBeChecked();
    for (const label of [labels.vendor.toLocaleUpperCase(locale), "vendor"]) {
      fireEvent.change(input, { target: { value: label } });
      fireEvent.click(screen.getByRole("button", { name: labels.useType }));
      expect(vendor).toBeChecked();
      expect(vendor).toHaveFocus();
      expect(input).toHaveValue("");
    }
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: labels.save }));
    await screen.findByRole("alert");
    expect(JSON.parse(fetch.mock.calls[0][1].body).types).toEqual(["vendor"]);
  },
);

it.each(["en", "nl", "fr", "de"] as const)(
  "saves a pending localized built-in directly while a delegated editor's unconfirmed custom label stays outside the write in %s",
  async (locale) => {
    const labels = contactMessages[locale];
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    render(
      <ContactEditor
        weddingId={weddingId}
        locale={locale}
        contact={{ ...contact, types: [] }}
        canDefineTypes={false}
      />,
    );
    const input = screen.getByRole("textbox", { name: labels.existingType });
    const save = screen.getByRole("button", { name: labels.save });
    fireEvent.change(screen.getByRole("textbox", { name: labels.notes }), {
      target: { value: "Other draft details" },
    });
    expect(
      screen.getByRole("checkbox", { name: labels.vendor }),
    ).not.toBeChecked();
    for (const [text, types] of [
      [labels.vendor, ["vendor"]],
      ["Unconfirmed custom label", []],
    ] as const) {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.click(save);
      await screen.findByRole("alert");
      const [, options] = fetch.mock.lastCall!;
      expect(options.method).toBe("PUT");
      expect(JSON.parse(options.body)).toMatchObject({
        types,
        notes: "Other draft details",
      });
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);
it("fetches the nearest nonempty directory page with the original filters after an empty continuation", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ data: { items: [], nextCursor: null } }),
    )
    .mockResolvedValueOnce(
      Response.json({ data: { items: [contact], nextCursor: null } }),
    );
  vi.stubGlobal("fetch", fetch);
  render(
    <ContactResults
      weddingId={weddingId}
      locale="en"
      filters={{ search: "Shared", type: "vendor" }}
      initialCursors={["page-two", "page-three"]}
    />,
  );
  expect(await screen.findByRole("link", { name: contact.name })).toBeVisible();
  expect(
    fetch.mock.calls.map(([, options]) => JSON.parse(options.body)),
  ).toEqual([
    { search: "Shared", type: "vendor", cursor: "page-three", limit: 30 },
    { search: "Shared", type: "vendor", cursor: "page-two", limit: 30 },
  ]);
});

it.each(["directory", "duplicates"] as const)(
  "retries the identical continuation after a temporary %s read failure",
  async (source) => {
    const page = (name: string, nextCursor: string | null) =>
      Response.json({ data: { items: [{ ...contact, name }], nextCursor } });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(page("First result", "page-two"));
    if (source === "directory")
      fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    else fetch.mockRejectedValueOnce(new TypeError("Network unavailable"));
    fetch.mockResolvedValueOnce(page("Second result", null));
    vi.stubGlobal("fetch", fetch);
    const filters =
      source === "directory"
        ? { search: "studio", type: "vendor" }
        : { duplicateOf: contact.id };
    const invalidated = vi.fn();
    render(
      <ContactResults
        weddingId={weddingId}
        locale="en"
        filters={filters}
        onSourceInvalidated={invalidated}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Next page" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("link", { name: "Second result" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "First page" })).toBeEnabled();
    expect(
      fetch.mock.calls.map(([, options]) => JSON.parse(options.body)),
    ).toEqual([
      { ...filters, limit: 30 },
      { ...filters, cursor: "page-two", limit: 30 },
      { ...filters, cursor: "page-two", limit: 30 },
    ]);
    expect(invalidated).not.toHaveBeenCalled();
  },
);

it.each(["type", "appointees"] as const)(
  "labels a pending %s read separately from saving the contact",
  async (operation) => {
    const labels = contactMessages.en;
    let finish!: (response: Response) => void;
    const fetch = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const editable = {
      ...contact,
      isOwner: true,
      appointmentOptions: [],
      appointedMembershipIds: [],
      nextAppointmentOffset: 1,
    };
    render(
      <ContactEditor
        weddingId={weddingId}
        locale="en"
        contact={editable}
        canDefineTypes={false}
      />,
    );
    if (operation === "type")
      fireEvent.change(screen.getByLabelText(labels.existingType), {
        target: { value: "Quartet" },
      });
    fireEvent.click(
      screen.getByRole("button", {
        name: operation === "type" ? labels.useType : labels.morePeople,
      }),
    );
    const pendingLabel =
      operation === "type" ? labels.checkingType : labels.loadingPeople;
    expect(screen.getByRole("button", { name: pendingLabel })).toBeDisabled();
    const saveButton = screen.getByRole("button", { name: labels.save });
    expect(saveButton).toBeDisabled();
    expect(screen.queryByRole("button", { name: labels.saving })).toBeNull();
    finish(
      operation === "type"
        ? Response.json({ data: { items: [{ types: ["Quartet"] }] } })
        : Response.json({ data: { ...editable, nextAppointmentOffset: null } }),
    );
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(screen.queryByRole("button", { name: pendingLabel })).toBeNull();
    fireEvent.click(saveButton);
    expect(screen.getByRole("button", { name: labels.saving })).toBeDisabled();
    finish(new Response(null, { status: 409 }));
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: labels.save })).toBeEnabled();
  },
);
