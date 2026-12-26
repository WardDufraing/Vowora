import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  createGuestGroupSchema,
  updateGuestGroupSchema,
  type GuestGroup,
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

export class GuestGroupError extends Error {
  constructor(readonly reason: "denied" | "conflict" | "invalid_page") {
    super("Guest group operation unavailable");
  }
}

// A group is shared at the wedding level. No assignment or explicit sharing
// relationship is inferred from creating a group or viewing another area.
function permits(member: WeddingMembership, action: "view" | "edit") {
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
  id: groups.id,
  name: groups.name,
  adults: groups.adults,
  children: groups.children,
  confirmed: groups.confirmed,
  version: groups.version,
};

export async function listGuestGroups<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  input: {
    actorId: string;
    weddingId: string;
    limit: number;
    page?: { scope: string; id: string; version: number };
  },
) {
  const { actorId, weddingId, limit, page } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new GuestGroupError("invalid_page");
  return db.transaction(
    async (tx) => {
      const loaded = await new DatabaseWeddingAuthorizationState(
        tx,
      ).loadWeddingMembership({ actorId, weddingId });
      if (!loaded) throw new GuestGroupError("denied");
      const member = parseWeddingMembership(loaded.membership);
      if (!permits(member, "view")) throw new GuestGroupError("denied");
      const scope = loaded.permissionScopeVersion;
      const tenant = eq(groups.weddingId, weddingId);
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
        .where(and(tenant, after))
        .orderBy(sql`lower(${groups.name})`, groups.id)
        .limit(limit + 1);
      const counts = await tx
        .select({
          confirmed: groups.confirmed,
          adults: sql`sum(${groups.adults})`.mapWith(Number),
          children: sql`sum(${groups.children})`.mapWith(Number),
        })
        .from(groups)
        .where(tenant)
        .groupBy(groups.confirmed);
      const headcount = (adults = 0, children = 0) => ({
        adults,
        children,
        total: adults + children,
      });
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
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items,
        totals,
        editable: permits(member, "edit"),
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
  if (!member || !permits(member, "edit")) throw new GuestGroupError("denied");
  return { actorId, weddingId };
}

const keys = ["name", "adults", "children", "confirmed"] as const;
async function recordActivity<HKT extends PgQueryResultHKT>(
  call: Call<HKT>,
  saved: GuestGroup,
  before?: GuestGroup,
) {
  const occurredAt = new Date();
  const changedFields = keys.filter((key) => saved[key] !== before?.[key]);
  const changes = (row: GuestGroup) =>
    Object.fromEntries(changedFields.map((key) => [key, row[key]]));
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
  const { requestId, ...fields } = createGuestGroupSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    const { weddingId, actorId: creatorActorId } = await writer(call);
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
      await recordActivity(call, created);
      return created;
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
    return existing;
  });
}

export async function updateGuestGroup<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  id: string,
  raw: UpdateGuestGroup,
) {
  const { expectedVersion, ...fields } = updateGuestGroupSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    const { weddingId } = await writer(call, id);
    const target = and(eq(groups.weddingId, weddingId), eq(groups.id, id));
    const [before] = await call.session
      .select(projection)
      .from(groups)
      .where(target)
      .for("update");
    if (!before) throw new GuestGroupError("denied");
    if (before.version !== expectedVersion)
      throw new GuestGroupError("conflict");
    if (keys.every((key) => before[key] === fields[key])) return before;
    const [saved] = await call.session
      .update(groups)
      .set({ ...fields, version: expectedVersion + 1 })
      .where(and(target, eq(groups.version, expectedVersion)))
      .returning(projection);
    if (!saved) throw new GuestGroupError("conflict");
    await recordActivity(call, saved, before);
    return saved;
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
    return group;
  });
}
