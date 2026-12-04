"use client";

import { FilterChoices, type FilterChoice } from "./filter-choices";
import { TaskLinkPicker } from "./task-link-picker";
import * as Dialog from "@radix-ui/react-dialog";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition, type FormEvent } from "react";
import type {
  UpdatePlanningRecordRequest,
  CreatePlanningRecordRequest,
} from "@vowora/contracts";

import type { AppLocale } from "../../../../i18n/messages";
import type { loadPlanningTimeline } from "../../../../lib/planning-service";
import type { TimelineQuery } from "../../../../lib/timeline-query";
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
  data: initial,
  loadPage,
  weddingId,
  locale,
}: {
  data: TimelineData;
  loadPage?: (query: TimelineQuery, cursor?: string) => Promise<TimelineData>;
  weddingId: string;
  locale: AppLocale;
}) {
  const [page, setPage] = useState<TimelineData | null>(null);
  const [linkParent, setLinkParent] = useState<{
    id: string;
    version: number;
  } | null>(null);
  const [query, setQuery] = useState<TimelineQuery>({});
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const generation = useRef(0);
  const data = page ?? initial;
  async function browse(
    selection: TimelineQuery,
    history: (string | undefined)[] = [undefined],
  ) {
    if (!loadPage) return;
    const generationId = ++generation.current;
    setLoading(true);
    setLoadError(false);
    try {
      const result = await loadPage(selection, history.at(-1));
      if (generationId === generation.current) {
        setPage(result);
        setQuery(selection);
        setCursors(history);
        setOpened({});
      }
    } catch {
      if (generationId === generation.current) setLoadError(true);
    } finally {
      if (generationId === generation.current) setLoading(false);
    }
  }
  function applyFilters(values: typeof blank) {
    const selection: TimelineQuery = {};
    if (values.kind) selection.kind = values.kind as Item["kind"];
    if (values.status) selection.status = values.status as Item["status"];
    if (values.owner) selection.owner = values.owner;
    if (values.from) selection.from = values.from;
    if (values.to) selection.to = values.to;
    if (values.search) selection.search = values.search;
    if (values.taskPhases.length) selection.taskPhases = values.taskPhases;
    if (values.milestonePhases.length)
      selection.milestonePhases = values.milestonePhases;
    void browse(selection);
  }
  function show(selection: TimelineQuery) {
    setFilters(blank);
    void browse(selection);
  }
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
  const busy = saving || refreshing || loading;
  const format = new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeZone: "UTC",
  });
  const [chosen, setChosen] = useState<Record<string, FilterChoice[]>>({});
  function rememberChoice(
    section: "owners" | "task_phases" | "phases",
    choice: FilterChoice,
  ) {
    setChosen((current) => ({
      ...current,
      [section]: [
        ...(current[section] ?? []).filter((opt) => opt.id !== choice.id),
        choice,
      ],
    }));
  }
  function choose(
    section: "owners" | "task_phases" | "phases",
    choice: FilterChoice,
  ) {
    rememberChoice(section, choice);
    if (section === "owners")
      setFilters((current) => ({ ...current, owner: choice.id }));
    else {
      const key = section === "phases" ? "milestonePhases" : "taskPhases";
      setFilters((current) => ({
        ...current,
        [key]: [...new Set([...current[key], choice.id])],
      }));
    }
  }
  function browseChoices(
    section: "owners" | "task_phases" | "phases",
    label: string,
  ) {
    return (
      loadPage && (
        <FilterChoices
          section={section}
          label={label}
          locale={locale}
          loadPage={loadPage}
          select={(choice) => choose(section, choice)}
        />
      )
    );
  }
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
  for (const opt of chosen.owners ?? []) owners.set(opt.id, opt.name);
  for (const opt of chosen.task_phases ?? []) taskPhases.set(opt.id, opt.name);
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
      if (body.kind === "milestone_task_link" && linkParent?.id === id) {
        const result = await response.json();
        setLinkParent({ id: linkParent.id, version: result.data.version });
      }
      setConfirm(null);
      setFeedback(
        body.kind === "request_permanent_deletion" ? "requested" : "saved",
      );
      if (loadPage) await browse(query);
      else startRefresh(() => router.refresh());
    } catch {
      setFeedback("error");
    } finally {
      setSaving(false);
    }
  }
  function move(row: Item, neighborId: string, place: "before" | "after") {
    if (!row.date) return;
    void change(row.id, {
      kind: "move_day_item",
      day: row.date,
      expectedVersion: data.dayVersions[row.date] ?? 0,
      neighborId,
      place,
    });
  }
  function order(row: Item, neighbor: Item) {
    const group = row.date ? dayGroups.get(row.date) : null;
    if (group)
      move(
        row,
        neighbor.id,
        group.indexOf(row) < group.indexOf(neighbor) ? "after" : "before",
      );
  }
  const filtersMatchQuery =
    filters.search === (query.search ?? "") &&
    filters.kind === (query.kind ?? "") &&
    filters.status === (query.status ?? "") &&
    filters.owner === (query.owner ?? "") &&
    filters.from === (query.from ?? "") &&
    filters.to === (query.to ?? "") &&
    JSON.stringify(filters.taskPhases) ===
      JSON.stringify(query.taskPhases ?? []) &&
    JSON.stringify(filters.milestonePhases) ===
      JSON.stringify(query.milestonePhases ?? []);
  function rows(items: Item[]) {
    return (
      <ol className="planning-timeline__rows">
        {items.map((row, index) => {
          const previous = items[index - 1],
            next = items[index + 1];
          const priorId =
            previous?.date === row.date
              ? previous?.id
              : filtersMatchQuery
                ? row.neighbors?.previous
                : null;
          const nextId =
            next?.date === row.date
              ? next?.id
              : filtersMatchQuery
                ? row.neighbors?.following
                : null;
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
                {data.canEdit &&
                  query.linkedTo &&
                  linkParent?.id === query.linkedTo &&
                  row.kind === "task" && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void change(linkParent.id, {
                          kind: "milestone_task_link",
                          taskId: row.id,
                          expectedVersion: linkParent.version,
                          linked: false,
                        })
                      }
                    >
                      {m.unlink}
                    </button>
                  )}
                {row.kind === "task" && (
                  <p>
                    {m.owner} · {row.owner ?? m.unassigned}
                  </p>
                )}
                {row.kind === "milestone" && (
                  <div>
                    <p>
                      {m.links} · {row.linkedTaskCount}
                    </p>
                    {loadPage &&
                      row.linkedTaskCount > row.linkedTasks.length && (
                        <button
                          onClick={() => {
                            setLinkParent({ id: row.id, version: row.version });
                            show({ linkedTo: row.id });
                          }}
                        >
                          {m.showLinks}
                        </button>
                      )}
                    <ul>
                      {row.linkedTasks.map((link) => (
                        <li key={link.id}>
                          <a
                            href={"#record-" + link.id}
                            onClick={(e) => {
                              e.preventDefault();
                              if (
                                loadPage &&
                                !data.items.some((item) => item.id === link.id)
                              ) {
                                show({ recordId: link.id });
                                return;
                              }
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
                      <TaskLinkPicker
                        locale={locale}
                        loadPage={loadPage}
                        busy={busy}
                        tasks={data.items.filter(
                          (item) =>
                            item.kind === "task" &&
                            !row.linkedTasks.some(
                              (link) => link.id === item.id,
                            ),
                        )}
                        onLink={(taskId) =>
                          void change(row.id, {
                            kind: "milestone_task_link",
                            taskId,
                            expectedVersion: row.version,
                            linked: true,
                          })
                        }
                      />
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
                  {m.links} · {row.linkedTaskCount}{" "}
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
                  {priorId && (
                    <button
                      disabled={busy}
                      aria-label={m.earlier + " · " + row.title}
                      onClick={() => move(row, priorId, "before")}
                    >
                      {m.earlier}
                    </button>
                  )}
                  {nextId && (
                    <button
                      disabled={busy}
                      aria-label={m.later + " · " + row.title}
                      onClick={() => move(row, nextId, "after")}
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
          onChange={(e) => {
            const id = e.target.value;
            if (key === "owner" && id && id !== "none") {
              choose("owners", { id, name: options.get(id)! });
            } else setFilters({ ...filters, [key]: id });
          }}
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
              onChange={(e) => {
                if (e.target.checked)
                  choose(key === "taskPhases" ? "task_phases" : "phases", {
                    id,
                    name,
                  });
                else
                  setFilters({
                    ...filters,
                    [key]: filters[key].filter((value) => value !== id),
                  });
              }}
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
  if (loadError)
    return (
      <div lang={locale}>
        <p role="alert">{m.loadError}</p>
        <button onClick={() => show({})}>{m.reset}</button>
      </div>
    );
  return (
    <div className="planning-timeline" lang={locale}>
      <h1>{m.title}</h1>
      <label>
        {m.calendar}
        <input
          type="date"
          value={filters.from === filters.to ? filters.from : ""}
          onChange={(e) => {
            const selection = {
              ...filters,
              from: e.target.value,
              to: e.target.value,
            };
            setFilters(selection);
            applyFilters(selection);
          }}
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
          {browseChoices("owners", m.owner)}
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
          {browseChoices("task_phases", m.taskPhase)}
          {phaseChoices(
            "milestonePhases",
            m.milestonePhase,
            new Map([
              ["none", m.unassigned],
              ...(chosen.phases ?? []).map((p) => [p.id, p.name] as const),
              ...data.phases
                .filter((p) => p.status !== "trashed")
                .map((p) => [p.id, p.name] as const),
            ]),
          )}
          {browseChoices("phases", m.milestonePhase)}
          {loadPage && (
            <button
              type="button"
              disabled={busy || invalidRange}
              onClick={() => applyFilters(filters)}
            >
              {m.applyFilters}
            </button>
          )}
          <button type="button" onClick={() => show({})}>
            {m.reset}
          </button>
        </div>
      </details>
      {loadPage && (
        <nav aria-label={m.pages}>
          {cursors.length > 1 && (
            <button
              disabled={busy}
              onClick={() => void browse(query, cursors.slice(0, -1))}
            >
              {m.previous}
            </button>
          )}
          {data.nextCursor && (
            <button
              disabled={busy}
              onClick={() => void browse(query, [...cursors, data.nextCursor!])}
            >
              {m.next}
            </button>
          )}
          {Object.keys(query).length > 0 && (
            <button disabled={busy} onClick={() => show({})}>
              {m.title}
            </button>
          )}
        </nav>
      )}
      {loading && <p role="status">{m.loading}</p>}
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
      {query.section === "phases" ||
      query.section === "trash" ? null : invalidRange ? (
        <p role="alert">{m.invalidRange}</p>
      ) : visible.length === 0 ? (
        <p>
          {data.items.length === 0 && Object.keys(query).length === 0
            ? m.emptyTimeline
            : m.empty}
        </p>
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
      {(data.canEdit || (loadPage && data.phases.length > 0)) && (
        <details>
          <summary>{m.phases}</summary>
          {loadPage && (
            <button
              disabled={busy}
              onClick={() => browse({ section: "phases" })}
            >
              {m.browsePhases}
            </button>
          )}
          <ul>
            {data.phases
              .filter(
                (p) =>
                  p.status !== "trashed" &&
                  (p.kind === "custom" || query.section === "phases"),
              )
              .map((p) => (
                <li key={p.id}>
                  {p.name}{" "}
                  {loadPage && (
                    <button
                      aria-label={m.applyFilters + " · " + p.name}
                      disabled={busy}
                      onClick={() => {
                        rememberChoice("phases", p);
                        const selected = {
                          ...filters,
                          milestonePhases: [
                            ...new Set([...filters.milestonePhases, p.id]),
                          ],
                        };
                        setFilters(selected);
                        applyFilters(selected);
                      }}
                    >
                      {m.applyFilters}
                    </button>
                  )}
                  {data.canEdit && p.kind === "custom" && (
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
                  )}
                </li>
              ))}
          </ul>
        </details>
      )}
      {data.canEdit && (
        <details>
          <summary>{m.trash}</summary>
          {loadPage && (
            <button disabled={busy} onClick={() => show({ section: "trash" })}>
              {m.browseTrash}
            </button>
          )}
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
              lang={locale}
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
