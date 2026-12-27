import {
  fullEvent,
  guestLabelTypes,
  emptyGuestDetails,
  type GuestLabel,
  type GuestCatalog,
  type GuestDetails,
  type GuestPerson,
} from "@vowora/contracts";
import type { AppLocale } from "../../../../i18n/messages";
import { labelMessages } from "../../../../lib/guest-label-messages";

export function labelName(label: GuestLabel, locale: AppLocale) {
  return (
    label.name ??
    labelMessages[locale][label.id as keyof typeof labelMessages.en]
  );
}
export function Badge({
  label,
  locale,
}: {
  label: GuestLabel;
  locale: AppLocale;
}) {
  return (
    <span className="guest-badge">
      <span aria-hidden style={{ backgroundColor: label.color }} />
      <span className="sr-only">{labelMessages[locale][label.type]} · </span>
      {labelName(label, locale)}
    </span>
  );
}
function personName(p: GuestPerson, locale: AppLocale) {
  return p.name || labelMessages[locale][p.age] + " " + p.number;
}
type LabelProps = { locale: AppLocale; catalog: GuestCatalog };
export function Summary({
  catalog,
  locale,
  details,
  filter = [],
}: LabelProps & { details?: GuestDetails; filter?: string[] }) {
  if (!details) return null;
  const l = labelMessages[locale];
  const labels = catalog.labels;
  const badges = (ids: string[]) =>
    labels
      .filter((v) => ids.includes(v.id))
      .map((v) => <Badge key={v.id} label={v} locale={locale} />);
  return (
    <div className="guest-summary">
      {fullEvent(details, labels) && <strong>{l.full}</strong>}
      <div>{badges(details.labels)}</div>
      {details.dietary.map((d) => {
        const label = labels.find((v) => v.id === d.id);
        return (
          label && (
            <span key={d.id}>
              <Badge label={label} locale={locale} /> × {d.count}
            </span>
          )
        );
      })}
      {details.people.map((p) => {
        const matches = p.labels.some((id) => filter.includes(id));
        return (
          <div key={p.id}>
            {matches ? (
              <mark>{personName(p, locale)}</mark>
            ) : (
              personName(p, locale)
            )}{" "}
            {p.name && <small>({l[p.age]})</small>} {badges(p.labels)}
          </div>
        );
      })}
    </div>
  );
}
export function toggle(ids: string[], id: string) {
  return ids.includes(id) ? ids.filter((v) => v !== id) : [...ids, id];
}
export function Choices({
  labels,
  selected,
  set,
  locale,
}: {
  labels: GuestLabel[];
  selected: string[];
  set: (ids: string[]) => void;
  locale: AppLocale;
}) {
  return labels.map((label) => (
    <label key={label.id} className="guest-confirm">
      <input
        type="checkbox"
        checked={selected.includes(label.id)}
        onChange={() => set(toggle(selected, label.id))}
      />
      <Badge label={label} locale={locale} />
    </label>
  ));
}
export function LabelFilter({
  catalog,
  locale,
  selected,
  set,
}: LabelProps & { selected: string[]; set: (ids: string[]) => void }) {
  const l = labelMessages[locale];
  return (
    <details className="guest-filter">
      <summary>
        {l.filter}
        {selected.length > 0 && " (" + selected.length + ")"}
      </summary>
      <div className="guest-options">
        {([...guestLabelTypes, "hidden"] as const).map((type) => {
          const labels = catalog.labels.filter((v) =>
            type === "hidden"
              ? v.hidden && catalog.assigned.includes(v.id)
              : !v.hidden && v.type === type,
          );
          return (
            labels.length > 0 && (
              <fieldset key={type}>
                <legend>{l[type]}</legend>
                <Choices
                  labels={labels}
                  selected={selected}
                  set={set}
                  locale={locale}
                />
              </fieldset>
            )
          );
        })}
      </div>
      {selected.length > 0 && (
        <button type="button" onClick={() => set([])}>
          {l.clear}
        </button>
      )}
    </details>
  );
}
function nextNumber(people: GuestPerson[], age: GuestPerson["age"]) {
  return (
    1 +
    people.reduce(
      (max, p) => (p.age === age ? Math.max(max, p.number) : max),
      0,
    )
  );
}
function quantity(d: GuestDetails, id: string, count: number) {
  const rows = d.dietary.filter((v) => v.id !== id);
  if (count !== 0) rows.push({ id, count });
  return rows;
}
export function DetailEditor({
  catalog,
  locale,
  details = emptyGuestDetails(),
  before,
  change,
  pending,
}: LabelProps & {
  details?: GuestDetails;
  before?: GuestDetails;
  change: (details: GuestDetails) => void;
  pending: boolean;
}) {
  const l = labelMessages[locale];
  const { people } = details;
  // Reserve saved identifiers while an age classification is being edited.
  const reserved = [...people, ...(before?.people ?? [])];
  const { labels } = catalog;
  function person(index: number, patch: Partial<GuestPerson>) {
    const updated = people.map((p, i) =>
      i === index ? { ...p, ...patch } : p,
    );
    // Identifying a person can increase a category minimum. Unchecking or
    // removing someone never silently drops an independently recorded total.
    let dietary = details.dietary;
    for (const id of patch.labels ?? []) {
      const label = labels.find((v) => v.id === id);
      if (label?.type !== "dietary" || label.hidden) continue;
      const min = updated.filter((p) => p.labels.includes(id)).length;
      if (min > (dietary.find((d) => d.id === id)?.count ?? 0))
        dietary = quantity({ ...details, dietary }, id, min);
    }
    change({ ...details, people: updated, dietary });
  }
  function add(age: GuestPerson["age"]) {
    change({
      ...details,
      people: [
        ...people,
        {
          age,
          id: crypto.randomUUID(),
          name: null,
          number: nextNumber(reserved, age),
          labels: [],
        },
      ],
    });
  }
  return (
    <details className="guest-details" id="guest-details">
      <summary>{l.details}</summary>
      <fieldset disabled={pending}>
        <legend>{l.attendance}</legend>
        <Choices
          labels={labels.filter((v) => v.type === "attendance" && !v.hidden)}
          selected={details.labels}
          set={(ids) => change({ ...details, labels: ids })}
          locale={locale}
        />
        {fullEvent(details, labels) && <strong>{l.full}</strong>}
      </fieldset>
      {labels.some((v) => v.type === "general") && (
        <fieldset disabled={pending}>
          <legend>{l.general}</legend>
          <Choices
            labels={labels.filter((v) => v.type === "general")}
            selected={details.labels}
            set={(ids) => change({ ...details, labels: ids })}
            locale={locale}
          />
        </fieldset>
      )}
      <fieldset disabled={pending}>
        <legend>{l.dietary}</legend>
        <p>{l.guidance}</p>
        {labels
          .filter(
            (v) =>
              v.type === "dietary" &&
              (!v.hidden || before?.dietary.some((d) => d.id === v.id)),
          )
          .map((label) => {
            const previous = before?.dietary.find((d) => d.id === label.id);
            const count = details.dietary.find((d) => d.id === label.id)?.count;
            return (
              <label key={label.id}>
                <Badge label={label} locale={locale} />
                <input
                  type="number"
                  min={0}
                  step={1}
                  max={label.hidden ? previous?.count : undefined}
                  inputMode="numeric"
                  value={count ?? ""}
                  placeholder="0"
                  onChange={(e) =>
                    change({
                      ...details,
                      dietary: quantity(
                        details,
                        label.id,
                        Number(e.target.value),
                      ),
                    })
                  }
                />
              </label>
            );
          })}
      </fieldset>
      <fieldset disabled={pending}>
        <legend>{l.people}</legend>
        {people.map((p, i) => {
          const previous = before?.people.find((old) => old.id === p.id);
          return (
            <fieldset key={p.id}>
              <legend>{personName(p, locale)}</legend>
              <label>
                {l.personName}
                <input
                  autoComplete="off"
                  maxLength={200}
                  value={p.name ?? ""}
                  onChange={(e) => person(i, { name: e.target.value || null })}
                />
              </label>
              <label>
                {l.type}
                <select
                  value={p.age}
                  onChange={(e) => {
                    const age = e.target.value as GuestPerson["age"];
                    person(i, {
                      age,
                      number:
                        previous?.age === age
                          ? previous.number
                          : nextNumber(reserved, age),
                    });
                  }}
                >
                  <option value="adult">{l.adult}</option>
                  <option value="child">{l.child}</option>
                </select>
              </label>
              <Choices
                labels={labels.filter(
                  (v) =>
                    v.type !== "attendance" &&
                    (!v.hidden || previous?.labels.includes(v.id)),
                )}
                selected={p.labels}
                set={(ids) => person(i, { labels: ids })}
                locale={locale}
              />
              <button
                type="button"
                className="button button--secondary"
                onClick={() =>
                  change({
                    ...details,
                    people: people.filter((other) => other.id !== p.id),
                  })
                }
              >
                {l.remove}
              </button>
            </fieldset>
          );
        })}
        <div className="button-row">
          <button
            type="button"
            className="button button--secondary"
            onClick={() => add("adult")}
          >
            {l.addAdult}
          </button>
          <button
            type="button"
            className="button button--secondary"
            onClick={() => add("child")}
          >
            {l.addChild}
          </button>
        </div>
      </fieldset>
    </details>
  );
}
