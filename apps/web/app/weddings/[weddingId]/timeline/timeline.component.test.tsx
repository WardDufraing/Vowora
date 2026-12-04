import "@testing-library/jest-dom/vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";

import { Timeline } from "./timeline";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
type Data = ComponentProps<typeof Timeline>["data"];
const id = "019a1f5e-70a0-7000-8000-000000000001";
const row = {
  id,
  title: "Book venue",
  date: "2028-03-01",
  status: "not_started" as const,
  owner: null,
  ownerId: null,
  description: null,
  phaseId: "p",
  phase: "Booking",
  version: 1,
  suggestion: null,
  neighbors: null,
  linkedTaskCount: 0,
  linkedTasks: [],
};
const data: Data = {
  today: "2028-03-01",
  weddingDate: null,
  canEdit: true,
  dayVersions: {},
  options: [],
  nextCursor: null,
  canApplyStarter: false,
  draftMilestones: [],
  items: [
    { ...row, kind: "task" },
    {
      ...row,
      id: "2",
      kind: "milestone",
      title: "Venue confirmed",
      phaseId: "m",
      phase: "Venue",
    },
    {
      ...row,
      id: "3",
      kind: "task",
      phaseId: null,
      date: null,
      title: "Undated work",
    },
    { ...row, id: "4", kind: "task", date: "2028-02-01", title: "Past work" },
    {
      ...row,
      id: "5",
      kind: "task",
      date: null,
      status: "complete",
      title: "Completed work",
    },
  ],
  phases: [
    {
      id: "m",
      name: "Venue",
      kind: "custom",
      status: "active",
      position: 0,
      version: 2,
      assignedCount: 1,
      canRequest: false,
    },
    {
      id: "old",
      name: "Former phase",
      kind: "custom",
      status: "trashed",
      position: 1,
      version: 2,
      assignedCount: 0,
      canRequest: true,
    },
  ],
  trashedMilestones: [
    { id: "trashed", title: "Removed milestone", version: 3, canRequest: true },
  ],
};
afterEach(() => vi.unstubAllGlobals());
describe("chronological wedding timeline", () => {
  it("navigates bounded pages and applies filters across the entire timeline", async () => {
    const user = userEvent.setup();
    const later = { ...data.items[0]!, id: "later", title: "Second page task" };
    const loadPage = vi
      .fn()
      .mockResolvedValue({ ...data, items: [later], nextCursor: null });
    render(
      <Timeline
        weddingId={id}
        locale="en"
        data={{ ...data, nextCursor: "signed-token" }}
        loadPage={loadPage}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(
      await screen.findByText("Second page task", { selector: "strong" }),
    ).toBeVisible();
    expect(loadPage).toHaveBeenLastCalledWith({}, "signed-token");
    await user.click(screen.getByText("Filters"));
    await user.type(
      screen.getByRole("searchbox", { name: "Search titles" }),
      "Second page",
    );
    await user.click(screen.getByRole("button", { name: /^Apply filters$/ }));
    expect(loadPage).toHaveBeenLastCalledWith(
      { search: "Second page" },
      undefined,
    );
  });
  it("finds remote filter choices and preserves combined selections across pages", async () => {
    const user = userEvent.setup();
    const archived = {
      ...data.phases[0]!,
      id: "another",
      name: "Another topic",
    };
    const loadPage: NonNullable<ComponentProps<typeof Timeline>["loadPage"]> =
      vi.fn(async (query, cursor) => {
        if (query.section === "owners")
          return {
            ...data,
            options: cursor ? [{ id: "remote", name: "Remote owner" }] : [],
            nextCursor: cursor ? null : "more",
          };
        if (query.section === "task_phases")
          return {
            ...data,
            options: [{ id: "remote-phase", name: "Remote phase" }],
          };
        if (query.section === "phases") return { ...data, phases: [archived] };
        return { ...data, items: [], phases: [] };
      });
    render(
      <Timeline weddingId={id} locale="en" data={data} loadPage={loadPage} />,
    );
    await user.click(screen.getByText("Filters", { selector: "summary" }));
    await user.click(
      within(
        screen.getByRole("group", { name: "Milestone phase" }),
      ).getByLabelText("Venue"),
    );
    for (const [label, pick] of [
      ["Task owner", "Remote owner"],
      ["Task phase", "Remote phase"],
    ] as const) {
      const summary = screen.getByText("Search · " + label, {
        selector: "summary",
      });
      await user.click(summary);
      const panel = within(summary.closest("details")!);
      await user.click(panel.getByRole("button", { name: "Search" }));
      if (label === "Task owner")
        await user.click(panel.getByRole("button", { name: "Next page" }));
      await user.click(panel.getByRole("button", { name: pick }));
    }
    await user.click(
      screen.getByText("Milestone phases", { selector: "summary" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Browse milestone phases" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Apply filters · Another topic" }),
    );
    expect(loadPage).toHaveBeenLastCalledWith(
      {
        owner: "remote",
        taskPhases: ["remote-phase"],
        milestonePhases: ["m", "another"],
      },
      undefined,
    );
    expect(
      screen.getByRole("combobox", { name: "Task owner" }),
    ).toHaveDisplayValue("Remote owner");
    for (const choice of ["Venue", "Another topic", "Remote phase"])
      expect(screen.getByRole("checkbox", { name: choice })).toBeChecked();
  });
  it.each([
    {
      movement: "Move later",
      place: "after",
      previous: null,
      following: "adjacent",
    },
    {
      movement: "Move earlier",
      place: "before",
      previous: "adjacent",
      following: null,
    },
  ])(
    "moves to the off-page same-day neighbor using $movement",
    async ({ movement, place, previous, following }) => {
      const user = userEvent.setup(),
        fetch = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal("fetch", fetch);
      render(
        <Timeline
          weddingId={id}
          locale="en"
          data={{
            ...data,
            dayVersions: { [row.date]: 3 },
            items: [
              { ...row, kind: "task", neighbors: { previous, following } },
            ],
          }}
        />,
      );
      await user.click(
        screen.getByRole("button", { name: movement + " · Book venue" }),
      );
      expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({
        kind: "move_day_item",
        day: row.date,
        expectedVersion: 3,
        neighborId: "adjacent",
        place,
      });
    },
  );
  it("keeps past and completed sections collapsed, combines phase filters and supports date entry", async () => {
    const user = userEvent.setup();
    render(<Timeline data={data} weddingId={id} locale="en" />);
    expect(screen.getByText("Past (1)").closest("details")).not.toHaveAttribute(
      "open",
    );
    expect(
      screen.getByText("Completed tasks (1)").closest("details"),
    ).not.toHaveAttribute("open");
    expect(
      screen.getByText("Undated work", { selector: "strong" }),
    ).toBeVisible();
    await user.click(screen.getByText("Filters"));
    await user.click(screen.getByLabelText("Booking"));
    expect(screen.queryByText("Venue confirmed")).not.toBeInTheDocument();
    await user.click(
      within(
        screen.getByRole("group", { name: "Milestone phase" }),
      ).getByLabelText("Venue"),
    );
    expect(screen.getByText("Venue confirmed")).toBeVisible();
    await user.type(screen.getByLabelText("Calendar date"), "2028-04-01");
    expect(screen.getByText("No items match.")).toBeVisible();
  });
  it("requires an explicit accessible confirmation before queuing early deletion", async () => {
    const user = userEvent.setup(),
      fetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetch);
    render(<Timeline data={data} weddingId={id} locale="en" />);
    await user.click(screen.getByText("Trash"));
    const open = screen.getAllByRole("button", {
      name: "Request permanent deletion",
    })[0]!;
    await user.click(open);
    let dialog = screen.getByRole("dialog", { name: "Removed milestone" });
    expect(dialog).toHaveTextContent("Linked tasks are kept");
    await user.keyboard("{Escape}");
    expect(fetch).not.toHaveBeenCalled();
    await user.click(open);
    dialog = screen.getByRole("dialog", { name: "Removed milestone" });
    await user.click(within(dialog).getByRole("button", { name: "Confirm" }));
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({
      kind: "request_permanent_deletion",
      target: "milestone",
      expectedVersion: 3,
      confirmed: true,
    });
    expect(await screen.findByText("Deletion requested.")).toBeVisible();
  });
  it("previews the exact phase and assignment count before trashing", async () => {
    const user = userEvent.setup(),
      fetch = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal("fetch", fetch);
    render(<Timeline data={data} weddingId={id} locale="de" />);
    await user.click(screen.getByText("Meilensteinphasen"));
    await user.click(
      screen.getByRole("button", {
        name: "Phase in den Papierkorb verschieben",
      }),
    );
    const dialog = screen.getByRole("dialog", { name: "Venue" });
    expect(dialog).toHaveAttribute("lang", "de");
    expect(dialog).toHaveTextContent(
      "Meilensteine, deren Phasenzuordnung entfällt · 1",
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Bestätigen" }),
    );
    expect(await within(dialog).findByRole("alert")).toBeVisible();
  });
});
