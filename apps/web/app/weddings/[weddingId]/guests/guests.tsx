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
import { labelMessages } from "../../../../lib/guest-label-messages";
import { Summary, LabelFilter } from "./labels";
import { Manager } from "./manager";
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
  const l = guestMessages[locale],
    labels = labelMessages[locale];
  const [managing, setManaging] = useState(false);
  const [filter, setFilter] = useState<string[]>([]);
  const api = `/api/v1/weddings/${weddingId}/guests`;
  const [results, setResults] = useState<GuestCollection>();
  const [status, setStatus] = useState<
    "loading" | "failed" | "denied" | "ready"
  >("loading");
  const [cursors, setCursors] = useState<string[]>([]);
  const [editing, setEditing] = useState<GuestGroup | "new">();
  const [saved, setSaved] = useState(false);
  const [catalogSaved, setCatalogSaved] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const number = new Intl.NumberFormat(locale);
  const busy = status === "loading";
  function load(page: string[], saved = false) {
    setStatus("loading");
    setSaved(saved);
    setCatalogSaved(false);
    setCursors([...page]);
  }
  useEffect(() => {
    const controller = new AbortController();
    const cursor = cursors.at(-1);
    async function read() {
      const response = await fetch(
        api +
          (filter.length ? "/filter" : "") +
          (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
        {
          cache: "no-store",
          ...(filter.length
            ? { method: "POST", body: JSON.stringify({ labels: filter }) }
            : {}),
          headers: {
            "x-vowora-guest-session": tag,
            ...(filter.length ? { "content-type": "application/json" } : {}),
          },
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
      // A deleted label or the last removal of a hidden assignment can
      // retire a filter while the editor is open.
      const available = filter.filter((id) =>
        data.catalog.labels.some(
          (l) =>
            l.id === id && (!l.hidden || data.catalog.assigned.includes(id)),
        ),
      );
      if (available.length !== filter.length) {
        setFilter(available);
        setCursors([]);
        return;
      }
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
  }, [api, tag, cursors, filter]);
  function close(outcome: "cancel" | "saved" | "refresh" | "denied") {
    setEditing(undefined);
    setManaging(false);
    if (outcome === "denied") {
      setResults(undefined);
      setStatus("denied");
    }
    if (outcome === "saved" || outcome === "refresh") {
      load(cursors, !managing && outcome === "saved");
      setCatalogSaved(managing && outcome === "saved");
    }
  }
  function restoreFocus() {
    const button = trigger.current;
    if (button?.isConnected && !button.disabled) button.focus();
    else heading.current?.focus();
  }
  function summary(group: GuestGroup) {
    return (
      results && (
        <Summary
          catalog={results.catalog}
          locale={locale}
          details={group.details}
          filter={filter}
        />
      )
    );
  }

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
        <div className="button-row">
          {results?.editable && (
            <button
              type="button"
              className="button button--secondary"
              disabled={busy}
              onClick={(e) => {
                trigger.current = e.currentTarget;
                setManaging(true);
                setSaved(false);
                setCatalogSaved(false);
              }}
            >
              {labels.manage}
            </button>
          )}
          {action("new")}
        </div>
      </header>
      {catalogSaved && <p role="status">{labels.saved}</p>}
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
          <LabelFilter
            catalog={results.catalog}
            locale={locale}
            selected={filter}
            set={(ids) => {
              setFilter(ids);
              load([]);
            }}
          />
          {!results.items.length && filter.length ? (
            <p role="status">{labels.none}</p>
          ) : !results.items.length ? (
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
                        <th scope="row">
                          {group.name}
                          {summary(group)}
                        </th>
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
                    {summary(group)}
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
      {managing && results && (
        <Manager
          api={api}
          tag={tag}
          catalog={results.catalog}
          locale={locale}
          close={close}
          restoreFocus={restoreFocus}
        />
      )}
      {editing && (
        <GuestEditor
          api={api}
          tag={tag}
          group={editing === "new" ? undefined : editing}
          locale={locale}
          catalog={results?.catalog}
          onClose={close}
          restoreFocus={restoreFocus}
        />
      )}
    </section>
  );
}
