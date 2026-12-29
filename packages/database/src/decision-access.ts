import { and, eq, sql } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  evaluateWeddingRecordPermission,
  parseWeddingMembership,
  type WeddingMembership,
} from "@vowora/domain";
import { decisionShares, decisions, weddingMemberships } from "./schema.js";
import { lockedMembers } from "./membership-locks.js";
import {
  DatabaseWeddingAuthorizationState,
  type WeddingDatabase,
} from "./weddings.js";
import {
  assertAuthorizedRepositoryCall,
  type AuthorizedTenantTransaction,
  type TransactionHost,
} from "./tenant.js";

export class DecisionError extends Error {
  constructor(readonly reason: "denied" | "invalid" | "conflict") {
    super("Decision operation unavailable");
  }
}

export function permits(
  member: WeddingMembership,
  action: "view" | "edit",
  area: "decisions" | "guests" = "decisions",
  relationship: "workspace" | "new_record" | "explicitly_shared" = "workspace",
) {
  return evaluateWeddingRecordPermission(member, {
    actorId: member.actorId,
    weddingId: member.weddingId,
    area,
    action,
    relationship,
    visibility: "wedding_shared",
  }).allowed;
}

export function target(weddingId: string, id: string) {
  return and(eq(decisions.weddingId, weddingId), eq(decisions.id, id));
}

export class DecisionAuthorizationState<
  HKT extends PgQueryResultHKT,
> extends DatabaseWeddingAuthorizationState<HKT> {
  constructor(
    private readonly db: WeddingDatabase<HKT>,
    private readonly weddingId: string,
  ) {
    super(db);
  }
  override async loadWeddingMembership(input: {
    actorId: string;
    weddingId: string;
    authorizationSession?: unknown;
  }) {
    const base = await super.loadWeddingMembership(input);
    if (!base) return undefined;
    const session = (input.authorizationSession ??
      this.db) as WeddingDatabase<HKT>;
    // Shares are retained when revoked and each change advances precisely one
    // revision. Their sum versions this member's Decisions scope without
    // granting the runtime role write access to membership permissions.
    const [result] = await session
      .select({
        revision: sql<string>`coalesce(sum(${decisionShares.version}),0)::text`,
      })
      .from(decisionShares)
      .where(
        and(
          eq(decisionShares.weddingId, input.weddingId),
          eq(decisionShares.actorId, input.actorId),
        ),
      );
    return {
      ...base,
      permissionScopeVersion: `${base.permissionScopeVersion}:decisions:${result!.revision}`,
    };
  }

  override async loadWeddingRecord(input: {
    actorId: string;
    recordId: string;
    authorizationSession?: unknown;
  }) {
    const session = (input.authorizationSession ??
      this.db) as WeddingDatabase<HKT>;
    const [row] = await session
      .select({ weddingId: decisions.weddingId })
      .from(decisions)
      .where(target(this.weddingId, input.recordId));
    if (!row) return undefined;
    const relation = await relationship(
      session,
      this.weddingId,
      input.recordId,
      input.actorId,
    );
    if (!relation) return undefined;
    return {
      ...row,
      area: "decisions" as const,
      relationship: relation,
      visibility: "wedding_shared" as const,
    };
  }
}

export async function relationship<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  weddingId: string,
  id: string,
  actorId: string,
) {
  const [share] = await db
    .select({ shared: decisionShares.shared })
    .from(decisionShares)
    .where(
      and(
        eq(decisionShares.weddingId, weddingId),
        eq(decisionShares.decisionId, id),
        eq(decisionShares.actorId, actorId),
      ),
    );
  if (share?.shared === false) return null;
  return share?.shared
    ? ("explicitly_shared" as const)
    : ("workspace" as const);
}

export function recordsFor(member: WeddingMembership, action: "view" | "edit") {
  // Explicit removal overrides workspace View until the decision is shared
  // again. Only an absent row falls back to the area permission (DEC-461).
  const allowed = permits(member, action, "decisions", "explicitly_shared")
    ? sql`coalesce((select ${decisionShares.shared} from ${decisionShares}
        where ${decisionShares.weddingId}=${decisions.weddingId}
        and ${decisionShares.decisionId}=${decisions.id}
        and ${decisionShares.actorId}=${member.actorId}),${permits(member, action)})`
    : sql`false`;
  return and(eq(decisions.weddingId, member.weddingId), allowed)!;
}

export async function reader<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  actorId: string,
  weddingId: string,
) {
  const loaded = await new DecisionAuthorizationState(
    db,
    weddingId,
  ).loadWeddingMembership({ actorId, weddingId });
  if (!loaded) throw new DecisionError("denied");
  const member = parseWeddingMembership(loaded.membership);
  if (
    !permits(member, "view") &&
    !permits(member, "view", "decisions", "explicitly_shared") &&
    !permits(member, "edit", "decisions", "new_record")
  )
    throw new DecisionError("denied");
  return { member, scope: loaded.permissionScopeVersion };
}

export type DecisionCall<HKT extends PgQueryResultHKT> =
  AuthorizedTenantTransaction<WeddingDatabase<HKT>>;
export async function writer<HKT extends PgQueryResultHKT>(
  call: DecisionCall<HKT>,
  resource:
    { kind: "existing"; id: string } | { kind: "new" } | { kind: "catalog" },
) {
  assertAuthorizedRepositoryCall(call, {
    area: "decisions",
    action: "edit",
    visibility: "wedding_shared",
    resource: resource.kind === "catalog" ? { kind: "new" } : resource,
  });
  const { actorId, activeWeddingId: weddingId } = call.authorization;
  if (!weddingId) throw new DecisionError("denied");
  // Serialize catalog and decision changes, including the first assignment.
  await call.session.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${weddingId}::uuid::text,1003))`,
  );
  const members = await lockedMembers(
    call.session,
    weddingId,
    eq(weddingMemberships.actorId, actorId),
  );
  if (!members.size) throw new DecisionError("denied");
  // The operation was consumed before acquiring the locks. A permission
  // change (even a revoke followed by a re-share) may have committed while
  // we waited. Revalidate the version while both locks are held.
  const { member, scope } = await reader(call.session, actorId, weddingId);
  if (scope !== call.authorization.permissionScopeVersion)
    throw new DecisionError("denied");
  const relation =
    resource.kind === "existing"
      ? await relationship(call.session, weddingId, resource.id, actorId)
      : "new_record";
  if (!relation || !permits(member, "edit", "decisions", relation))
    throw new DecisionError("denied");
  return member;
}

export function snapshot<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
): TransactionHost<WeddingDatabase<HKT>> {
  return {
    transaction: (callback) =>
      db.transaction(callback, {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
  };
}
