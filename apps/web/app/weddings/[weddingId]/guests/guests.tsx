"use client";
import { useEffect, useRef, useState } from "react";
import {
  guestCollectionResponseSchema,
  type GuestCollection,
  type GuestGroup,
} from "@vowora/contracts";
import { UsersRound } from "lucide-react";
import type { AppLocale } from "../../../../i18n/messages";
import { guestMessages } from "../../../../lib/guest-messages";
import { GuestEditor } from "./editor";

export function Guests({
  tag,
  weddingId,
  locale,
}: {
  tag: string;
  weddingId: string;
  locale: AppLocale;
}) {
  const l = guestMessages[locale];
  const api = `/api/v1/weddings/${weddingId}/guests`;
  const [results, setResults] = useState<GuestCollection>();
  const [status, setStatus] = useState<
    "loading" | "failed" | "denied" | "ready"
  >("loading");
  const [cursors, setCursors] = useState<string[]>([]);
  const [editing, setEditing] = useState<GuestGroup | "new">();
  const [saved, setSaved] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const number = new Intl.NumberFormat(locale);
  const busy = status === "loading";
  function load(page: string[], saved = false) {
    setStatus("loading");
    setSaved(saved);
    setCursors([...page]);
  }
  useEffect(() => {
    const controller = new AbortController();
    const cursor = cursors.at(-1);
    async function read() {
      const response = await fetch(
        api + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
        {
          cache: "no-store",
          headers: { "x-vowora-guest-session": tag },
          signal: controller.signal,
        },
      );
      if (controller.signal.aborted) return;
      if (response.status === 400 && cursor) {
        setCursors([]);
        return;
      }
      if (response.status === 401 || response.status === 403) {
        setStatus("denied");
        setResults(undefined);
        return;
      }
      if (!response.ok) throw new Error();
      const { data } = guestCollectionResponseSchema.parse(
        await response.json(),
      );
      if (controller.signal.aborted) return;
      if (!data.items.length && cursor) {
        setCursors(cursors.slice(0, -1));
        return;
      }
      setResults(data);
      setStatus("ready");
    }
    function failed() {
      if (controller.signal.aborted) return;
      setStatus("failed");
      setResults(undefined);
      // Discard unmounts the editor and cancels its pending write. Only
      // re-read the directory when the connection is available again.
      if (!navigator.onLine)
        window.addEventListener("online", refresh, { once: true });
    }
    function refresh() {
      setStatus("loading");
      void read().catch(failed);
    }
    if (navigator.onLine) refresh();
    else failed();
    return () => {
      controller.abort();
      window.removeEventListener("online", refresh);
    };
  }, [api, tag, cursors]);

  function action(group: GuestGroup | "new") {
    if (!results?.editable) return null;
    return (
      <button
        type="button"
        className={
          group === "new"
            ? "button button--primary"
            : "button button--secondary"
        }
        disabled={busy}
        onClick={(event) => {
          trigger.current = event.currentTarget;
          setSaved(false);
          setEditing(group);
        }}
      >
        {group === "new" ? (
          l.add
        ) : (
          <>
            {l.edit}
            <span className="sr-only"> {group.name}</span>
          </>
        )}
      </button>
    );
  }
  return (
    <section className="guest-directory" lang={locale}>
      <header>
        <h1 ref={heading} tabIndex={-1}>
          {l.title}
        </h1>
        {action("new")}
      </header>
      {saved && <p role="status">{l.saved}</p>}
      {busy && <p role="status">{l.loading}</p>}
      {status === "denied" && (
        <p id="guest-denied" tabIndex={-1} role="alert">
          {l.denied}
        </p>
      )}
      {status === "failed" && (
        <>
          <p role="alert">{l.failed}</p>
          <button onClick={() => load(cursors)}>{l.retry}</button>
        </>
      )}
      {results && (
        <>
          <dl className="guest-totals" aria-live="polite">
            {(["confirmed", "unconfirmed", "listed"] as const).map((key) => {
              const counts = results.totals[key];
              return (
                <div key={key}>
                  <dt>{l[key]}</dt>
                  <dd>
                    <strong>{number.format(counts.total)}</strong> {l.adults}{" "}
                    {number.format(counts.adults)} · {l.children}{" "}
                    {number.format(counts.children)}
                  </dd>
                </div>
              );
            })}
          </dl>
          {!results.items.length ? (
            <div className="mobile-record">
              <UsersRound aria-hidden="true" />
              <h2>{l.empty}</h2>
              <p>{results.editable ? l.intro : l.readOnly}</p>
            </div>
          ) : (
            <>
              <div className="table-shell" aria-busy={busy}>
                <table>
                  <caption className="sr-only">{l.title}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{l.name}</th>
                      <th scope="col">{l.adults}</th>
                      <th scope="col">{l.children}</th>
                      <th scope="col">{l.status}</th>
                      {results.editable && (
                        <th scope="col">
                          <span className="sr-only">{l.edit}</span>
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {results.items.map((group) => (
                      <tr key={group.id}>
                        <th scope="row">{group.name}</th>
                        <td>{number.format(group.adults)}</td>
                        <td>{number.format(group.children)}</td>
                        <td>{group.confirmed ? l.confirmed : l.unconfirmed}</td>
                        {results.editable && <td>{action(group)}</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="mobile-records" aria-busy={busy}>
                {results.items.map((group) => (
                  <article className="mobile-record" key={group.id}>
                    <h2>{group.name}</h2>
                    <p>{group.confirmed ? l.confirmed : l.unconfirmed}</p>
                    <p>
                      {l.adults} {number.format(group.adults)} · {l.children}{" "}
                      {number.format(group.children)}
                    </p>
                    {action(group)}
                  </article>
                ))}
              </div>
              {(cursors.length > 0 || results.nextCursor) && (
                <nav aria-label={l.title}>
                  <button
                    disabled={busy || !cursors.length}
                    onClick={() => {
                      heading.current?.focus();
                      load(cursors.slice(0, -1));
                    }}
                  >
                    {l.previous}
                  </button>
                  <button
                    disabled={busy || !results.nextCursor}
                    onClick={() => {
                      heading.current?.focus();
                      load([...cursors, results.nextCursor!]);
                    }}
                  >
                    {l.next}
                  </button>
                </nav>
              )}
            </>
          )}
        </>
      )}
      {editing && (
        <GuestEditor
          api={api}
          tag={tag}
          group={editing === "new" ? undefined : editing}
          locale={locale}
          onClose={(outcome) => {
            setEditing(undefined);
            if (outcome === "denied") {
              setResults(undefined);
              setStatus("denied");
            }
            if (outcome === "saved" || outcome === "refresh")
              load(cursors, outcome === "saved");
          }}
          restoreFocus={() => {
            const button = trigger.current;
            if (button?.isConnected && !button.disabled) button.focus();
            else heading.current?.focus();
          }}
        />
      )}
    </section>
  );
}
