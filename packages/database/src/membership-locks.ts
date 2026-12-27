import { and, eq, type SQL } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import { parseWeddingMembership, type WeddingMembership } from "@vowora/domain";
import {
  weddingMemberships,
  weddingOrganizationAccesses,
  weddingOrganizationStaffAssignments,
  organizationMemberships,
} from "./schema.js";
import {
  DatabaseWeddingAuthorizationState,
  type WeddingDatabase,
} from "./weddings.js";

// Mutation authorization stays current until commit. Existing restriction
// writers lock the parent organization access too, including when inserting a
// previously absent individual restriction. Re-read that restriction after
// acquiring the access lock so a waiter sees the preceding commit.
export async function lockedMembers<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  weddingId: string,
  filter: SQL,
) {
  const members = await db
    .select()
    .from(weddingMemberships)
    .where(and(eq(weddingMemberships.weddingId, weddingId), filter))
    .orderBy(weddingMemberships.id)
    .for("share");
  const result = new Map<string, WeddingMembership>();
  const state = new DatabaseWeddingAuthorizationState(db);
  for (const row of members) {
    if (row.role === "planner") {
      const locks = await db
        .select({ id: weddingOrganizationStaffAssignments.id })
        .from(weddingOrganizationAccesses)
        .innerJoin(
          weddingOrganizationStaffAssignments,
          and(
            eq(
              weddingOrganizationStaffAssignments.accessId,
              weddingOrganizationAccesses.id,
            ),
            eq(weddingOrganizationStaffAssignments.weddingMembershipId, row.id),
          ),
        )
        .innerJoin(
          organizationMemberships,
          and(
            eq(
              organizationMemberships.id,
              weddingOrganizationStaffAssignments.organizationMembershipId,
            ),
            eq(
              organizationMemberships.organizationId,
              weddingOrganizationAccesses.organizationId,
            ),
            eq(organizationMemberships.actorId, row.actorId),
          ),
        )
        .where(
          and(
            eq(weddingOrganizationAccesses.weddingId, weddingId),
            eq(weddingOrganizationAccesses.status, "active"),
            eq(weddingOrganizationStaffAssignments.status, "active"),
            eq(organizationMemberships.status, "active"),
          ),
        )
        .for("share");
      if (!locks.length) continue;
      const loaded = await state.loadWeddingMembership({
        actorId: row.actorId,
        weddingId,
      });
      if (loaded) result.set(row.id, parseWeddingMembership(loaded.membership));
    } else
      result.set(
        row.id,
        parseWeddingMembership({
          actorId: row.actorId,
          weddingId,
          status: row.status,
          role: row.role,
          accessExpiresAt: row.accessExpiresAt?.toISOString() ?? null,
          permissionOverrides: row.permissionOverrides,
        }),
      );
  }
  return result;
}
