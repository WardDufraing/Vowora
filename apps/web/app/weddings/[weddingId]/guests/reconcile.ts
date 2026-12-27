import {
  emptyGuestDetails,
  type GuestDetails,
  type GuestFields,
  type GuestCatalog,
  type GuestGroup,
} from "@vowora/contracts";

const baseKeys = ["name", "adults", "children", "confirmed"] as const;
const detailKeys = ["labels", "dietary", "people"] as const;
type Key = (typeof baseKeys)[number] | (typeof detailKeys)[number];
export type SaveCycle = {
  // Keep intended edits through intermediate matches, and track the specific
  // fields that a lost PATCH may have changed at the current version.
  pending: Set<Key>;
  submitted: Set<Key>;
};
function equal(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function trackDetails(
  target: Set<Key>,
  before?: GuestDetails,
  after?: GuestDetails,
) {
  const a = before ?? emptyGuestDetails(),
    b = after ?? emptyGuestDetails();
  for (const key of detailKeys) if (!equal(a[key], b[key])) target.add(key);
}
export function trackFields(
  target: Set<Key>,
  before: GuestGroup,
  after: GuestFields,
) {
  for (const key of baseKeys) if (before[key] !== after[key]) target.add(key);
  trackDetails(target, before.details, after.details);
}
export function reconcile(
  original: GuestGroup,
  current: GuestGroup,
  draft: GuestFields,
  cycle: SaveCycle,
) {
  const merged = { ...draft };
  let conflict = false,
    detailConflict = false;
  function take<T>(key: Key, previous: T, saved: T, pending: T): T {
    if (!cycle.pending.has(key)) return saved;
    if (!equal(saved, pending)) {
      // Two writes can hide a reversal after an interrupted request.
      const reversal =
        current.version > original.version + 1 && cycle.submitted.has(key);
      if (reversal || !equal(previous, saved)) {
        conflict = true;
        if (key === "labels" || key === "dietary" || key === "people")
          detailConflict = true;
      }
    }
    return pending;
  }
  function mergeKey<K extends (typeof baseKeys)[number]>(key: K) {
    merged[key] = take(key, original[key], current[key], draft[key]);
  }
  for (const key of baseKeys) mergeKey(key);
  if (original.details || current.details || draft.details) {
    const a = original.details ?? emptyGuestDetails(),
      b = current.details ?? emptyGuestDetails(),
      c = draft.details ?? emptyGuestDetails();
    merged.details = {
      labels: take("labels", a.labels, b.labels, c.labels),
      dietary: take("dietary", a.dietary, b.dietary, c.dietary),
      people: take("people", a.people, b.people, c.people),
    };
  }
  return { merged, conflict, detailConflict };
}

export function assignedIds(d: GuestDetails) {
  return [
    ...d.labels,
    ...d.dietary.map((v) => v.id),
    ...d.people.flatMap((p) => p.labels),
  ];
}
// A renamed option needs explicit review under its new meaning. Show the
// original draft alongside the proposal even for removed or hidden options.
export function rebaseDetails(
  previous: GuestCatalog,
  current: GuestCatalog,
  draft: GuestDetails,
  merged: GuestDetails,
  saved = emptyGuestDetails(),
  original = emptyGuestDetails(),
) {
  const old = new Map(previous.labels.map((v) => [v.id, v]));
  const labels = new Map(current.labels.map((v) => [v.id, v]));
  const selected = [...assignedIds(draft), ...assignedIds(original)];
  const review = selected.some((id) => {
    const a = old.get(id),
      b = labels.get(id);
    return !a || !b || a.name !== b.name || a.hidden !== b.hidden;
  });
  const available = (id: string) => labels.has(id) && !labels.get(id)!.hidden;
  const group = merged.labels.filter(available);
  // A concurrent guided removal may itself have reassigned the group.
  if (group.length !== merged.labels.length) group.push(...saved.labels);
  const details = {
    labels: [...new Set(group)],
    dietary: merged.dietary.flatMap((d) => {
      if (available(d.id)) return [d];
      const limit = saved.dietary.find((before) => before.id === d.id)?.count;
      return limit ? [{ ...d, count: Math.min(limit, d.count) }] : [];
    }),
    people: merged.people.map((p) => ({
      ...p,
      labels: p.labels.filter(
        (id) =>
          available(id) ||
          saved.people.find((old) => old.id === p.id)?.labels.includes(id),
      ),
    })),
  };
  return { review, details };
}
