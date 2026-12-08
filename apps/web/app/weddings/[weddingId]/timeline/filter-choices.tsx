"use client";

import { useState } from "react";
import type { AppLocale } from "../../../../i18n/messages";
import type { loadPlanningTimeline } from "../../../../lib/planning-service";
import type { TimelineQuery } from "../../../../lib/timeline-query";
import { timelineMessages } from "../../../../lib/timeline-messages";

export type FilterChoice = { id: string; name: string };
export function FilterChoices({
  section,
  label,
  locale,
  loadPage,
  select,
}: {
  section: "owners" | "task_phases" | "phases";
  label: string;
  locale: AppLocale;
  loadPage: (
    q: TimelineQuery,
    cursor?: string,
  ) => Promise<Awaited<ReturnType<typeof loadPlanningTimeline>>>;
  select: (choice: FilterChoice) => void;
}) {
  const m = timelineMessages[locale];
  const [text, setText] = useState(""),
    [term, setTerm] = useState("");
  const [choices, setChoices] = useState<FilterChoice[] | null>(null),
    [next, setNext] = useState<string | null>(null);
  const [pending, setPending] = useState(false),
    [error, setError] = useState(false);
  async function find(search: string, cursor?: string) {
    setPending(true);
    setError(false);
    try {
      const result = await loadPage({ section, search }, cursor);
      setChoices(section === "phases" ? result.phases : result.options);
      setNext(result.nextCursor);
      setTerm(search);
    } catch {
      setChoices(null);
      setNext(null);
      setError(true);
    } finally {
      setPending(false);
    }
  }
  return (
    <details>
      <summary>
        {m.findChoice} · {label}
      </summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void find(text);
        }}
      >
        <label>
          {m.findChoice} · {label}
          <input
            type="search"
            maxLength={200}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <button disabled={pending}>{m.findChoice}</button>
      </form>
      {error && <p role="alert">{m.loadError}</p>}
      {choices &&
        (choices.length ? (
          <ul>
            {choices.map((choice) => (
              <li key={choice.id}>
                <button type="button" onClick={() => select(choice)}>
                  {choice.name}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p>{m.empty}</p>
        ))}
      {next && (
        <button
          type="button"
          disabled={pending}
          onClick={() => void find(term, next)}
        >
          {m.next}
        </button>
      )}
    </details>
  );
}
