"use client";
import { useEffect, useRef, useState } from "react";
import {
  guestCollectionResponseSchema,
  guestLabelResponseSchema,
  type GuestCollection,
  type GuestGroup,
} from "@vowora/contracts";
import { UsersRound } from "lucide-react";
import type { AppLocale } from "../../../../i18n/messages";
import { guestMessages } from "../../../../lib/guest-messages";
import { labelMessages } from "../../../../lib/guest-label-messages";
import { directoryMessages } from "../../../../lib/guest-directory-messages";
import {
  CategoryTotals,
  DirectoryFilters,
  active,
  emptyFilter,
} from "./directory";
import { GuestPanel } from "./panel";
import { Summary } from "./labels";
import { postLabelChange, type ReorderUndo } from "./catalog";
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
  const d = directoryMessages[locale];
  const [filter, setFilter] = useState(emptyFilter);
  const [panel, setPanel] = useState<string>();
  const [changed, setChanged] = useState(false);
  const filtered = active(filter);
  const api = `/api/v1/weddings/${weddingId}/guests`;
  const [results, setResults] = useState<GuestCollection>();
  const [status, setStatus] = useState<
    "loading" | "failed" | "denied" | "ready"
  >("loading");
  const [cursors, setCursors] = useState<string[]>([]);
  const [editing, setEditing] = useState<GuestGroup | "new">();
  const [saved, setSaved] = useState(false);
  const [catalogSaved, setCatalogSaved] = useState(false);
  const [undo, setUndo] = useState<ReorderUndo>();
  const [undoStatus, setUndoStatus] = useState<
    "pending" | "restored" | "unavailable" | "failed"
  >();
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const number = new Intl.NumberFormat(locale);
  const busy = status === "loading" || undoStatus === "pending";
  function load(page: string[], saved = false) {
    setStatus("loading");
    setSaved(saved);
    setChanged(false);
    setCatalogSaved(false);
    setUndo(undefined);
    setUndoStatus(undefined);
    setCursors([...page]);
  }
  useEffect(() => {
    const controller = new AbortController();
    const cursor = cursors.at(-1);
    async function read() {
      const response = await fetch(
        api +
          (filtered ? "/filter" : "") +
          (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
        {
          cache: "no-store",
          ...(filtered ? { method: "POST", body: JSON.stringify(filter) } : {}),
          headers: {
            "x-vowora-guest-session": tag,
            ...(filtered ? { "content-type": "application/json" } : {}),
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
      // Never silently drop a retired label and broaden the selection.
      // Keep the unavailable criterion visible until the user removes it.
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
    // Avoid a database search for every keypress. A newer query also
    // cancels an already-started request before it can replace the page.
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!navigator.onLine) failed();
    else if (filter.search.trim()) timer = setTimeout(refresh, 200);
    else refresh();
    return () => {
      clearTimeout(timer);
      controller.abort();
      window.removeEventListener("online", refresh);
    };
  }, [api, tag, cursors, filter, filtered]);
  // Only restore the order immediately preceding this successful write.
  // Never substitute a newer version obtained by a directory refresh.
  async function undoReorder() {
    if (!undo || busy) return;
    setUndoStatus("pending");
    try {
      const response = await postLabelChange(api, tag, {
        expectedVersion: undo.expectedVersion,
        change: { action: "order", parts: undo.parts },
      });
      if (response.status === 401 || response.status === 403) {
        close("denied");
        setUndoStatus("unavailable");
        return;
      }
      if (response.status === 409) {
        load(cursors);
        setUndoStatus("unavailable");
        return;
      }
      if (!response.ok) throw new Error();
      guestLabelResponseSchema.parse(await response.json());
      load(cursors);
      setUndoStatus("restored");
    } catch {
      // The response may have been lost. A retry uses the same precondition.
      setUndoStatus("failed");
    }
  }
  function close(
    outcome: "cancel" | "saved" | "refresh" | "denied",
    previousOrder?: ReorderUndo,
  ) {
    setEditing(undefined);
    setPanel(undefined);
    setManaging(false);
    if (outcome === "denied") {
      setResults(undefined);
      setStatus("denied");
    }
    if (outcome === "saved" || outcome === "refresh") {
      load(cursors, !managing && outcome === "saved");
      setCatalogSaved(managing && outcome === "saved");
      setUndo(previousOrder);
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
          compact
          filter={filter.labels}
          search={filter.search}
        />
      )
    );
  }

  function openPanel(target: string, button: HTMLButtonElement) {
    trigger.current = button;
    setChanged(false);
    setPanel(target);
  }
  function actions(group: GuestGroup) {
    return (
      <>
        <button
          type="button"
          className="button button--secondary"
          disabled={busy}
          aria-label={d.view + " " + group.name}
          onClick={(e) => openPanel(group.id, e.currentTarget)}
        >
          {d.view}
        </button>
        {action(group)}
      </>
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
          setCatalogSaved(false);
          setUndo(undefined);
          setUndoStatus(undefined);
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
          {results?.exportable && (
            <button
              type="button"
              disabled={busy}
              className="button button--secondary"
              onClick={(e) => openPanel("export", e.currentTarget)}
            >
              {d.preview}
            </button>
          )}
          {results?.editable && (
            <button
              type="button"
              className="button button--secondary"
              disabled={busy}
              onClick={(e) => {
                trigger.current = e.currentTarget;
                setManaging(true);
                setUndo(undefined);
                setUndoStatus(undefined);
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
      {catalogSaved && !undo && <p role="status">{labels.saved}</p>}
      {undo && status === "ready" && (
        <div className="button-row">
          {results?.catalog.canManageParts &&
          results.catalog.version === undo.expectedVersion ? (
            <>
              <span role="status">{labels.reordered}</span>
              <button
                type="button"
                className="button button--secondary"
                disabled={busy}
                onClick={undoReorder}
              >
                {labels.undo}
              </button>
            </>
          ) : (
            <span role="alert">{labels.unavailable}</span>
          )}
        </div>
      )}
      {undoStatus === "failed" && <p role="alert">{labels.failed}</p>}
      {undoStatus === "unavailable" && <p role="alert">{labels.unavailable}</p>}
      {undoStatus === "restored" && <p role="status">{labels.restored}</p>}
      {changed && status === "ready" && <p role="alert">{d.changed}</p>}
      {saved && <p role="status">{l.saved}</p>}
      {busy && (
        <p role="status">{undoStatus === "pending" ? l.saving : l.loading}</p>
      )}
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
          <CategoryTotals results={results} locale={locale} />
          <DirectoryFilters
            catalog={results.catalog}
            locale={locale}
            filters={filter}
            change={(criteria) => {
              setFilter(criteria);
              load([]);
            }}
          />
          <p role="status">
            {!busy && (
              <>
                {d.results} · {number.format(results.matchingGroups)}
              </>
            )}
          </p>
          {busy ? null : !results.items.length && filtered ? (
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
                      <th scope="col">
                        <span className="sr-only">{d.view}</span>
                      </th>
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
                        <td>{actions(group)}</td>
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
                    <div className="button-row">{actions(group)}</div>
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
      {panel && results && (
        <GuestPanel
          target={panel}
          api={api}
          tag={tag}
          catalog={results.catalog}
          filters={filter}
          locale={locale}
          restoreFocus={restoreFocus}
          close={(outcome) => {
            if (outcome === "changed") {
              setResults(undefined);
              close("refresh");
              setChanged(true);
            } else close(outcome);
          }}
        />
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
