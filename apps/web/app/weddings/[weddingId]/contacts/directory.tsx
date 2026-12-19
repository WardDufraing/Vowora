"use client";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { suggestedContactTypes, type ContactView } from "@vowora/contracts";
import type { AppLocale } from "../../../../i18n/messages";
import {
  contactMessages,
  type ContactMessages,
} from "../../../../lib/contact-messages";

export function typeLabel(value: string, labels: ContactMessages) {
  const suggested = suggestedContactTypes.find((type) => type === value);
  return suggested ? labels[suggested] : value;
}

export function suggestedTypeForInput(value: string, locale: AppLocale) {
  const input = value.trim().toLocaleLowerCase(locale);
  const labels = contactMessages[locale];
  return suggestedContactTypes.find(
    (type) =>
      type === input || labels[type].toLocaleLowerCase(locale) === input,
  );
}

export function contactPath(weddingId: string, locale: AppLocale, record = "") {
  return `/weddings/${weddingId}/contacts${record ? "/" + record : ""}${locale === "en" ? "" : "?locale=" + locale}`;
}

type Filters = { search?: string; type?: string; duplicateOf?: string };

// Keep only the submitted controls and opaque page cursors in tab memory. Full
// document navigation (including sign-out) discards this context and no
// contact result or private search term is written to the URL or storage.
type DirectoryReturn = {
  contactId: string;
  scope: string;
  filters: Filters;
  cursors: string[];
  typeText: string;
  scrollY: number;
};
let directoryReturn: DirectoryReturn | undefined;

export function hasContactDirectoryContext(scope?: string, contactId?: string) {
  return (
    !!directoryReturn &&
    directoryReturn.scope === scope &&
    directoryReturn.contactId === contactId
  );
}

export function ContactNavigationLink({
  keepDirectory,
  href,
  className,
  children,
}: {
  keepDirectory: boolean;
  href: string;
  className?: string;
  children: string;
}) {
  return keepDirectory ? (
    <Link prefetch={false} href={href} className={className}>
      {children}
    </Link>
  ) : (
    <a href={href} className={className}>
      {children}
    </a>
  );
}

export function ContactDirectory({
  weddingId,
  locale,
  canCreate,
  directoryScope,
}: {
  weddingId: string;
  locale: AppLocale;
  canCreate: boolean;
  directoryScope: string;
}) {
  const labels = contactMessages[locale];
  const [returnContext] = useState(() =>
    typeof window !== "undefined" && directoryReturn?.scope === directoryScope
      ? directoryReturn
      : undefined,
  );
  const scrollToRestore = useRef(returnContext?.scrollY);
  const restoreScroll = useCallback(() => {
    if (scrollToRestore.current !== undefined) {
      window.scrollTo(0, scrollToRestore.current);
      scrollToRestore.current = undefined;
    }
  }, []);
  const [initialCursors, setInitialCursors] = useState(
    returnContext?.cursors ?? [],
  );
  const [filters, setFilters] = useState<Filters>(returnContext?.filters ?? {});
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState(returnContext?.filters.search ?? "");
  const [type, setType] = useState(returnContext?.typeText ?? "");
  return (
    <>
      <header>
        <h1>{labels.title}</h1>
        {canCreate && (
          <a
            className="button button--primary"
            href={contactPath(weddingId, locale, "new")}
          >
            {labels.new}
          </a>
        )}
      </header>
      <form
        role="search"
        className="contact-filters"
        onSubmit={(event) => {
          event.preventDefault();
          setInitialCursors([]);
          setRevision((current) => current + 1);
          setFilters({
            search: search.trim() || undefined,
            type:
              suggestedTypeForInput(type, locale) ?? (type.trim() || undefined),
          });
        }}
      >
        <label>
          {labels.search}
          <input
            type="search"
            maxLength={200}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <label>
          {labels.filter}
          <input
            list="contact-type-options"
            maxLength={64}
            value={type}
            onChange={(event) => setType(event.target.value)}
          />
        </label>
        <datalist id="contact-type-options">
          {suggestedContactTypes.map((value) => (
            <option key={value} value={labels[value]}>
              {labels[value]}
            </option>
          ))}
        </datalist>
        <button className="button" type="submit">
          {labels.apply}
        </button>
        {(filters.search || filters.type) && (
          <button
            className="button"
            type="button"
            onClick={() => {
              setInitialCursors([]);
              setType("");
              setSearch("");
              setFilters({});
            }}
          >
            {labels.clear}
          </button>
        )}
      </form>
      <ContactResults
        key={revision + JSON.stringify(filters)}
        weddingId={weddingId}
        locale={locale}
        filters={filters}
        initialCursors={initialCursors}
        onResultsReady={restoreScroll}
        onOpenRecord={(cursors, contactId) => {
          directoryReturn = {
            scope: directoryScope,
            contactId,
            filters,
            cursors,
            scrollY: window.scrollY,
            typeText: filters.type ? typeLabel(filters.type, labels) : "",
          };
        }}
      />
    </>
  );
}

type Page = {
  items: Pick<
    ContactView,
    "name" | "id" | "company" | "role" | "types" | "visibility"
  >[];
  nextCursor: string | null;
};

export function ContactResults({
  weddingId,
  locale,
  filters,
  onSourceInvalidated,
  initialCursors = [],
  onResultsReady,
  onOpenRecord,
}: {
  weddingId: string;
  locale: AppLocale;
  filters: Filters;
  onSourceInvalidated?: () => void;
  initialCursors?: string[];
  onResultsReady?: () => void;
  onOpenRecord?: (cursors: string[], contactId: string) => void;
}) {
  // Remember only previously authorized page positions. An emptied last page
  // can return to its nearest predecessor, fetching that page again.
  const [query, setQuery] = useState({ cursors: initialCursors, attempt: 0 });
  const cursor = query.cursors.at(-1) ?? "";
  const previous = useCallback(
    () =>
      setQuery((current) => ({
        cursors: current.cursors.slice(0, -1),
        attempt: current.attempt + 1,
      })),
    [],
  );
  const navigate = useCallback(
    (cursor: string) =>
      setQuery((current) => ({
        cursors: cursor ? [...current.cursors, cursor] : [],
        attempt: current.attempt + 1,
      })),
    [],
  );
  return (
    <ResultPage
      key={JSON.stringify([cursor, query.attempt])}
      weddingId={weddingId}
      locale={locale}
      filters={filters}
      onOpenRecord={
        onOpenRecord ? (id) => onOpenRecord(query.cursors, id) : undefined
      }
      onResultsReady={onResultsReady}
      onSourceInvalidated={onSourceInvalidated}
      cursor={cursor}
      previous={previous}
      retry={() =>
        setQuery((current) => ({ ...current, attempt: current.attempt + 1 }))
      }
      navigate={navigate}
    />
  );
}

function ResultPage({
  weddingId,
  locale,
  filters,
  onSourceInvalidated,
  onResultsReady,
  onOpenRecord,
  cursor,
  previous,
  retry,
  navigate,
}: {
  weddingId: string;
  locale: AppLocale;
  filters: Filters;
  onSourceInvalidated?: () => void;
  onResultsReady?: () => void;
  onOpenRecord?: (contactId: string) => void;
  cursor: string;
  navigate: (cursor: string) => void;
  previous: () => void;
  retry: () => void;
}) {
  const labels = contactMessages[locale];
  const [result, setResult] = useState<Page | "denied" | "failed" | null>(null);
  const { search, type, duplicateOf } = filters;
  useEffect(() => {
    const request = new AbortController();
    async function load() {
      const response = await fetch(
        `/api/v1/weddings/${weddingId}/contacts/search`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            search,
            type,
            duplicateOf,
            cursor: cursor || undefined,
            limit: 30,
          }),
          signal: request.signal,
          cache: "no-store",
        },
      );
      if (request.signal.aborted) return;
      if (!response.ok) {
        if (response.status === 400 && cursor && !duplicateOf) {
          navigate("");
          return;
        }
        // The cursor embeds the membership scope. If it changed, the search
        // rejects the cursor before checking whether its source is still visible.
        if (
          response.status === 401 ||
          response.status === 403 ||
          (cursor && response.status === 400)
        )
          onSourceInvalidated?.();
        setResult(
          response.status === 401 || response.status === 403
            ? "denied"
            : "failed",
        );
        return;
      }
      const { data } = (await response.json()) as { data: Page };
      if (request.signal.aborted) return;
      if (cursor && !duplicateOf && data.items.length === 0) previous();
      else setResult(data);
    }
    void load().catch(() => {
      if (!request.signal.aborted) setResult("failed");
    });
    return () => request.abort();
  }, [
    weddingId,
    search,
    type,
    duplicateOf,
    cursor,
    previous,
    navigate,
    onSourceInvalidated,
  ]);
  useLayoutEffect(() => {
    if (result && typeof result !== "string") onResultsReady?.();
  }, [result, onResultsReady]);
  if (!result) return <p role="status">{labels.loading}</p>;
  if (typeof result === "string")
    return (
      <>
        <p role="alert">{labels[result]}</p>
        <button
          className="button"
          onClick={result === "denied" ? () => navigate("") : retry}
        >
          {labels.retry}
        </button>
      </>
    );
  return (
    <>
      {result.items.length ? (
        <ul className="contact-list">
          {result.items.map((item) => (
            <li key={item.id}>
              {onOpenRecord ? (
                <Link
                  prefetch={false}
                  onNavigate={() => onOpenRecord(item.id)}
                  href={contactPath(weddingId, locale, item.id)}
                >
                  {item.name}
                </Link>
              ) : (
                <a href={contactPath(weddingId, locale, item.id)}>
                  {item.name}
                </a>
              )}
              <span>
                {[item.role, item.company].filter(Boolean).join(" · ")}
              </span>
              <small>
                {[
                  labels[item.visibility],
                  ...item.types.map((value) => typeLabel(value, labels)),
                ].join(" · ")}
              </small>
            </li>
          ))}
        </ul>
      ) : (
        <p role="status">
          {duplicateOf
            ? labels.noDuplicates
            : search || type
              ? labels.noResults
              : labels.empty}
        </p>
      )}
      {cursor && (
        <button className="button" onClick={() => navigate("")}>
          {labels.first}
        </button>
      )}
      {result.nextCursor && (
        <button className="button" onClick={() => navigate(result.nextCursor!)}>
          {labels.next}
        </button>
      )}
    </>
  );
}
