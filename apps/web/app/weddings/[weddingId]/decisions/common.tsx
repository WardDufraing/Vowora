import { useCallback, useEffect, useRef, useState } from "react";
import type { DecisionPage, DecisionFields } from "@vowora/contracts";
import type { AppLocale } from "../../../../i18n/messages";
import { decisionMessages } from "../../../../lib/decision-messages";
import { workspaceMessages } from "../../../../lib/workspace-messages";

export type Scope = { weddingId: string; locale: AppLocale; tag: string };
export type Catalog = DecisionPage["catalog"];
export const api = ({ weddingId }: Scope) =>
  "/api/v1/weddings/" + weddingId + "/decisions";
export const href = ({ weddingId, locale }: Scope, path = "") =>
  "/weddings/" +
  weddingId +
  "/decisions" +
  path +
  (locale === "en" ? "" : "?locale=" + locale);
export const sessionHeaders = ({ tag }: Scope) => ({
  "x-vowora-decision-session": tag,
});
export function categoryName(
  locale: AppLocale,
  id: string,
  name?: string | null,
) {
  const l = decisionMessages[locale];
  return (
    name ??
    (id === "venue" || id === "budget" || id === "attire" ? l[id] : l.retired)
  );
}
export function categoryLabel(locale: AppLocale, catalog: Catalog, id: string) {
  return categoryName(
    locale,
    id,
    catalog.items.find((item) => item.id === id)?.name,
  );
}
export function CalendarDate({
  locale,
  day,
}: {
  locale: AppLocale;
  day: string;
}) {
  return (
    <time dateTime={day}>
      {new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeZone: "UTC",
      }).format(new Date(day + "T00:00:00Z"))}
    </time>
  );
}
export function Due({
  locale,
  item,
}: {
  locale: AppLocale;
  item: Pick<DecisionFields, "status" | "dueDate">;
}) {
  const l = decisionMessages[locale];
  return (
    item.dueDate && (
      <span>
        {item.status === "deferred" ? l.follow : l.dueDate}{" "}
        <CalendarDate locale={locale} day={item.dueDate} />
      </span>
    )
  );
}
export function Unavailable({ scope }: { scope: Scope }) {
  const labels = workspaceMessages(scope.locale);
  return (
    <>
      <div role="alert">
        <h1>{labels.itemUnavailable}</h1>
      </div>
      <a href={href(scope).replace("/decisions", "/dashboard")}>
        {labels.itemUnavailableAction}
      </a>
    </>
  );
}

type Reader<T> = { parse(value: unknown): { data: T } };
// Retain an in-memory editor across transient failures but suppress its
// display while rechecking access. Denial tears down the entire subtree.
export function useDecisions<T>(scope: Scope, path: string, schema: Reader<T>) {
  const [pages, setPages] = useState<string[]>([]);
  const [data, setData] = useState<T>();
  const [state, setState] = useState<"ready" | "loading" | "failed" | "denied">(
    "loading",
  );
  const denied = useRef(false);
  const [actionFailed, setActionFailed] = useState(false);
  // A navigation prompt can invoke Save even while its form is hidden.
  // Include background reads and the gap before React commits a refresh.
  const checkedData = useRef<T | undefined>(undefined);
  const accessChecked = useCallback(
    () => data !== undefined && checkedData.current === data,
    [data],
  );
  const focusHeading = useRef(false);
  useEffect(() => {
    if (state === "ready" && focusHeading.current) {
      focusHeading.current = false;
      document.getElementById("decision-heading")?.focus();
    }
  }, [state, data]);
  const url = api(scope) + path;
  const { tag } = scope;
  const deny = useCallback(() => {
    denied.current = true;
    checkedData.current = undefined;
    setData(undefined);
    setState("denied");
  }, []);
  const reload = useCallback((result?: "denied" | "saved") => {
    if (denied.current) return;
    if (result) setActionFailed(result === "denied");
    checkedData.current = undefined;
    focusHeading.current = true;
    setState("loading");
    setPages([]);
  }, []);
  useEffect(() => {
    let request: AbortController | undefined;
    const cursor = pages.at(-1);
    async function read(signal: AbortSignal) {
      const response = await fetch(
        url + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
        {
          signal,
          headers: { "x-vowora-decision-session": tag },
          cache: "no-store",
        },
      );
      if (signal.aborted || denied.current) return;
      if (response.status === 401 || response.status === 403) return deny();
      if (cursor && response.status === 400) return reload();
      if (!response.ok) throw new Error();
      const fresh = schema.parse(await response.json()).data;
      if (signal.aborted || denied.current) return;
      checkedData.current = fresh;
      setData(fresh);
      setState("ready");
    }
    function refresh(check = true) {
      if (denied.current) return;
      checkedData.current = undefined;
      request?.abort();
      if (check) setState("loading");
      request = new AbortController();
      const { signal } = request;
      void read(signal).catch(() => {
        if (!signal.aborted && !denied.current) setState("failed");
      });
    }
    function visible() {
      if (document.visibilityState === "visible") refresh();
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) refresh();
    }
    refresh();
    window.addEventListener("focus", visible);
    window.addEventListener("online", visible);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", visible);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh(false);
    }, 30000);
    return () => {
      request?.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", visible);
      window.removeEventListener("online", visible);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [url, tag, pages, schema, deny, reload]);
  const l = decisionMessages[scope.locale];
  const feedback =
    state === "denied" ? (
      <Unavailable scope={scope} />
    ) : state === "loading" ? (
      <p role="status">{l.loading}</p>
    ) : state === "failed" ? (
      <div role="alert">
        {l.failed} <button onClick={() => reload()}>{l.retry}</button>
      </div>
    ) : null;
  function pagination(next: string | null, title: string) {
    function go(to: string[]) {
      setState("loading");
      setPages(to);
      focusHeading.current = true;
    }
    return (
      (pages.length > 0 || next) && (
        <nav aria-label={title} className="button-row">
          <button
            disabled={!pages.length}
            onClick={() => go(pages.slice(0, -1))}
          >
            {l.before}
          </button>
          <button disabled={!next} onClick={() => go([...pages, next!])}>
            {l.next}
          </button>
        </nav>
      )
    );
  }
  const actionFeedback =
    state === "ready" && actionFailed ? (
      <p role="alert">{l.actionDenied}</p>
    ) : null;
  return {
    state,
    feedback,
    actionFeedback,
    data,
    deny,
    reload,
    pagination,
    accessChecked,
  };
}

export async function writeDecision(
  scope: Scope,
  path: string,
  payload: unknown,
  method = "POST",
) {
  return fetch(api(scope) + path, {
    method,
    headers: { ...sessionHeaders(scope), "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}
