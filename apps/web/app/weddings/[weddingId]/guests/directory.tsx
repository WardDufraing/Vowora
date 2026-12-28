import { useCallback, useId, useLayoutEffect, useRef } from "react";
import type {
  GuestCatalog,
  GuestCollection,
  GuestFilter,
} from "@vowora/contracts";
import type { AppLocale } from "../../../../i18n/messages";
import { guestMessages } from "../../../../lib/guest-messages";
import { directoryMessages } from "../../../../lib/guest-directory-messages";
import { labelMessages } from "../../../../lib/guest-label-messages";
import { Badge, LabelFilter, toggle } from "./labels";

export const emptyFilter: GuestFilter = { search: "", labels: [] };
export function active(filters: GuestFilter) {
  return !!(
    filters.labels.length ||
    filters.search.trim() ||
    filters.confirmed !== undefined
  );
}

// Disabling a focused control or withholding a private label can move
// focus to the body (or Radix's dialog). Restore only that lost focus.
export function useFilterFocus(pending: boolean) {
  const restore = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (pending) return;
    const recover = restore.current;
    restore.current = null;
    recover?.();
  });
  return useCallback(() => {
    const field = document.activeElement;
    if (
      !(field instanceof HTMLElement) ||
      !field.closest("[data-guest-controls]")
    )
      return;
    const dialog = field.closest('[role="dialog"]');
    restore.current = () => {
      if (
        document.activeElement !== document.body &&
        document.activeElement !== dialog
      )
        return;
      const target = field.isConnected
        ? field
        : document.getElementById(field.id);
      target?.focus();
    };
  }, []);
}

export function DirectoryFilters({
  locale,
  catalog: source,
  filters: selection,
  checking = false,
  change,
}: {
  locale: AppLocale;
  catalog: GuestCatalog;
  filters: GuestFilter;
  checking?: boolean;
  change: (filters: GuestFilter) => void;
}) {
  const d = directoryMessages[locale],
    l = guestMessages[locale];
  const search = useRef<HTMLInputElement>(null);
  const controlId = useId();
  // Keep the search field and native disclosures mounted through a
  // recheck, without rendering the previous private criteria or labels.
  const filters = checking ? emptyFilter : selection;
  const catalog = checking ? { ...source, labels: [] } : source;
  return (
    <div className="guest-filters" data-guest-controls>
      <div className="guest-toolbar">
        <label className="field">
          {d.search}
          <input
            ref={search}
            type="search"
            readOnly={checking}
            autoComplete="off"
            maxLength={200}
            value={filters.search}
            onChange={(e) => change({ ...filters, search: e.target.value })}
          />
        </label>
        <label className="field">
          {l.status}
          <select
            disabled={checking}
            value={String(filters.confirmed ?? "")}
            onChange={(e) =>
              change({
                ...filters,
                confirmed:
                  e.target.value === "" ? undefined : e.target.value === "true",
              })
            }
          >
            <option value="">{d.all}</option>
            <option value="true">{l.confirmed}</option>
            <option value="false">{l.unconfirmed}</option>
          </select>
        </label>
      </div>
      <LabelFilter
        controlId={controlId}
        catalog={catalog}
        locale={locale}
        selected={filters.labels}
        set={(labels) => change({ ...filters, labels })}
      />
      {active(filters) && (
        <div className="button-row">
          {filters.labels.map((id) => {
            const label = catalog.labels.find((l) => l.id === id);
            return (
              <button
                className="button button--secondary"
                type="button"
                key={id}
                id={controlId + "-remove-" + id}
                onClick={() => {
                  search.current?.focus();
                  change({ ...filters, labels: toggle(filters.labels, id) });
                }}
              >
                <span className="sr-only">
                  {labelMessages[locale].clear} ·{" "}
                </span>
                {label ? (
                  <Badge label={label} locale={locale} />
                ) : (
                  labelMessages[locale].unknown
                )}{" "}
                <span aria-hidden>×</span>
              </button>
            );
          })}
          <button
            type="button"
            id={controlId + "-clear"}
            onClick={() => {
              search.current?.focus();
              change(emptyFilter);
            }}
          >
            {labelMessages[locale].clear}
          </button>
        </div>
      )}
    </div>
  );
}

export function CategoryTotals({
  locale,
  results,
}: {
  locale: AppLocale;
  results: GuestCollection | undefined;
}) {
  const d = directoryMessages[locale],
    l = guestMessages[locale];
  const number = new Intl.NumberFormat(locale);
  const labels = new Map(
    results?.catalog.labels.map((label) => [label.id, label]),
  );
  return (
    <details className="guest-details">
      <summary>{d.categories}</summary>
      <p>{d.scope}</p>
      {(["attendance", "dietary"] as const).map(
        (type) =>
          results &&
          results[type].length > 0 && (
            <section key={type}>
              <h2>{labelMessages[locale][type]}</h2>
              <dl className="guest-categories">
                {results[type].map((row) => {
                  const label = labels.get(row.id);
                  return (
                    label && (
                      <div key={row.id}>
                        <dt>
                          <Badge label={label} locale={locale} />
                        </dt>
                        {(["confirmed", "unconfirmed"] as const).map((key) => {
                          const count = row[key];
                          return (
                            <dd key={key}>
                              {l[key]}{" "}
                              {typeof count === "number" ? (
                                <strong>{number.format(count)}</strong>
                              ) : (
                                <>
                                  <strong>{number.format(count.total)}</strong>{" "}
                                  · {l.adults} {number.format(count.adults)} ·{" "}
                                  {l.children} {number.format(count.children)}
                                </>
                              )}
                            </dd>
                          );
                        })}
                        {typeof row.confirmed === "number" &&
                          typeof row.unconfirmed === "number" && (
                            <dd>
                              {l.listed}{" "}
                              <strong>
                                {number.format(row.confirmed + row.unconfirmed)}
                              </strong>
                            </dd>
                          )}
                      </div>
                    )
                  );
                })}
              </dl>
            </section>
          ),
      )}
    </details>
  );
}
