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
    return (
      row && {
        ...row,
        area: "decisions" as const,
        relationship: await relationship(
          session,
          this.weddingId,
          input.recordId,
          input.actorId,
        ),
        visibility: "wedding_shared" as const,
      }
    );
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
  return share?.shared
    ? ("explicitly_shared" as const)
    : ("workspace" as const);
}

export function recordsFor(member: WeddingMembership, action: "view" | "edit") {
  const allowed = permits(member, action)
    ? sql`true`
    : permits(member, action, "decisions", "explicitly_shared")
      ? sql`exists(select 1 from ${decisionShares} where ${decisionShares.weddingId}=${decisions.weddingId} and ${decisionShares.decisionId}=${decisions.id} and ${decisionShares.actorId}=${member.actorId} and ${decisionShares.shared})`
      : sql`false`;
  return and(eq(decisions.weddingId, member.weddingId), allowed)!;
}

export async function reader<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  actorId: string,
  weddingId: string,
) {
  const loaded = await new DatabaseWeddingAuthorizationState(
    db,
  ).loadWeddingMembership({ actorId, weddingId });
  if (!loaded) throw new DecisionError("denied");
  const member = parseWeddingMembership(loaded.membership);
  if (
    !permits(member, "view") &&
    !permits(member, "view", "decisions", "explicitly_shared")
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
  const member = members.values().next().value;
  if (!member) throw new DecisionError("denied");
  const relation =
    resource.kind === "existing"
      ? await relationship(call.session, weddingId, resource.id, actorId)
      : "new_record";
  if (!permits(member, "edit", "decisions", relation))
    throw new DecisionError("denied");
  if (
    resource.kind === "catalog" &&
    !permits(member, "edit") &&
    !permits(member, "edit", "decisions", "explicitly_shared")
  )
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
