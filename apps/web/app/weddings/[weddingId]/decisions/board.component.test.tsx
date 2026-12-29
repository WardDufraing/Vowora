import "@testing-library/jest-dom/vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DecisionDetail } from "@vowora/contracts";
import { DecisionBoard, DecisionCard } from "./board";
import { DecisionRecord } from "./record";
import { DecisionEditor } from "./editor";

const guard = vi.hoisted(() => ({
  register: vi.fn<(form: { save: () => Promise<unknown> }) => void>(),
  setDirty: vi.fn(),
  setFormSaving: vi.fn(),
}));
vi.mock("../../../../components/app-shell", () => ({
  useWorkspaceNavigationGuard: () => guard,
  useNavigationPromptOpen: () => false,
}));
afterEach(() => vi.unstubAllGlobals());
const scope = {
  weddingId: "019a1f5e-70a0-7000-8000-000000000002",
  tag: "current",
  locale: "en",
} as const;
const meta = { correlationId: scope.weddingId };
const summary = {
  id: "019a1f5e-70a0-7000-8000-000000000003",
  title: "Private decision",
  status: "open",
  categoryId: "venue",
  categoryName: null,
  dueDate: "2028-02-29",
} as const;
const catalog = {
  version: "a".repeat(64),
  items: [
    { id: "venue", name: null, hidden: false, expiresAt: null, assigned: 1 },
  ],
  canManageSuggested: false,
};
const item = {
  id: summary.id,
  title: summary.title,
  version: 1,
  dueDate: null,
  status: summary.status,
  categoryId: "venue",
  reminderDate: null,
  outcome: null,
  options: [],
};
const response = (data: unknown) => Response.json({ meta, data });
it("distinguishes a dashboard outage from an empty authorized result and retries without cache", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(response([]));
  vi.stubGlobal("fetch", fetch);
  render(<DecisionCard scope={scope} />);
  expect(screen.getByRole("status")).toHaveTextContent("Loading decisions");
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load");
  expect(screen.queryByText("No decisions need attention")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("No decisions need attention")).toBeVisible();
  expect(screen.getByRole("link")).toHaveAttribute(
    "href",
    "/weddings/" + scope.weddingId + "/decisions",
  );
  expect(fetch).toHaveBeenLastCalledWith(
    "/api/v1/weddings/" + scope.weddingId + "/decisions/attention",
    expect.objectContaining({
      cache: "no-store",
      headers: { "x-vowora-decision-session": "current" },
    }),
  );
});
it("drops delayed results after a newer denied read, including on back-forward cache restore", async () => {
  let late!: (value: Response) => void;
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response([summary]))
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          late = resolve;
        }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  const { container } = render(
    <DecisionCard scope={{ ...scope, locale: "de" }} />,
  );
  const review = await screen.findByRole("link", { name: /Private decision/ });
  expect(review).toHaveAttribute(
    "href",
    "/weddings/" + scope.weddingId + "/decisions/" + summary.id + "?locale=de",
  );
  expect(review).toHaveTextContent("Veranstaltungsort");
  fireEvent(window, new Event("focus"));
  expect(screen.queryByText(summary.title)).toBeNull();
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  await waitFor(() => expect(container).toBeEmptyDOMElement());
  await act(async () => late(response([summary])));
  expect(container).toBeEmptyDOMElement();
});
it("does not present controls to viewers and recovers when a cursor loses its scope", async () => {
  const data = {
    catalog,
    items: [{ ...item, editable: false }],
    editable: false,
    creatable: false,
    canLinkGuests: false,
    nextCursor: "first",
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response(data))
    .mockResolvedValueOnce(new Response(null, { status: 400 }))
    .mockResolvedValueOnce(response({ ...data, items: [], nextCursor: null }));
  vi.stubGlobal("fetch", fetch);
  render(<DecisionBoard scope={scope} create={false} />);
  expect(await screen.findByText(item.title)).toBeVisible();
  expect(screen.queryByText("Add decision")).toBeNull();
  expect(screen.queryByText("Categories")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(await screen.findByText("No decisions yet")).toBeVisible();
  expect(fetch.mock.calls.map((call) => call[0].split("?")[1])).toEqual([
    undefined,
    "cursor=first",
    undefined,
  ]);
});
it("preserves a previously invisible guest link on unrelated edits and redacts it again on access loss", async () => {
  const group = {
    id: "019a1f5e-70a0-7000-8000-000000000004",
    name: "Private guest",
  };
  const detail: DecisionDetail = {
    item,
    catalog,
    editable: true,
    shares: null,
    linkedGroups: [],
    history: { items: [], nextCursor: null },
  };
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  const renderEditor = (canLink: boolean) => (
    <DecisionEditor
      scope={scope}
      catalog={catalog}
      deny={vi.fn()}
      checking={false}
      accessChecked={() => true}
      reload={vi.fn()}
      detail={
        canLink
          ? {
              ...detail,
              item: { ...item, guestGroupId: group.id },
              linkedGroups: [group],
            }
          : detail
      }
      canLink={canLink}
    />
  );
  const { rerender } = render(renderEditor(false));
  fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
    target: { value: "Edit" },
  });
  rerender(renderEditor(true));
  expect(screen.getByText(group.name)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This has changed",
  );
  const patch = JSON.parse(fetch.mock.calls[0]![1].body);
  expect(patch).toMatchObject({ title: "Edit", expectedVersion: 1 });
  expect(patch).not.toHaveProperty("guestGroupId");
  rerender(renderEditor(false));
  expect(screen.queryByText(group.name)).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Choose guest group" }),
  ).toBeNull();
  expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Edit");
});

const creation = {
  catalog,
  items: [],
  editable: true,
  creatable: true,
  canLinkGuests: true,
  nextCursor: null,
};
it("blocks a guarded save while the editor is rechecking access", async () => {
  let complete!: (response: Response) => void;
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response(creation))
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          complete = resolve;
        }),
    );
  vi.stubGlobal("fetch", fetch);
  render(<DecisionBoard scope={scope} create />);
  fireEvent.change(await screen.findByRole("textbox", { name: "Title" }), {
    target: { value: "Unsaved draft" },
  });
  const form = guard.register.mock.calls.at(-1)![0];
  fireEvent(window, new Event("focus"));
  await act(async () => {
    expect(await form.save()).toEqual({ invalidFieldId: "decision-error" });
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  complete(new Response(null, { status: 403 }));
  await screen.findByText("This item is unavailable");
  expect(screen.queryByDisplayValue("Unsaved draft")).toBeNull();
});

it("hides a creation draft until guest denial is followed by a successful board check", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response(creation))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(response({ ...creation, canLinkGuests: false }));
  vi.stubGlobal("fetch", fetch);
  render(<DecisionBoard scope={scope} create />);
  fireEvent.change(await screen.findByRole("textbox", { name: "Title" }), {
    target: { value: "Draft title" },
  });
  fireEvent.click(screen.getByText("Choose guest group"));
  await screen.findByText("Try again");
  expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
  expect(screen.queryByText("Choose guest group")).toBeNull();
  fireEvent.click(screen.getByText("Try again"));
  expect(await screen.findByRole("textbox", { name: "Title" })).toHaveValue(
    "Draft title",
  );
  expect(screen.queryByText("Choose guest group")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Guest group unavailable",
  );
});
it.each([401, 403])(
  "discards drafts on session or authoritative board denial after Guests %i",
  async (status) => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(creation))
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetch);
    render(<DecisionBoard scope={scope} create />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Title" }), {
      target: { value: "Private draft" },
    });
    fireEvent.click(screen.getByText("Choose guest group"));
    expect(await screen.findByText("This item is unavailable")).toBeVisible();
    expect(screen.queryByDisplayValue("Private draft")).toBeNull();
    fireEvent(window, new Event("focus"));
    expect(fetch).toHaveBeenCalledTimes(status === 401 ? 2 : 3);
  },
);

it("retains a category draft across failed revalidation but discards it on denial", async () => {
  const data = {
    catalog,
    items: [],
    canLinkGuests: false,
    editable: true,
    creatable: true,
    nextCursor: null,
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response(data))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(response(data))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  render(<DecisionBoard scope={scope} create={false} />);
  fireEvent.click(await screen.findByText("Categories"));
  fireEvent.click(screen.getByRole("button", { name: "Add category" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "Category" }), {
    target: { value: "Private draft" },
  });
  fireEvent(window, new Event("focus"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load");
  expect(screen.queryByDisplayValue("Private draft")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByDisplayValue("Private draft")).toBeVisible();
  fireEvent(window, new Event("focus"));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This item is unavailable",
  );
  expect(screen.queryByDisplayValue("Private draft")).toBeNull();
  expect(screen.queryByText("Categories")).toBeNull();
});

it("extends colliding member identifiers when names and short suffixes match", async () => {
  const members = ["1234", "5678"].map((prefix) => ({
    actorId: "019a1f5e-70a0-7000-8000-" + prefix + "abcdef12",
    name: "Alex Doe",
    access: "none",
    sharedAccess: "view",
    version: 0,
    shared: false,
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValueOnce(
      response({
        item,
        catalog,
        editable: true,
        shares: { members },
        linkedGroups: [],
        history: { items: [], nextCursor: null },
      }),
    ),
  );
  render(<DecisionRecord scope={scope} id={item.id} editing={false} />);
  for (const member of members) {
    const label = "Alex Doe · #" + member.actorId.slice(-12);
    expect(
      await screen.findByRole("button", { name: "Share · " + label }),
    ).toBeVisible();
  }
});

it("invalidates trash on catalog or target changes while retaining a separate draft", async () => {
  const category = { ...catalog.items[0], id: scope.weddingId, name: "Music" };
  const page = (version: string, id: string = category.id) =>
    response({
      ...creation,
      catalog: { ...catalog, version, items: [{ ...category, id }] },
    });
  const changed = "b".repeat(64);
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(page(catalog.version))
      .mockResolvedValueOnce(page(changed))
      .mockResolvedValueOnce(page(changed, item.id))
      .mockResolvedValueOnce(page(catalog.version)),
  );
  render(<DecisionBoard scope={scope} create={false} />);
  fireEvent.click(await screen.findByText("Categories"));
  for (let i = 0; i < 2; i++) {
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Music");
    fireEvent(window, new Event("focus"));
    await screen.findByText("No decisions yet");
    expect(screen.queryByRole("dialog")).toBeNull();
  }
  fireEvent.click(screen.getByRole("button", { name: "Add category" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "Category" }), {
    target: { value: "Transport" },
  });
  fireEvent(window, new Event("focus"));
  expect(await screen.findByDisplayValue("Transport")).toBeVisible();
});

it("keeps a category draft after a failed guarded save and blocks saves during revalidation", async () => {
  let complete!: (response: Response) => void;
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response(creation))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          complete = resolve;
        }),
    );
  vi.stubGlobal("fetch", fetch);
  render(<DecisionBoard scope={scope} create={false} />);
  fireEvent.click(await screen.findByText("Categories"));
  fireEvent.click(screen.getByRole("button", { name: "Add category" }));
  const name = await screen.findByRole("textbox", { name: "Category" });
  fireEvent.change(name, { target: { value: "Ceremony" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not confirm the save",
  );
  expect(screen.getByDisplayValue("Ceremony")).toHaveFocus();
  const form = guard.register.mock.calls.at(-1)![0];
  fireEvent(window, new Event("focus"));
  await act(async () => {
    expect(await form.save()).toEqual({
      invalidFieldId: "decision-category-name",
    });
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  complete(response({ ...creation, editable: false, creatable: false }));
  await screen.findByText("No decisions yet");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByDisplayValue("Ceremony")).toBeNull();
});
