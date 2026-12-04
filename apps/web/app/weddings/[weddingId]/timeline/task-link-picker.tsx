"use client";

import { useState } from "react";
import type { AppLocale } from "../../../../i18n/messages";
import type { loadPlanningTimeline } from "../../../../lib/planning-service";
import type { TimelineQuery } from "../../../../lib/timeline-query";
import { timelineMessages } from "../../../../lib/timeline-messages";

type Page = Awaited<ReturnType<typeof loadPlanningTimeline>>;
export function TaskLinkPicker({
  locale,
  tasks,
  loadPage,
  busy,
  onLink,
}: {
  locale: AppLocale;
  tasks: Page["items"];
  loadPage?: (query: TimelineQuery, cursor?: string) => Promise<Page>;
  busy: boolean;
  onLink: (id: string) => void;
}) {
  const m = timelineMessages[locale];
  const [results, setResults] = useState<Page | null>(null);
  const [text, setText] = useState("");
  const [term, setTerm] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  async function find(query: string, cursor?: string) {
    if (!loadPage) return;
    setPending(true);
    setError(false);
    try {
      setResults(await loadPage({ kind: "task", search: query }, cursor));
      setTerm(query);
    } catch {
      setResults(null);
      setError(true);
    } finally {
      setPending(false);
    }
  }
  return (
    <div>
      {loadPage && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void find(text);
          }}
        >
          <label>
            {m.findTasks}
            <input
              type="search"
              maxLength={200}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <button disabled={pending || busy}>{m.search}</button>
          {results?.nextCursor && (
            <button
              type="button"
              disabled={pending || busy}
              onClick={() => void find(term, results.nextCursor!)}
            >
              {m.next}
            </button>
          )}
        </form>
      )}
      {error && <p role="alert">{m.loadError}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const id = String(new FormData(e.currentTarget).get("taskId") ?? "");
          if (id) onLink(id);
        }}
      >
        <label>
          {m.task}
          <select
            key={results?.items[0]?.id}
            name="taskId"
            defaultValue=""
            required
          >
            <option value=""></option>
            {(results?.items ?? tasks).map((task) => (
              <option key={task.id} value={task.id}>
                {task.title}
              </option>
            ))}
          </select>
        </label>
        <button disabled={pending || busy}>{m.link}</button>
      </form>
    </div>
  );
}
