import { and, eq, inArray, or } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  decisionShareCommandSchema,
  type DecisionShareCommand,
} from "@vowora/contracts";
import {
  createOutboxEventEnvelope,
  parseWeddingMembership,
  type AuthorizedServerOperation,
  type WeddingMembership,
} from "@vowora/domain";
import {
  decisionShares as shares,
  weddingMemberships as members,
  weddingOrganizationStaffAssignments as staff,
  user,
} from "./schema.js";
import {
  assertAuthorizedRepositoryCall,
  withAuthorizedTenantTransaction,
} from "./tenant.js";
import type { WeddingDatabase } from "./weddings.js";
import { lockedMembers } from "./membership-locks.js";
import {
  DecisionError,
  DecisionAuthorizationState,
  reader,
  writer,
  permits,
  snapshot,
} from "./decision-access.js";
import { appendAuthorizedOutboxEvent } from "./audit-outbox.js";
import { createUuidV7 } from "./uuid.js";

async function canManage<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
) {
  if (member.role === "partner") return true;
  // The current membership loader checks the live access, staff assignment
  // and restrictions. A planner must additionally hold the lead designation.
  if (member.role === "planner" && permits(member, "edit")) {
    const [lead] = await db
      .select({ id: staff.id })
      .from(staff)
      .innerJoin(members, eq(members.id, staff.weddingMembershipId))
      .where(
        and(
          eq(members.actorId, member.actorId),
          eq(members.weddingId, member.weddingId),
          eq(staff.status, "active"),
          eq(staff.isLead, true),
        ),
      );
    if (lead) return true;
  }
  return false;
}
const roles = ["helper", "coordinator", "read_only_guest"];
function effectiveAccess(member: WeddingMembership, shared: boolean | null) {
  if (shared === false) return "none";
  const relationship = shared ? "explicitly_shared" : "workspace";
  if (permits(member, "edit", "decisions", relationship)) return "edit";
  if (permits(member, "view", "decisions", relationship)) return "view";
  return "none";
}

async function overview<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  weddingId: string,
  id: string,
) {
  const rows = await db
    .select({
      member: members,
      name: user.name,
      shared: shares.shared,
      version: shares.version,
    })
    .from(members)
    .innerJoin(user, eq(user.id, members.actorId))
    .leftJoin(
      shares,
      and(
        eq(shares.weddingId, members.weddingId),
        eq(shares.actorId, members.actorId),
        eq(shares.decisionId, id),
      ),
    )
    .where(
      and(
        eq(members.weddingId, weddingId),
        inArray(members.role, roles),
        or(eq(members.status, "active"), eq(shares.shared, true)),
      ),
    )
    .orderBy(members.id);
  return {
    members: rows.map(({ member, name, shared, version }) => {
      const { actorId, role, status, accessExpiresAt, permissionOverrides } =
        member;
      const target = parseWeddingMembership({
        actorId,
        weddingId,
        role,
        status,
        permissionOverrides,
        accessExpiresAt: accessExpiresAt?.toISOString() ?? null,
      });
      return {
        actorId,
        name,
        version: version ?? 0,
        shared: shared ?? false,
        access: effectiveAccess(target, shared),
        sharedAccess: effectiveAccess(target, true),
      };
    }),
  };
}

export async function visibleShares<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
  id: string,
) {
  return (await canManage(db, member))
    ? overview(db, member.weddingId, id)
    : null;
}

export function decisionShares<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  id: string,
  raw?: DecisionShareCommand,
) {
  const change =
    raw === undefined ? undefined : decisionShareCommandSchema.parse(raw);
  return withAuthorizedTenantTransaction(
    change ? db : snapshot(db),
    operation,
    async (call) => {
      const { actorId, activeWeddingId: weddingId } = call.authorization;
      const tx = call.session;
      if (!weddingId) throw new DecisionError("denied");
      if (!change) {
        assertAuthorizedRepositoryCall(call, {
          area: "decisions",
          action: "view",
          visibility: "wedding_shared",
          resource: { kind: "existing", id },
        });
        if (
          !(await canManage(tx, (await reader(tx, actorId, weddingId)).member))
        )
          throw new DecisionError("denied");
      } else {
        if (
          !(await canManage(tx, await writer(call, { kind: "existing", id })))
        )
          throw new DecisionError("denied");
        const locked = await lockedMembers(
          tx,
          weddingId,
          and(
            eq(members.actorId, change.actorId),
            inArray(members.role, roles),
          )!,
        );
        const [membershipId, target] = locked.entries().next().value ?? [];
        if (!membershipId || !target) throw new DecisionError("denied");
        const [before] = await tx
          .select()
          .from(shares)
          .where(
            and(
              eq(shares.weddingId, weddingId),
              eq(shares.actorId, change.actorId),
              eq(shares.decisionId, id),
            ),
          );
        // An area grant or expiry can change both sides of the confirmation
        // without advancing the share version. Check under the membership lock.
        const currentAccess = effectiveAccess(target, before?.shared ?? null);
        const resultAccess = effectiveAccess(target, change.shared);
        if (
          (before?.version ?? 0) !== change.expectedVersion ||
          ("expectedAccess" in change &&
            currentAccess !== change.expectedAccess) ||
          ("expectedResult" in change && resultAccess !== change.expectedResult)
        )
          throw new DecisionError("conflict");
        if (
          change.shared &&
          !permits(target, "view", "decisions", "explicitly_shared")
        )
          throw new DecisionError("denied");
        if ((before?.shared ?? false) !== change.shared) {
          const values = {
            shared: change.shared,
            version: change.expectedVersion + 1,
          };
          await tx
            .insert(shares)
            .values({
              ...values,
              actorId: change.actorId,
              weddingId,
              decisionId: id,
            })
            .onConflictDoUpdate({
              target: [shares.weddingId, shares.actorId, shares.decisionId],
              set: values,
            });
          const current = await new DecisionAuthorizationState(
            tx,
            weddingId,
          ).loadWeddingMembership({ actorId: change.actorId, weddingId });
          if (!current) throw new DecisionError("denied");
          const unchanged = currentAccess === resultAccess;
          await appendAuthorizedOutboxEvent(
            call.authorization,
            tx,
            createOutboxEventEnvelope(call.authorization, {
              eventId: createUuidV7(),
              schemaVersion: 1,
              eventType: "authorization.permission_scope_invalidated",
              occurredAt: new Date().toISOString(),
              payload: {
                change: "permissions_changed",
                effectiveAccess: unchanged
                  ? "unchanged"
                  : change.shared
                    ? "expanded"
                    : "reduced",
                membershipId,
                permissionScopeVersion: current.permissionScopeVersion,
                scope: "wedding",
                scopeId: weddingId,
              },
            }),
          );
          // DEC-462–466. Delivery resolves the affected member, other partner
          // and lead. Individual shares stay out of workspace activity.
          await appendAuthorizedOutboxEvent(
            call.authorization,
            tx,
            createOutboxEventEnvelope(call.authorization, {
              eventId: createUuidV7(),
              schemaVersion: 1,
              eventType: "decision.share_changed",
              occurredAt: new Date().toISOString(),
              payload: {
                decisionId: id,
                memberActorId: change.actorId,
                ...values,
              },
            }),
          );
        }
      }
      return overview(tx, weddingId, id);
    },
  );
}
