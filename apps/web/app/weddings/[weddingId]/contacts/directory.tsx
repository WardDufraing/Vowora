"use client";
import { useEffect, useState } from "react";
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

export function contactPath(weddingId: string, locale: AppLocale, record = "") {
  return `/weddings/${weddingId}/contacts${record ? "/" + record : ""}${locale === "en" ? "" : "?locale=" + locale}`;
}

type Filters = { search?: string; type?: string; duplicateOf?: string };

export function ContactDirectory({
  weddingId,
  locale,
  canCreate,
}: {
  weddingId: string;
  locale: AppLocale;
  canCreate: boolean;
}) {
  const labels = contactMessages[locale];
  const [filters, setFilters] = useState<Filters>({});
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState("");
  const [type, setType] = useState("");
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
          setRevision((current) => current + 1);
          setFilters({
            search: search.trim() || undefined,
            type:
              suggestedContactTypes.find(
                (t) =>
                  labels[t].toLocaleLowerCase(locale) ===
                  type.trim().toLocaleLowerCase(locale),
              ) ??
              (type.trim() || undefined),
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
}: {
  weddingId: string;
  locale: AppLocale;
  filters: Filters;
  onSourceInvalidated?: () => void;
}) {
  const [query, setQuery] = useState({ cursor: "", attempt: 0 });
  return (
    <ResultPage
      key={JSON.stringify(query)}
      weddingId={weddingId}
      locale={locale}
      filters={filters}
      onSourceInvalidated={onSourceInvalidated}
      cursor={query.cursor}
      navigate={(cursor) => setQuery({ cursor, attempt: query.attempt + 1 })}
    />
  );
}

function ResultPage({
  weddingId,
  locale,
  filters,
  onSourceInvalidated,
  cursor,
  navigate,
}: {
  weddingId: string;
  locale: AppLocale;
  filters: Filters;
  onSourceInvalidated?: () => void;
  cursor: string;
  navigate: (cursor: string) => void;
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
      if (!request.signal.aborted) setResult(data);
    }
    void load().catch(() => {
      if (!request.signal.aborted) setResult("failed");
    });
    return () => request.abort();
  }, [weddingId, search, type, duplicateOf, cursor, onSourceInvalidated]);
  if (!result) return <p role="status">{labels.loading}</p>;
  if (typeof result === "string")
    return (
      <>
        <p role="alert">{labels[result]}</p>
        <button className="button" onClick={() => navigate("")}>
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
              <a href={contactPath(weddingId, locale, item.id)}>{item.name}</a>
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
