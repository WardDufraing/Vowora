"use client";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  guestCollectionResponseSchema,
  guestLabelResponseSchema,
  type GuestCatalog,
  type GuestCollection,
  type GuestGroup,
} from "@vowora/contracts";
import { UsersRound } from "lucide-react";
import type { AppLocale } from "../../../../i18n/messages";
import { workspaceMessages } from "../../../../lib/workspace-messages";
import { guestMessages } from "../../../../lib/guest-messages";
import { labelMessages } from "../../../../lib/guest-label-messages";
import { directoryMessages } from "../../../../lib/guest-directory-messages";
import {
  CategoryTotals,
  DirectoryFilters,
  active,
  emptyFilter,
  useFilterFocus,
} from "./directory";
import { GuestPanel } from "./panel";
import { Summary } from "./labels";
import { postLabelChange, type ReorderUndo } from "./catalog";
import { Manager } from "./manager";
import { GuestEditor } from "./editor";

type GuestsProps = {
  initialGroup?: string | undefined;
  tag: string;
  weddingId: string;
  locale: AppLocale;
};

export function Guests(props: GuestsProps) {
  // A denial ends this directory session, including drafts, pending reads
  // and any late save callbacks. Only a fresh visit can mount another one.
  const [denied, deny] = useState<"access" | "undo">();
  if (!denied) return <GuestDirectory {...props} deny={deny} />;
  if (props.initialGroup && denied === "access") {
    const labels = workspaceMessages(props.locale);
    return (
      <section lang={props.locale}>
        <div role="alert">
          <h1 id="guest-denied" tabIndex={-1}>
            {labels.itemUnavailable}
          </h1>
        </div>
        <a
          href={
            "/weddings/" +
            props.weddingId +
            "/dashboard" +
            (props.locale === "en" ? "" : "?locale=" + props.locale)
          }
        >
          {labels.itemUnavailableAction}
        </a>
      </section>
    );
  }
  const l = guestMessages[props.locale];
  return (
    <section className="guest-directory" lang={props.locale}>
      <h1>{l.title}</h1>
      <p id="guest-denied" tabIndex={-1} role="alert">
        {l.denied}
      </p>
      {denied === "undo" && (
        <p role="alert">{labelMessages[props.locale].unavailable}</p>
      )}
    </section>
  );
}

function GuestDirectory({
  initialGroup,
  tag,
  weddingId,
  locale,
  deny,
}: GuestsProps & { deny: (reason: "access" | "undo") => void }) {
  const l = guestMessages[locale],
    labels = labelMessages[locale];
  const [managing, setManaging] = useState<GuestCatalog>();
  const d = directoryMessages[locale];
  const [filter, setFilter] = useState(emptyFilter);
  const [panel, setPanel] = useState<string | undefined>(initialGroup);
  const [panelRevision, setPanelRevision] = useState(0);
  const [changed, setChanged] = useState(false);
  const filtered = active(filter);
  const api = `/api/v1/weddings/${weddingId}/guests`;
  const [results, setResults] = useState<GuestCollection>();
  const [status, setStatus] = useState<
    "loading" | "failed" | "checking" | "ready"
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
  const checking = status === "checking";
  const rememberFocus = useFilterFocus(checking);
  const busy = status === "loading" || checking || undoStatus === "pending";
  function load(page: string[], saved = false) {
    setStatus("loading");
    setSaved(saved);
    setChanged(false);
    setCatalogSaved(false);
    setUndo(undefined);
    setUndoStatus(undefined);
    setCursors([...page]);
  }
  const accept = useEffectEvent((data: GuestCollection) => {
    // Use the active dialog at response time. A user can close a panel
    // while the tab is regaining focus.
    const preview = panel === "preparing" || panel === "export";
    if (
      (panel && results && results.catalog.version !== data.catalog.version) ||
      (preview && !data.exportable) ||
      ((editing || managing) && !data.editable) ||
      (managing?.canManageParts && !data.catalog.canManageParts) ||
      (managing?.canGrant && !data.catalog.canGrant)
    ) {
      setEditing(undefined);
      setManaging(undefined);
      setPanel(undefined);
      setChanged(true);
    } else if (panel === "preparing") setPanel("export");
    setResults(data);
    setStatus("ready");
  });
  useEffect(() => {
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cursor = cursors.at(-1);
    async function read(signal: AbortSignal) {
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
          signal,
        },
      );
      if (signal.aborted) return;
      if (response.status === 400 && cursor) {
        setCursors([]);
        return;
      }
      if (response.status === 401 || response.status === 403)
        return deny("access");
      if (!response.ok) throw new Error();
      const { data } = guestCollectionResponseSchema.parse(
        await response.json(),
      );
      if (signal.aborted) return;
      // Never silently drop a retired label and broaden the selection.
      // Keep the unavailable criterion visible until the user removes it.
      if (!data.items.length && cursor) {
        setCursors(cursors.slice(0, -1));
        return;
      }
      accept(data);
    }
    function failed() {
      // A transport failure does not revoke editing rights. Keep in-memory
      // drafts and their navigation guards mounted until access is known.
      setStatus("failed");
      setResults(undefined);
      // Retain only the pending deep link. Never reopen a dismissed panel
      // or resume an export from an earlier directory snapshot.
      setPanel((current) => (current === initialGroup ? current : undefined));
    }
    function refresh() {
      clearTimeout(timer);
      controller?.abort();
      if (!navigator.onLine) return failed();
      controller = new AbortController();
      const { signal } = controller;
      void read(signal).catch(() => {
        if (!signal.aborted) failed();
      });
    }
    function recheck() {
      rememberFocus();
      // Even if a fast response is batched with the loading state, a fresh
      // read must replace the detail and invalidate the last export count.
      setPanelRevision((version) => version + 1);
      setStatus("checking");
      refresh();
    }
    function visible() {
      if (document.visibilityState === "visible") recheck();
    }
    function restored(event: PageTransitionEvent) {
      if (event.persisted) recheck();
    }
    window.addEventListener("focus", recheck);
    window.addEventListener("online", recheck);
    window.addEventListener("pageshow", restored);
    document.addEventListener("visibilitychange", visible);
    // Avoid a database search for every keypress. A newer query also
    // cancels an already-started request before it can replace the page.
    if (filter.search.trim()) timer = setTimeout(refresh, 200);
    else refresh();
    return () => {
      clearTimeout(timer);
      controller?.abort();
      window.removeEventListener("focus", recheck);
      window.removeEventListener("online", recheck);
      window.removeEventListener("pageshow", restored);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [api, tag, cursors, filter, filtered, deny, rememberFocus, initialGroup]);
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
        return deny("undo");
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
    setManaging(undefined);
    if (outcome === "denied") return deny("access");
    if (outcome === "saved" || outcome === "refresh") {
      load(cursors, !managing && outcome === "saved");
      setCatalogSaved(!!managing && outcome === "saved");
      setUndo(previousOrder);
    }
  }
  function restoreFocus() {
    // A privacy check removes the rows while the session is verified.
    // Reconnect to the same group and layout only if it still matches.
    const original = trigger.current;
    const button = original?.isConnected
      ? original
      : original?.id
        ? document.getElementById(original.id)
        : null;
    if (button instanceof HTMLButtonElement && !button.disabled) button.focus();
    else (heading.current ?? document.getElementById("guest-denied"))?.focus();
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
    if (target === "export") {
      // Open only after the current selection and permissions are re-read.
      setPanel("preparing");
      setStatus("checking");
      setCursors([...cursors]);
    } else setPanel(target);
  }
  function actions(group: GuestGroup, layout: "table" | "mobile") {
    const id = "guest-" + layout + "-" + group.id;
    return (
      <>
        <button
          type="button"
          className="button button--secondary"
          disabled={busy}
          id={id + "-view"}
          aria-label={d.view + " " + group.name}
          onClick={(e) => openPanel(group.id, e.currentTarget)}
        >
          {d.view}
        </button>
        {action(group, id + "-edit")}
      </>
    );
  }
  function action(group: GuestGroup | "new", id?: string) {
    if (!results?.editable) return null;
    return (
      <button
        type="button"
        id={id}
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
                setManaging(results.catalog);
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
      {status === "failed" && (
        <>
          <p role="alert">{l.failed}</p>
          <button onClick={() => load(cursors)}>{l.retry}</button>
        </>
      )}
      {results && (
        <>
          {!checking && (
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
          )}
          <CategoryTotals
            results={checking ? undefined : results}
            locale={locale}
          />
          <DirectoryFilters
            checking={checking}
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
                        <td>{actions(group, "table")}</td>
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
                    <div className="button-row">{actions(group, "mobile")}</div>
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
      {panel && panel !== "preparing" && results && (
        <GuestPanel
          target={panel}
          revision={panelRevision}
          checking={checking}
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
      {managing && (
        <Manager
          api={api}
          tag={tag}
          catalog={managing}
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
