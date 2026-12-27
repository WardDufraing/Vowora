import { and, eq, or, sql } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  defaultGuestLabels,
  guestLabelColors,
  guestLabelFilterSchema,
  guestLabelTypes,
  validDietaryCounts,
  type GuestLabel,
  type GuestDetails,
  type GuestLabelCommand,
} from "@vowora/contracts";
import type { WeddingMembership } from "@vowora/domain";
import { guestGroups as groups, guestCatalogs } from "./schema.js";
import type { WeddingDatabase } from "./weddings.js";
import { createUuidV7 } from "./uuid.js";

export class GuestGroupError extends Error {
  constructor(
    readonly reason:
      | "denied"
      | "conflict"
      | "invalid_page"
      | "invalid_labels"
      | "catalog_changed"
      | "assigned",
  ) {
    super("Guest group operation unavailable");
  }
}
function invalid(): never {
  throw new GuestGroupError("invalid_labels");
}

// Compute usage across the entire directory, never just the visible page.
const assignedIds = sql`(jsonb_path_query_array(${groups.details},'$.labels[*]') ||
jsonb_path_query_array(${groups.details},'$.people[*].labels[*]') ||
jsonb_path_query_array(${groups.details},'$.dietary[*].id'))`;
export function assignedTo(id: string) {
  return sql`${assignedIds} @> ${JSON.stringify([id])}::jsonb`;
}
export function labelFilter(labels: GuestLabel[], input: string[]) {
  const { labels: ids } = guestLabelFilterSchema.parse({ labels: input });
  if (ids.some((id) => !labels.some((l) => l.id === id))) return sql`false`;
  // OR within each label type, AND across types (DEC-720).
  return and(
    ...guestLabelTypes.map((type) =>
      or(
        ...labels
          .filter((l) => l.type === type && ids.includes(l.id))
          .map((l) => assignedTo(l.id)),
      ),
    ),
  );
}
export async function loadCatalog<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  weddingId: string,
) {
  const [saved] = await db
    .select()
    .from(guestCatalogs)
    .where(eq(guestCatalogs.weddingId, weddingId));
  return {
    labels: saved?.labels ?? defaultGuestLabels(),
    version: saved?.version ?? 0,
    plannerManagement: saved?.plannerManagement ?? false,
  };
}
export async function catalogFor<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
) {
  const catalog = await loadCatalog(db, member.weddingId);
  return {
    ...catalog,
    canGrant: member.role === "partner",
    canManageParts:
      member.role === "partner" ||
      (member.role === "planner" && catalog.plannerManagement),
  };
}
export async function assignedLabels<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  weddingId: string,
) {
  const rows = await db
    .selectDistinct({
      id: sql<string>`jsonb_array_elements_text(${assignedIds})`,
    })
    .from(groups)
    .where(eq(groups.weddingId, weddingId));
  return rows.map((r) => r.id);
}
export function checkAssignments(
  labels: GuestLabel[],
  details: GuestDetails,
  total: number,
  before?: GuestDetails,
) {
  const byId = new Map(labels.map((l) => [l.id, l]));
  function check(id: string, types: GuestLabel["type"][], existing = false) {
    const l = byId.get(id);
    if (!l || !types.includes(l.type) || (l.hidden && !existing)) invalid();
  }
  for (const id of details.labels)
    check(id, ["general", "attendance"], before?.labels.includes(id));
  for (const d of details.dietary) {
    const previous = before?.dietary.find((entry) => entry.id === d.id);
    check(d.id, ["dietary"], !!previous && d.count <= previous.count);
  }
  for (const p of details.people) {
    const old = before?.people.find((person) => person.id === p.id);
    if (old?.age === p.age && old.number !== p.number) invalid();
    for (const id of p.labels)
      check(id, ["dietary", "general"], old?.labels.includes(id));
  }
  if (
    !validDietaryCounts(
      details,
      total,
      labels.filter((l) => l.type === "dietary").map((l) => l.id),
    )
  )
    invalid();
}

type Catalog = Awaited<ReturnType<typeof catalogFor>>;
type Change = GuestLabelCommand["change"];
export function changeCatalog(catalog: Catalog, change: Change) {
  const { labels, canManageParts, canGrant } = catalog;
  function manageParts() {
    if (!canManageParts) throw new GuestGroupError("denied");
  }
  if (change.action === "grant") {
    if (!canGrant) throw new GuestGroupError("denied");
    catalog.plannerManagement = change.enabled;
  } else if (change.action === "order") {
    manageParts();
    const parts = labels.filter((l) => l.type === "attendance");
    if (
      change.parts.length !== parts.length ||
      parts.some((l) => !change.parts.includes(l.id))
    )
      invalid();
    catalog.labels = [
      ...change.parts.map((id) => parts.find((l) => l.id === id)!),
      ...labels.filter((l) => l.type !== "attendance"),
    ];
  } else if (change.action === "create") {
    if (change.type === "attendance") manageParts();
    labels.push({
      type: change.type,
      name: change.name,
      id: createUuidV7(),
      color: change.color ?? guestLabelColors[change.type],
      hidden: false,
    });
  } else {
    const label = labels.find((l) => l.id === change.id);
    if (!label) invalid();
    if (label.type === "attendance" && change.action !== "color") manageParts();
    if (change.action === "color") label.color = change.color;
    else if (change.action === "hide") {
      if (label.name !== null && label.type !== "attendance") invalid();
      label.hidden = change.hidden;
    } else {
      if (label.name === null) invalid();
      if (change.action === "rename") label.name = change.name;
      else if (change.action === "delete") {
        catalog.labels = labels.filter((l) => l.id !== label.id);
        if (
          change.replacements.some(
            (id) =>
              label.type !== "attendance" ||
              !catalog.labels.some(
                (l) => l.type === "attendance" && !l.hidden && l.id === id,
              ),
          )
        )
          invalid();
      }
    }
    return label;
  }
}

export function removeAssignments(
  details: GuestDetails,
  id: string,
  replacements: string[],
): GuestDetails {
  const without = (ids: string[]) => ids.filter((v) => v !== id);
  return {
    labels: [...new Set([...without(details.labels), ...replacements])],
    dietary: details.dietary.filter((d) => d.id !== id),
    people: details.people.map((p) => ({ ...p, labels: without(p.labels) })),
  };
}
