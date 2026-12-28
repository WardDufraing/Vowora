import { randomUUID } from "node:crypto";
import type { createTestDatabase } from "../migrations.js";
import * as tables from "../schema.js";
import { createUuidV7 } from "../uuid.js";
type TestDatabase = Omit<ReturnType<typeof createTestDatabase>, "$client">;

export async function seed(database: TestDatabase) {
  const actor = {
    partner: createUuidV7(),
    helper: createUuidV7(),
    outsider: createUuidV7(),
  };
  await database.insert(tables.user).values(
    Object.entries(actor).map(([name, id]) => ({
      id,
      name,
      email: `${name}@contacts.example.test`,
      emailVerified: true,
    })),
  );
  const weddingId = createUuidV7();
  const foreignWeddingId = createUuidV7();
  await database.insert(tables.weddings).values([
    {
      id: weddingId,
      name: "Contact wedding",
      timeZone: "Europe/Brussels",
      creationMode: "couple",
      creatorActorId: actor.partner,
      creationRequestId: randomUUID(),
      creationRequestFingerprint: "a".repeat(64),
    },
    {
      id: foreignWeddingId,
      name: "Foreign wedding",
      timeZone: "Europe/Brussels",
      creationMode: "couple",
      creatorActorId: actor.outsider,
      creationRequestId: randomUUID(),
      creationRequestFingerprint: "b".repeat(64),
    },
  ]);
  await database
    .insert(tables.weddingMemberships)
    .values([
      { weddingId, actorId: actor.partner, role: "partner" },
      { weddingId, actorId: actor.helper, role: "helper" },
      { weddingId: foreignWeddingId, actorId: actor.outsider, role: "partner" },
    ])
    .returning();
  return {
    actor,
    foreignWeddingId,
    weddingId,
  };
}

export async function assignPlanner(
  db: TestDatabase,
  area: "contacts" | "guests" | "decisions",
  owner: string,
  targetWedding: string,
) {
  const planner = createUuidV7();
  await db.insert(tables.user).values({
    id: planner,
    name: "Planner",
    email: planner + "@example.test",
    emailVerified: true,
  });
  const [org] = await db
    .insert(tables.organizations)
    .values({
      name: "Planning team",
      creatorActorId: planner,
      creationRequestId: randomUUID(),
      creationRequestFingerprint: "a".repeat(64),
    })
    .returning();
  const [staff] = await db
    .insert(tables.organizationMemberships)
    .values({ organizationId: org!.id, actorId: planner, role: "owner" })
    .returning();
  const [inv] = await db
    .insert(tables.weddingOrganizationInvitations)
    .values({
      weddingId: targetWedding,
      organizationId: org!.id,
      status: "accepted",
      issuedByActorId: owner,
      issuanceRequestId: randomUUID(),
      issuanceRequestFingerprint: "a".repeat(64),
      acceptedByActorId: planner,
      acceptedAt: new Date(),
      expiresAt: new Date(Date.now() + 86400000),
      permissionCeiling: [{ area, actions: ["view", "edit"] }],
    })
    .returning();
  const [access] = await db
    .insert(tables.weddingOrganizationAccesses)
    .values({
      weddingId: targetWedding,
      organizationId: org!.id,
      invitationId: inv!.id,
      grantedByActorId: owner,
      permissionCeiling: [{ area, actions: ["view", "edit"] }],
    })
    .returning();
  const [member] = await db
    .insert(tables.weddingMemberships)
    .values({
      weddingId: targetWedding,
      actorId: planner,
      role: "planner",
    })
    .returning();
  await db.insert(tables.weddingOrganizationStaffAssignments).values({
    weddingMembershipId: member!.id,
    organizationMembershipId: staff!.id,
    accessId: access!.id,
    assignedByActorId: planner,
    permissionOverrides: ["view", "edit"].map((action) => ({
      area,
      action,
      scope: "workspace",
      effect: "allow",
    })),
  });
  return { planner, accessId: access!.id };
}
