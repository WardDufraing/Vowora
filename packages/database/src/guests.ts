import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { and, count, eq, sql } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  guestFilterSchema,
  guestExportSchema,
  type GuestFilter,
  type GuestExport,
  guestLabelCommandSchema,
  removeGuestLabelAssignments,
  type GuestLabelCommand,
  type GuestLabelResult,
  createGuestGroupSchema,
  updateGuestGroupSchema,
  type GuestGroup,
  type GuestLabel,
  type CreateGuestGroup,
  type UpdateGuestGroup,
} from "@vowora/contracts";
import {
  evaluateWeddingRecordPermission,
  parseWeddingMembership,
  type AuthorizedServerOperation,
  type WeddingMembership,
} from "@vowora/domain";
import {
  guestGroups as groups,
  guestCatalogs,
  guestActivity,
  weddingMemberships,
} from "./schema.js";
import { lockedMembers } from "./membership-locks.js";
import {
  DatabaseWeddingAuthorizationState,
  type WeddingDatabase,
} from "./weddings.js";
import {
  withAuthorizedTenantTransaction,
  assertAuthorizedRepositoryCall,
  type AuthorizedTenantTransaction,
  type TransactionHost,
} from "./tenant.js";
import { emitPlanningEvent } from "./planning-events.js";

import {
  GuestGroupError,
  assignedLabels,
  assignedTo,
  catalogFor,
  loadCatalog,
  labelFilter,
  checkAssignments,
  changeCatalog,
} from "./guest-labels.js";
export { GuestGroupError };

// A group is shared at the wedding level. No assignment or explicit sharing
// relationship is inferred from creating a group or viewing another area.
function permits(
  member: WeddingMembership,
  action: "view" | "edit" | "download_export",
) {
  return evaluateWeddingRecordPermission(member, {
    actorId: member.actorId,
    weddingId: member.weddingId,
    area: "guests",
    action,
    relationship: "workspace",
    visibility: "wedding_shared",
  }).allowed;
}

export class GuestAuthorizationState<
  HKT extends PgQueryResultHKT,
> extends DatabaseWeddingAuthorizationState<HKT> {
  constructor(
    private readonly db: WeddingDatabase<HKT>,
    private readonly weddingId: string,
  ) {
    super(db);
  }
  override async loadWeddingRecord(input: {
    recordId: string;
    authorizationSession?: unknown;
  }) {
    const session = (input.authorizationSession ??
      this.db) as WeddingDatabase<HKT>;
    const [row] = await session
      .select({ weddingId: groups.weddingId })
      .from(groups)
      .where(
        and(
          eq(groups.weddingId, this.weddingId),
          eq(groups.id, input.recordId),
        ),
      )
      .limit(1);
    return (
      row && {
        ...row,
        area: "guests" as const,
        relationship: "workspace" as const,
        visibility: "wedding_shared" as const,
      }
    );
  }
}

const projection = {
  details: groups.details,
  id: groups.id,
  name: groups.name,
  adults: groups.adults,
  children: groups.children,
  confirmed: groups.confirmed,
  version: groups.version,
};

function groupRecord(
  row: Omit<GuestGroup, "details"> & { details: GuestGroup["details"] | null },
): GuestGroup {
  const { details, ...base } = row;
  return details ? { ...base, details } : base;
}

async function directory<HKT extends PgQueryResultHKT>(
  tx: WeddingDatabase<HKT>,
  actorId: string,
  weddingId: string,
) {
  const loaded = await new DatabaseWeddingAuthorizationState(
    tx,
  ).loadWeddingMembership({ actorId, weddingId });
  if (!loaded) throw new GuestGroupError("denied");
  const member = parseWeddingMembership(loaded.membership);
  if (!permits(member, "view")) throw new GuestGroupError("denied");
  return {
    scope: loaded.permissionScopeVersion,
    catalog: await catalogFor(tx, member),
    editable: permits(member, "edit"),
    exportable: permits(member, "download_export"),
  };
}

function guestPredicate(labels: GuestLabel[], filters: GuestFilter) {
  const { search, confirmed } = filters;
  // Literal substring matches, even for SQL wildcard characters. Search
  // only names, never serialized labels, dietary values or internal IDs.
  return and(
    labelFilter(labels, filters.labels),
    confirmed === undefined ? undefined : eq(groups.confirmed, confirmed),
    search
      ? sql`(strpos(lower(${groups.name}), lower(${search})) > 0
      or exists (
        select 1 from jsonb_array_elements(${groups.details}->'people') as person
        where strpos(lower(person->>'name'), lower(${search})) > 0
      ))`
      : undefined,
  );
}

// Read-only preflight, not a capability. A future generator must authorize
// again, including when a job executes or a download is requested.
export async function previewGuestExport<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  input: { actorId: string; weddingId: string; options: GuestExport },
) {
  const { actorId, weddingId } = input;
  return db.transaction(
    async (tx) => {
      const { catalog, exportable } = await directory(tx, actorId, weddingId);
      if (!exportable) throw new GuestGroupError("denied");
      const { catalogVersion, filters } = guestExportSchema.parse(
        input.options,
      );
      if (
        catalog.version !== catalogVersion ||
        filters.labels.some((id) => !catalog.labels.some((l) => l.id === id))
      )
        throw new GuestGroupError("catalog_changed");
      const [result] = await tx
        .select({ matchingGroups: count() })
        .from(groups)
        .where(
          and(
            eq(groups.weddingId, weddingId),
            guestPredicate(catalog.labels, filters),
          ),
        );
      return result!;
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

const headcount = (adults = 0, children = 0) => ({
  adults,
  children,
  total: adults + children,
});

// Aggregate each array independently. Joining the arrays to each other
// would multiply headcounts, and people already contribute to dietary counts.
async function categoryTotals<HKT extends PgQueryResultHKT>(
  tx: WeddingDatabase<HKT>,
  weddingId: string,
  labels: GuestLabel[],
) {
  const parts = tx
    .select({
      id: sql<string>`jsonb_array_elements_text(${groups.details}->'labels')`.as(
        "part_id",
      ),
      confirmed: groups.confirmed,
      adults: groups.adults,
      children: groups.children,
    })
    .from(groups)
    .where(eq(groups.weddingId, weddingId))
    .as("parts");
  const byPart = await tx
    .select({
      id: parts.id,
      confirmed: parts.confirmed,
      adults: sql`sum(${parts.adults})`.mapWith(Number),
      children: sql`sum(${parts.children})`.mapWith(Number),
    })
    .from(parts)
    .groupBy(parts.id, parts.confirmed);
  const quantities = tx
    .select({
      entry: sql`jsonb_array_elements(${groups.details}->'dietary')`.as(
        "entry",
      ),
      confirmed: groups.confirmed,
    })
    .from(groups)
    .where(eq(groups.weddingId, weddingId))
    .as("quantities");
  const category = sql<string>`${quantities.entry}->>'id'`;
  const byDiet = await tx
    .select({
      id: category,
      confirmed: quantities.confirmed,
      quantity: sql`sum((${quantities.entry}->>'count')::bigint)`.mapWith(
        Number,
      ),
    })
    .from(quantities)
    .groupBy(category, quantities.confirmed);

  const attendance = labels
    .filter((l) => l.type === "attendance" && !l.hidden)
    .map(({ id }) => ({
      id,
      confirmed: headcount(),
      unconfirmed: headcount(),
    }));
  const dietary = labels
    .filter(
      (l) =>
        l.type === "dietary" &&
        (!l.hidden || byDiet.some((d) => d.id === l.id)),
    )
    .map(({ id }) => ({ id, confirmed: 0, unconfirmed: 0 }));
  for (const row of byPart) {
    const part = attendance.find((p) => p.id === row.id);
    // Group labels can also include General labels.
    if (part)
      part[row.confirmed ? "confirmed" : "unconfirmed"] = headcount(
        row.adults,
        row.children,
      );
  }
  for (const row of byDiet) {
    const diet = dietary.find((d) => d.id === row.id);
    if (diet) diet[row.confirmed ? "confirmed" : "unconfirmed"] = row.quantity;
  }
  return { attendance, dietary };
}

export async function listGuestGroups<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  input: {
    actorId: string;
    weddingId: string;
    limit: number;
    labels?: string[];
    search?: string;
    confirmed?: boolean;
    page?: { scope: string; id: string; version: number };
  },
) {
  const { actorId, weddingId, limit, page } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new GuestGroupError("invalid_page");
  return db.transaction(
    async (tx) => {
      const { scope, catalog, editable, exportable } = await directory(
        tx,
        actorId,
        weddingId,
      );
      const tenant = eq(groups.weddingId, weddingId);
      const filter = guestPredicate(
        catalog.labels,
        guestFilterSchema.parse({
          labels: input.labels ?? [],
          search: input.search,
          confirmed: input.confirmed,
        }),
      );
      // Resolve the signed, versioned sort anchor under the same snapshot. No
      // names in cursors/URLs. A renamed or removed anchor requires a fresh page.
      let after;
      if (page) {
        if (page.scope !== scope) throw new GuestGroupError("invalid_page");
        const [anchor] = await tx
          .select({ name: groups.name })
          .from(groups)
          .where(
            and(
              tenant,
              eq(groups.id, page.id),
              eq(groups.version, page.version),
            ),
          )
          .limit(1);
        if (!anchor) throw new GuestGroupError("invalid_page");
        after = sql`(lower(${groups.name}),${groups.id}) > (lower(${anchor.name}),${page.id}::uuid)`;
      }
      const rows = await tx
        .select(projection)
        .from(groups)
        .where(and(tenant, filter, after))
        .orderBy(sql`lower(${groups.name})`, groups.id)
        .limit(limit + 1);
      const counts = await tx
        .select({
          matching: sql`count(*) filter (where ${filter ?? sql`true`})`.mapWith(
            Number,
          ),
          confirmed: groups.confirmed,
          adults: sql`sum(${groups.adults})`.mapWith(Number),
          children: sql`sum(${groups.children})`.mapWith(Number),
        })
        .from(groups)
        .where(tenant)
        .groupBy(groups.confirmed);
      const totals = {
        confirmed: headcount(),
        unconfirmed: headcount(),
        listed: headcount(),
      };
      for (const row of counts) {
        totals[row.confirmed ? "confirmed" : "unconfirmed"] = headcount(
          row.adults,
          row.children,
        );
        totals.listed = headcount(
          totals.listed.adults + row.adults,
          totals.listed.children + row.children,
        );
      }
      const items = rows.slice(0, limit).map(groupRecord);
      const last = items.at(-1);
      return {
        items,
        totals,
        matchingGroups: counts.reduce((total, row) => total + row.matching, 0),
        ...(await categoryTotals(tx, weddingId, catalog.labels)),
        editable,
        exportable,
        catalog: {
          ...catalog,
          canManageParts: editable && catalog.canManageParts,
          canGrant: editable && catalog.canGrant,
          assigned: await assignedLabels(tx, weddingId),
        },
        next:
          last && rows.length > limit
            ? { scope, id: last.id, version: last.version }
            : null,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

type Call<HKT extends PgQueryResultHKT> = AuthorizedTenantTransaction<
  WeddingDatabase<HKT>
>;
async function writer<HKT extends PgQueryResultHKT>(
  call: Call<HKT>,
  id?: string,
) {
  assertAuthorizedRepositoryCall(call, {
    area: "guests",
    action: "edit",
    visibility: "wedding_shared",
    resource: id === undefined ? { kind: "new" } : { kind: "existing", id },
  });
  const { actorId, activeWeddingId: weddingId } = call.authorization;
  if (!weddingId) throw new GuestGroupError("denied");
  const members = await lockedMembers(
    call.session,
    weddingId,
    eq(weddingMemberships.actorId, actorId),
  );
  const member = members.values().next().value;
  if (!member || !permits(member, "view") || !permits(member, "edit"))
    throw new GuestGroupError("denied");
  // A shared wedding lock for every guest writer, including first catalog
  // creation. A delete or hide cannot race an assignment into existence.
  await call.session.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${weddingId}::uuid::text,1002))`,
  );
  return { actorId, weddingId, member };
}

const keys = ["name", "adults", "children", "confirmed", "details"] as const;
async function recordActivity<HKT extends PgQueryResultHKT>(
  call: Call<HKT>,
  saved: GuestGroup,
  labels: GuestLabel[],
  before?: GuestGroup,
) {
  const occurredAt = new Date();
  const changedFields = keys.filter(
    (key) => !isDeepStrictEqual(saved[key], before?.[key]),
  );
  // Only private field history retains custom names. The catalog can later
  // rename or delete them, so an ID alone cannot describe this change.
  const changes = (row: GuestGroup) => {
    const values = Object.fromEntries(
      changedFields.map((key) => [key, row[key]]),
    );
    const details = row.details;
    if (!changedFields.includes("details") || !details) return values;
    const ids = new Set([
      ...details.labels,
      ...details.dietary.map((d) => d.id),
      ...details.people.flatMap((p) => p.labels),
    ]);
    const customLabels = labels
      .filter((l) => l.name !== null && ids.has(l.id))
      .map(({ id, type, name }) => ({ id, type, name }));
    return customLabels.length ? { ...values, customLabels } : values;
  };
  await call.session.insert(guestActivity).values({
    weddingId: call.authorization.activeWeddingId!,
    actorId: call.authorization.actorId,
    groupId: saved.id,
    version: saved.version,
    occurredAt,
    previous: before ? changes(before) : {},
    current: changes(saved),
  });
  await emitPlanningEvent(
    call,
    before ? "guest_group.updated" : "guest_group.created",
    "guest_group",
    saved.id,
    { changedFields, version: saved.version },
    occurredAt,
  );
}

export async function createGuestGroup<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  raw: CreateGuestGroup,
) {
  const { requestId, catalogVersion, ...fields } =
    createGuestGroupSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    const { weddingId, actorId: creatorActorId, member } = await writer(call);
    const requestFingerprint = createHash("sha256")
      .update(JSON.stringify(fields))
      .digest("hex");
    const [created] = await call.session
      .insert(groups)
      .values({
        ...fields,
        requestId,
        requestFingerprint,
        weddingId,
        creatorActorId,
      })
      .onConflictDoNothing({
        target: [groups.weddingId, groups.creatorActorId, groups.requestId],
      })
      .returning(projection);
    if (created) {
      // Resolve replay before checking the catalog. A lost successful POST
      // still returns its single group even after another member edits labels.
      const catalog = fields.details
        ? await catalogFor(call.session, member)
        : undefined;
      if (catalog && catalog.version !== catalogVersion)
        throw new GuestGroupError("catalog_changed");
      if (fields.details && catalog)
        checkAssignments(
          catalog.labels,
          fields.details,
          fields.adults + fields.children,
        );
      const saved = groupRecord(created);
      await recordActivity(call, saved, catalog?.labels ?? []);
      return saved;
    }
    const [existing] = await call.session
      .select(projection)
      .from(groups)
      .where(
        and(
          eq(groups.weddingId, weddingId),
          eq(groups.creatorActorId, creatorActorId),
          eq(groups.requestId, requestId),
          eq(groups.requestFingerprint, requestFingerprint),
        ),
      )
      .limit(1);
    if (!existing) throw new GuestGroupError("conflict");
    return groupRecord(existing);
  });
}

export async function updateGuestGroup<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  id: string,
  raw: UpdateGuestGroup,
) {
  const { expectedVersion, catalogVersion, ...fields } =
    updateGuestGroupSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    const { weddingId, member } = await writer(call, id);
    const target = and(eq(groups.weddingId, weddingId), eq(groups.id, id));
    const [row] = await call.session
      .select(projection)
      .from(groups)
      .where(target)
      .for("update");
    if (!row) throw new GuestGroupError("denied");
    const before = groupRecord(row);
    if (before.version !== expectedVersion)
      throw new GuestGroupError("conflict");
    // A legacy or counts-only PATCH must preserve details and cannot
    // reduce the headcount below any existing dietary category.
    const details = fields.details ?? before.details;
    const catalog = details
      ? await catalogFor(call.session, member)
      : undefined;
    if (fields.details && catalogVersion !== catalog?.version)
      throw new GuestGroupError("catalog_changed");
    if (details && catalog)
      checkAssignments(
        catalog.labels,
        details,
        fields.adults + fields.children,
        before.details,
      );
    if (
      keys.every((key) =>
        isDeepStrictEqual(
          before[key],
          key === "details" ? details : fields[key],
        ),
      )
    )
      return before;
    const [saved] = await call.session
      .update(groups)
      .set({ ...fields, version: expectedVersion + 1 })
      .where(and(target, eq(groups.version, expectedVersion)))
      .returning(projection);
    if (!saved) throw new GuestGroupError("conflict");
    const updated = groupRecord(saved);
    await recordActivity(call, updated, catalog?.labels ?? [], before);
    return updated;
  });
}

export async function readGuestGroup<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  id: string,
) {
  const snapshot: TransactionHost<WeddingDatabase<HKT>> = {
    transaction: (callback) =>
      db.transaction(callback, {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
  };
  return withAuthorizedTenantTransaction(snapshot, operation, async (call) => {
    assertAuthorizedRepositoryCall(call, {
      area: "guests",
      action: "view",
      visibility: "wedding_shared",
      resource: { kind: "existing", id },
    });
    const [group] = await call.session
      .select(projection)
      .from(groups)
      .where(
        and(
          eq(groups.weddingId, call.authorization.activeWeddingId!),
          eq(groups.id, id),
        ),
      )
      .limit(1);
    if (!group) throw new GuestGroupError("denied");
    const { version, labels } = await loadCatalog(
      call.session,
      call.authorization.activeWeddingId!,
    );
    return { ...groupRecord(group), catalog: { version, labels } };
  });
}

export async function manageGuestLabels<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  raw: GuestLabelCommand,
): Promise<GuestLabelResult> {
  const { expectedVersion, change } = guestLabelCommandSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    const { weddingId, member } = await writer(call);
    const catalog = await catalogFor(call.session, member);
    if (catalog.version !== expectedVersion)
      throw new GuestGroupError("catalog_changed");
    const originalLabels = catalog.labels;
    const previousPlannerManagement = catalog.plannerManagement;
    const target = changeCatalog(catalog, change);
    if (
      change.action === "hide" &&
      change.hidden &&
      target?.type === "attendance"
    ) {
      const [assigned] = await call.session
        .select({ id: groups.id })
        .from(groups)
        .where(and(eq(groups.weddingId, weddingId), assignedTo(target.id)))
        .limit(1);
      if (assigned) throw new GuestGroupError("assigned");
    }
    if (change.action === "preview" || change.action === "delete") {
      const affected = await call.session
        .select(projection)
        .from(groups)
        .where(and(eq(groups.weddingId, weddingId), assignedTo(change.id)))
        .orderBy(groups.id);
      // Bind confirmation to every affected record, including changes on other
      // pages between preview and deletion. Recompute under the writer lock.
      const preview = createHash("sha256")
        .update(
          JSON.stringify([
            weddingId,
            expectedVersion,
            change.id,
            affected.map((g) => [g.id, g.version]),
          ]),
        )
        .digest("hex");
      if (change.action === "preview")
        return {
          version: catalog.version,
          removal: {
            preview,
            groups: affected.map(({ name, adults, children, details }) => ({
              name,
              adults,
              children,
              details: details!,
            })),
          },
        };
      if (change.preview !== preview)
        throw new GuestGroupError("catalog_changed");
      if (
        affected.length &&
        target?.type === "attendance" &&
        !change.replacements.length
      )
        throw new GuestGroupError("assigned");
      for (const row of affected) {
        const details = removeGuestLabelAssignments(
          row.details!,
          change.id,
          change.replacements,
        );
        const [saved] = await call.session
          .update(groups)
          .set({ details, version: row.version + 1 })
          .where(
            and(
              eq(groups.weddingId, weddingId),
              eq(groups.id, row.id),
              eq(groups.version, row.version),
            ),
          )
          .returning(projection);
        if (!saved) throw new GuestGroupError("catalog_changed");
        await recordActivity(
          call,
          groupRecord(saved),
          originalLabels,
          groupRecord(row),
        );
      }
    }
    const version = expectedVersion + 1;
    const values = {
      labels: catalog.labels,
      plannerManagement: catalog.plannerManagement,
      version,
    };
    await call.session
      .insert(guestCatalogs)
      .values({ weddingId, ...values })
      .onConflictDoUpdate({ target: guestCatalogs.weddingId, set: values });
    await emitPlanningEvent(
      call,
      "guest_catalog.updated",
      "guest_catalog",
      weddingId,
      {
        version,
        change: change.action,
        ...(change.action === "grant"
          ? {
              previousPlannerManagement,
              plannerManagement: catalog.plannerManagement,
            }
          : {}),
      },
      new Date(),
    );
    return { version };
  });
}
