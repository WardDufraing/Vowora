"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition, type FormEvent } from "react";
import type {
  UpdatePlanningRecordRequest,
  CreatePlanningRecordRequest,
} from "@vowora/contracts";

import type { AppLocale } from "../../../../i18n/messages";
import type { loadPlanningTimeline } from "../../../../lib/planning-service";
import { timelineMessages } from "../../../../lib/timeline-messages";

type TimelineData = Awaited<ReturnType<typeof loadPlanningTimeline>>;
type Item = TimelineData["items"][number];
type Confirmation = {
  id: string;
  title: string;
  explanation: string;
  change: UpdatePlanningRecordRequest;
};
const blank = {
  search: "",
  kind: "",
  status: "",
  owner: "",
  from: "",
  to: "",
  taskPhases: [] as string[],
  milestonePhases: [] as string[],
};

export function Timeline({
  data,
  weddingId,
  locale,
}: {
  data: TimelineData;
  weddingId: string;
  locale: AppLocale;
}) {
  const m = timelineMessages[locale];
  const router = useRouter();
  const dragged = useRef<Item | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [filters, setFilters] = useState(blank);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [feedback, setFeedback] = useState<
    "saved" | "requested" | "error" | null
  >(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const busy = saving || refreshing;
  const format = new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeZone: "UTC",
  });
  const owners = new Map(
    data.items.flatMap((row) =>
      row.ownerId && row.owner ? [[row.ownerId, row.owner] as const] : [],
    ),
  );
  const taskPhases = new Map(
    data.items.flatMap((row) =>
      row.kind === "task" && row.phaseId && row.phase
        ? [[row.phaseId, row.phase] as const]
        : [],
    ),
  );
  const invalidRange = !!(
    filters.from &&
    filters.to &&
    filters.from > filters.to
  );
  const visible = data.items.filter((row) => {
    const phaseOptions =
      row.kind === "task" ? filters.taskPhases : filters.milestonePhases;
    const phaseFiltered =
      filters.taskPhases.length + filters.milestonePhases.length > 0;
    return (
      (!filters.kind || row.kind === filters.kind) &&
      (!filters.status || row.status === filters.status) &&
      (!filters.owner ||
        (row.kind === "task" && (row.ownerId ?? "none") === filters.owner)) &&
      (!filters.from || (!!row.date && row.date >= filters.from)) &&
      (!filters.to || (!!row.date && row.date <= filters.to)) &&
      (!phaseFiltered || phaseOptions.includes(row.phaseId ?? "none")) &&
      row.title
        .toLocaleLowerCase(locale)
        .includes(filters.search.trim().toLocaleLowerCase(locale))
    );
  });
  const group = (row: Item) =>
    row.kind === "task" && row.status === "complete"
      ? "completed"
      : !row.date
        ? "undated"
        : row.date < data.today
          ? "past"
          : "upcoming";
  const dayGroups = new Map<string, Item[]>();
  for (const row of data.items)
    if (row.date) {
      const list = dayGroups.get(row.date) ?? [];
      list.push(row);
      dayGroups.set(row.date, list);
    }
  async function change(
    id: string | null,
    body:
      | UpdatePlanningRecordRequest
      | Extract<CreatePlanningRecordRequest, { kind: "apply_starter_plan" }>,
  ) {
    if (busy) return;
    setSaving(true);
    setFeedback(null);
    try {
      const response = await fetch(
        `/api/v1/weddings/${weddingId}/planning${id ? "/" + id : ""}`,
        {
          method: id ? "PATCH" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) throw new Error("update failed");
      setConfirm(null);
      setFeedback(
        body.kind === "request_permanent_deletion" ? "requested" : "saved",
      );
      startRefresh(() => router.refresh());
    } catch {
      setFeedback("error");
    } finally {
      setSaving(false);
    }
  }
  function order(row: Item, neighbor: Item) {
    const day = row.date;
    if (!day) return;
    const ids = dayGroups.get(day)!.map((item) => item.id);
    const current = ids.indexOf(row.id),
      other = ids.indexOf(neighbor.id);
    [ids[current], ids[other]] = [ids[other]!, ids[current]!];
    void change(row.id, {
      kind: "order_day",
      day,
      expectedVersion: data.dayVersions[day] ?? 0,
      recordIds: ids,
    });
  }
  function rows(items: Item[]) {
    return (
      <ol className="planning-timeline__rows">
        {items.map((row, index) => {
          const previous = items[index - 1],
            next = items[index + 1];
          return (
            <li
              key={row.id}
              id={"record-" + row.id}
              draggable={data.canEdit && !!row.date && !busy}
              onDragStart={(event) => {
                dragged.current = row;
                event.dataTransfer.effectAllowed = "move";
              }}
              onDragEnd={() => {
                dragged.current = null;
              }}
              onDragOver={(event) => {
                if (
                  dragged.current &&
                  row.date &&
                  dragged.current.date === row.date
                )
                  event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                const source = dragged.current;
                dragged.current = null;
                if (
                  data.canEdit &&
                  !busy &&
                  row.date &&
                  source &&
                  source.id !== row.id &&
                  source.date === row.date
                )
                  order(source, row);
              }}
            >
              <details
                onToggle={(e) => {
                  const open = e.currentTarget.open;
                  setOpened((current) =>
                    current[row.id] === open
                      ? current
                      : { ...current, [row.id]: open },
                  );
                }}
              >
                <summary>
                  <strong>{row.title}</strong>
                  <span>
                    {m[row.kind]} ·{" "}
                    {row.date ? (
                      <time dateTime={row.date}>
                        {format.format(new Date(row.date + "T12:00:00Z"))}
                      </time>
                    ) : (
                      m.undated
                    )}{" "}
                    · {m[row.status]}
                  </span>
                </summary>
                {row.description && <p>{row.description}</p>}
                {row.kind === "task" && (
                  <p>
                    {m.owner} · {row.owner ?? m.unassigned}
                  </p>
                )}
                {row.kind === "milestone" && (
                  <div>
                    <p>
                      {m.links} · {row.linkedTasks.length}
                    </p>
                    <ul>
                      {row.linkedTasks.map((link) => (
                        <li key={link.id}>
                          <a
                            href={"#record-" + link.id}
                            onClick={(e) => {
                              e.preventDefault();
                              setFilters(blank);
                              requestAnimationFrame(() => {
                                const el = document.getElementById(
                                  "record-" + link.id,
                                );
                                if (!el) return;
                                let ancestor = el.parentElement;
                                while (ancestor) {
                                  if (ancestor instanceof HTMLDetailsElement)
                                    ancestor.open = true;
                                  ancestor = ancestor.parentElement;
                                }
                                const details = el.querySelector("details");
                                if (details) details.open = true;
                                el.querySelector("summary")?.focus();
                                el.scrollIntoView({ block: "nearest" });
                              });
                            }}
                          >
                            {link.title}
                          </a>{" "}
                          {data.canEdit && (
                            <button
                              disabled={busy}
                              aria-label={m.unlink + " · " + link.title}
                              onClick={() =>
                                void change(row.id, {
                                  kind: "milestone_task_link",
                                  taskId: link.id,
                                  expectedVersion: row.version,
                                  linked: false,
                                })
                              }
                            >
                              {m.unlink}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                    {data.canEdit && opened[row.id] && (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const taskId = String(
                            new FormData(e.currentTarget).get("taskId") ?? "",
                          );
                          if (taskId)
                            void change(row.id, {
                              kind: "milestone_task_link",
                              taskId,
                              expectedVersion: row.version,
                              linked: true,
                            });
                        }}
                      >
                        <label>
                          {m.task}
                          <select name="taskId" defaultValue="" required>
                            <option value=""></option>
                            {data.items
                              .filter(
                                (i) =>
                                  i.kind === "task" &&
                                  !row.linkedTasks.some(
                                    (link) => link.id === i.id,
                                  ),
                              )
                              .map((task) => (
                                <option key={task.id} value={task.id}>
                                  {task.title}
                                </option>
                              ))}
                          </select>
                        </label>{" "}
                        <button disabled={busy}>{m.link}</button>
                      </form>
                    )}
                  </div>
                )}
                {data.canEdit &&
                  data.weddingDate &&
                  row.suggestion &&
                  (row.date !== row.suggestion.date || row.suggestion.custom) &&
                  (row.kind === "milestone" ||
                    (row.status !== "complete" && !row.suggestion.custom)) && (
                    <button
                      disabled={busy}
                      onClick={() => {
                        const proposal = row.suggestion!;
                        rememberConfirmation({
                          id: row.id,
                          title: row.title,
                          explanation:
                            (row.date
                              ? format.format(new Date(row.date + "T12:00:00Z"))
                              : m.undated) +
                            " → " +
                            format.format(
                              new Date(proposal.date + "T12:00:00Z"),
                            ),
                          change: {
                            kind: "apply_suggested_date",
                            expectedVersion: row.version,
                            expectedWeddingDate: data.weddingDate!,
                            suggestedDate: proposal.date,
                          },
                        });
                      }}
                    >
                      {row.suggestion.custom ? m.resetDate : m.suggest}
                    </button>
                  )}
              </details>
              {row.kind === "milestone" && (
                <span>
                  {m.links} · {row.linkedTasks.length}{" "}
                </span>
              )}
              <span>
                {m[row.kind === "task" ? "taskPhase" : "milestonePhase"]} ·{" "}
                {row.phase ?? m.unassigned}
              </span>
              {row.date &&
                row.date < data.today &&
                row.status !== "complete" && <strong>{m.overdue}</strong>}
              {data.canEdit && row.date && (
                <div className="planning-timeline__actions">
                  {previous?.date === row.date && (
                    <button
                      disabled={busy}
                      aria-label={m.earlier + " · " + row.title}
                      onClick={() => order(row, previous)}
                    >
                      {m.earlier}
                    </button>
                  )}
                  {next?.date === row.date && (
                    <button
                      disabled={busy}
                      aria-label={m.later + " · " + row.title}
                      onClick={() => order(row, next)}
                    >
                      {m.later}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    );
  }
  function field(
    key: "kind" | "status" | "owner",
    label: string,
    options: Map<string, string>,
  ) {
    return (
      <label>
        {label}
        <select
          value={filters[key]}
          onChange={(e) => setFilters({ ...filters, [key]: e.target.value })}
        >
          <option value="">{m.all}</option>
          {[...options].map(([id, label]) => (
            <option value={id} key={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
    );
  }
  function phaseChoices(
    key: "taskPhases" | "milestonePhases",
    label: string,
    options: Map<string, string>,
  ) {
    return (
      <fieldset>
        <legend>{label}</legend>
        {[...options].map(([id, name]) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={filters[key].includes(id)}
              onChange={(e) =>
                setFilters({
                  ...filters,
                  [key]: e.target.checked
                    ? [...filters[key], id]
                    : filters[key].filter((value) => value !== id),
                })
              }
            />
            {name}
          </label>
        ))}
      </fieldset>
    );
  }
  function request(
    id: string,
    target: "milestone" | "milestone_phase",
    title: string,
    version: number,
  ) {
    rememberConfirmation({
      id,
      title,
      explanation: target === "milestone" ? m.confirmMilestone : m.confirmPhase,
      change: {
        kind: "request_permanent_deletion",
        target,
        expectedVersion: version,
        confirmed: true,
      },
    });
    setFeedback(null);
  }
  function rememberConfirmation(value: Confirmation) {
    returnFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setConfirm(value);
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    if (confirm) void change(confirm.id, confirm.change);
  }
  return (
    <div className="planning-timeline" lang={locale}>
      <h1>{m.title}</h1>
      <label>
        {m.calendar}
        <input
          type="date"
          value={filters.from === filters.to ? filters.from : ""}
          onChange={(e) =>
            setFilters({ ...filters, from: e.target.value, to: e.target.value })
          }
        />
      </label>
      <details>
        <summary>{m.filters}</summary>
        <div className="planning-timeline__filters">
          <label>
            {m.search}
            <input
              type="search"
              value={filters.search}
              onChange={(e) =>
                setFilters({ ...filters, search: e.target.value })
              }
            />
          </label>
          {field(
            "kind",
            m.kind,
            new Map([
              ["task", m.task],
              ["milestone", m.milestone],
            ]),
          )}
          {field(
            "status",
            m.status,
            new Map(
              ["not_started", "in_progress", "blocked", "complete"].map(
                (status) => [status, m[status as Item["status"]]],
              ),
            ),
          )}
          {field(
            "owner",
            m.owner,
            new Map([["none", m.unassigned], ...owners]),
          )}
          <label>
            {m.from}
            <input
              type="date"
              value={filters.from}
              onChange={(e) => setFilters({ ...filters, from: e.target.value })}
            />
          </label>
          <label>
            {m.to}
            <input
              type="date"
              value={filters.to}
              onChange={(e) => setFilters({ ...filters, to: e.target.value })}
            />
          </label>
          {phaseChoices("taskPhases", m.taskPhase, taskPhases)}
          {phaseChoices(
            "milestonePhases",
            m.milestonePhase,
            new Map([
              ["none", m.unassigned],
              ...data.phases
                .filter((p) => p.status !== "trashed")
                .map((p) => [p.id, p.name] as const),
            ]),
          )}
          <button type="button" onClick={() => setFilters(blank)}>
            {m.reset}
          </button>
        </div>
      </details>
      {data.draftMilestones.length > 0 && (
        <section>
          <h2>{m.draft}</h2>
          <ul>
            {data.draftMilestones.map((title) => (
              <li key={title}>{title}</li>
            ))}
          </ul>
        </section>
      )}
      {data.canApplyStarter && (
        <button
          disabled={busy}
          onClick={() => void change(null, { kind: "apply_starter_plan" })}
        >
          {m.apply}
        </button>
      )}
      {invalidRange ? (
        <p role="alert">{m.invalidRange}</p>
      ) : visible.length === 0 ? (
        <p>{data.items.length === 0 ? m.emptyTimeline : m.empty}</p>
      ) : (
        (["upcoming", "past", "undated", "completed"] as const).map((name) => {
          const section = visible.filter((row) => group(row) === name);
          if (!section.length) return null;
          return name === "past" || name === "completed" ? (
            <details key={name}>
              <summary>
                {m[name]} ({section.length})
              </summary>
              {rows(section)}
            </details>
          ) : (
            <section key={name}>
              <h2>{m[name]}</h2>
              {rows(section)}
            </section>
          );
        })
      )}
      {data.canEdit && (
        <details>
          <summary>{m.phases}</summary>
          <ul>
            {data.phases
              .filter((p) => p.kind === "custom" && p.status === "active")
              .map((p) => (
                <li key={p.id}>
                  {p.name}{" "}
                  <button
                    disabled={busy}
                    onClick={() => {
                      setFeedback(null);
                      rememberConfirmation({
                        id: p.id,
                        title: p.name,
                        explanation: m.confirmTrash + " · " + p.assignedCount,
                        change: {
                          kind: "milestone_phase",
                          name: p.name,
                          hidden: false,
                          lifecycle: "trashed",
                          position: p.position,
                          expectedVersion: p.version,
                          confirmedAssignmentCount: p.assignedCount,
                        },
                      });
                    }}
                  >
                    {m.trashPhase}
                  </button>
                </li>
              ))}
          </ul>
        </details>
      )}
      {data.canEdit && (
        <details>
          <summary>{m.trash}</summary>
          <ul>
            {data.trashedMilestones.map((row) => (
              <li key={row.id}>
                {row.title}{" "}
                {row.canRequest && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      request(row.id, "milestone", row.title, row.version)
                    }
                  >
                    {m.delete}
                  </button>
                )}
              </li>
            ))}
            {data.phases
              .filter((p) => p.status === "trashed")
              .map((p) => (
                <li key={p.id}>
                  {p.name}{" "}
                  {p.canRequest && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        request(p.id, "milestone_phase", p.name, p.version)
                      }
                    >
                      {m.delete}
                    </button>
                  )}
                </li>
              ))}
          </ul>
        </details>
      )}
      <Dialog.Root
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirm(null);
        }}
      >
        {confirm && (
          <Dialog.Portal>
            <Dialog.Overlay className="planning-timeline__overlay" />
            <Dialog.Content
              className="planning-timeline__dialog"
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                returnFocus.current?.focus();
              }}
            >
              <Dialog.Title>{confirm.title}</Dialog.Title>
              <Dialog.Description>{confirm.explanation}</Dialog.Description>
              <form onSubmit={submit}>
                <button disabled={busy} type="submit">
                  {m.confirm}
                </button>{" "}
                <button
                  disabled={busy}
                  type="button"
                  onClick={() => setConfirm(null)}
                >
                  {m.cancel}
                </button>
              </form>
              {feedback === "error" && <p role="alert">{m.error}</p>}
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </Dialog.Root>
      <p role="status" aria-live="polite">
        {busy ? m.pending : feedback ? m[feedback] : ""}
      </p>
    </div>
  );
}
