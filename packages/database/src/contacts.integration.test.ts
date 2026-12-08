import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, it, expect } from "vitest";
import { authorizeWeddingServerOperation } from "@vowora/domain";
import { type ContactFields } from "@vowora/contracts";
import { parseTestMigrationConfig } from "./config.js";
import { createTestDatabase, withIsolatedTestSchema } from "./migrations.js";
import * as tables from "./schema.js";
import { createUuidV7 } from "./uuid.js";
import {
  createContact,
  changeContact,
  readContact,
  listContacts,
  ContactAuthorizationState,
} from "./contacts.js";
const config = parseTestMigrationConfig(process.env);
type TestDatabase = Omit<ReturnType<typeof createTestDatabase>, "$client">;

async function seed(database: TestDatabase) {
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

const fields: ContactFields = {
  name: "Violin player",
  role: null,
  company: "Synthetic music",
  address: "Test street",
  notes: null,
  visibility: "shared",
  types: ["vendor", "Quartet"],
  methods: [
    { kind: "phone", label: "office", value: "+32 555 0100", preferred: true },
    { kind: "email", label: "work", value: "a@example.test", preferred: false },
  ],
};
function operation(
  db: TestDatabase,
  actorId: string,
  weddingId: string,
  id?: string,
) {
  return authorizeWeddingServerOperation(
    { actorId },
    id
      ? {
          resource: "existing",
          weddingId,
          recordId: id,
          action: "edit",
          correlationId: randomUUID(),
        }
      : {
          resource: "new",
          weddingId,
          area: "contacts",
          action: "edit",
          correlationId: randomUUID(),
        },
    new ContactAuthorizationState(db, weddingId),
  );
}
describe("wedding contact records", () => {
  it("creates, replays, edits and archives by version, without leaking PII into events", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const cmd = { ...fields, requestId: randomUUID() };
      const create = async (input = cmd) =>
        createContact(db, await operation(db, actor.partner, weddingId), input);
      const first = await create();
      expect(await create()).toEqual(first);
      await expect(create({ ...cmd, name: "Changed" })).rejects.toMatchObject({
        reason: "conflict",
      });
      const update = async (version: number) =>
        changeContact(
          db,
          await operation(db, actor.partner, weddingId, first.id),
          first.id,
          {
            kind: "update",
            input: { ...fields, name: "Updated", expectedVersion: version },
          },
        );
      expect(await update(1)).toMatchObject({ version: 2, name: "Updated" });
      await expect(update(1)).rejects.toMatchObject({ reason: "conflict" });
      expect(
        await changeContact(
          db,
          await operation(db, actor.partner, weddingId, first.id),
          first.id,
          { kind: "archive", input: { expectedVersion: 2 } },
        ),
      ).toMatchObject({ archived: true, version: 3 });
      await expect(
        readContact(db, actor.partner, weddingId, first.id),
      ).rejects.toMatchObject({ reason: "unavailable" });
      await expect(create()).rejects.toMatchObject({ reason: "conflict" });
      const records = await db.select().from(tables.auditEvents);
      expect(records).toHaveLength(3);
      expect(JSON.stringify(records)).not.toContain("Violin");
      expect(
        JSON.stringify(await db.select().from(tables.outboxEvents)),
      ).not.toContain("example.test");
    });
  });
  it("filters search, type, duplicate source and candidates by the same scope as direct reads", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const create = async (
        owner: string,
        wedding: string,
        overrides: Partial<ContactFields> = {},
      ) =>
        createContact(db, await operation(db, owner, wedding), {
          ...fields,
          ...overrides,
          requestId: randomUUID(),
        });
      const source = await create(actor.partner, weddingId);
      const sameName = await create(actor.partner, weddingId, {
        name: "VIOLIN PLAYER",
        methods: [],
      });
      const samePhone = await create(actor.partner, weddingId, {
        name: "Different",
        methods: [
          {
            kind: "phone",
            label: "home",
            value: "+325550100",
            preferred: false,
          },
        ],
      });
      const sameEmail = await create(actor.partner, weddingId, {
        name: "Other",
        methods: [
          {
            kind: "email",
            label: "other",
            value: "A@example.test",
            preferred: false,
          },
        ],
      });
      const other = await create(actor.outsider, foreignWeddingId);
      const list = (
        q: { search?: string; type?: string; duplicateOf?: string },
        a = actor.partner,
        w = weddingId,
      ) =>
        listContacts(db, {
          actorId: a,
          weddingId: w,
          query: { limit: 50, ...q },
        });
      expect(
        (await list({ duplicateOf: source.id })).items.map((item) => item.id),
      ).toEqual([sameName.id, samePhone.id, sameEmail.id]);
      expect(
        (await list({ search: "EXAMPLE.TEST" })).items.map((item) => item.id),
      ).toEqual([source.id, sameEmail.id]);
      expect(
        (await list({ search: "Synthetic", type: "quartet" })).items,
      ).toHaveLength(4);
      expect((await list({ search: "%" })).items).toHaveLength(0);
      for (const id of [other.id]) {
        await expect(
          readContact(db, actor.partner, weddingId, id),
        ).rejects.toMatchObject({ reason: "unavailable" });
        await expect(list({ duplicateOf: id })).rejects.toMatchObject({
          reason: "unavailable",
        });
        await expect(
          operation(db, actor.partner, weddingId, id),
        ).rejects.toThrow();
      }
      expect((await list({}, actor.helper)).items).toEqual([]);
      await expect(list({}, actor.outsider)).rejects.toMatchObject({
        reason: "unavailable",
      });
      await expect(operation(db, actor.helper, weddingId)).rejects.toThrow();
    });
  });
  it("applies the owner's appointments to private records, current permissions, duplicate sources and pages", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      async function member(role: "helper" | "partner", edit: boolean) {
        const id = createUuidV7();
        await db.insert(tables.user).values({
          id,
          name: "Member",
          email: id + "@example.test",
          emailVerified: true,
        });
        const [row] = await db
          .insert(tables.weddingMemberships)
          .values({
            weddingId,
            actorId: id,
            role,
            permissionOverrides: edit
              ? [
                  {
                    area: "contacts",
                    action: "edit",
                    effect: "allow",
                    scope: "explicitly_shared",
                  },
                ]
              : [],
          })
          .returning();
        return row!;
      }
      const owner = await member("helper", true),
        appointed = await member("helper", true),
        partner2 = await member("partner", false);
      const privateFields = {
        ...fields,
        visibility: "private" as const,
        types: ["vendor"],
      };
      const make = async () =>
        createContact(db, await operation(db, owner.actorId, weddingId), {
          ...privateFields,
          appointedMembershipIds: [appointed.id],
          requestId: randomUUID(),
        });
      const a = await make(),
        b = await make();
      const list = (actorId: string, duplicateOf?: string) =>
        listContacts(db, {
          actorId,
          weddingId,
          query: { search: "example.test", limit: 10, duplicateOf },
        });
      const update = async (
        actorId: string,
        expectedVersion: number,
        patch: Partial<import("@vowora/contracts").UpdateContact> = {},
      ) =>
        changeContact(db, await operation(db, actorId, weddingId, b.id), b.id, {
          kind: "update",
          input: { ...privateFields, expectedVersion, ...patch },
        });
      expect(
        await readContact(db, owner.actorId, weddingId, b.id),
      ).toMatchObject({
        isOwner: true,
        appointedMembershipIds: [appointed.id],
      });
      for (const id of [actor.partner, partner2.actorId, appointed.actorId]) {
        expect((await list(id)).items.map((item) => item.id)).toEqual([
          a.id,
          b.id,
        ]);
        expect((await list(id, a.id)).items.map((item) => item.id)).toEqual([
          b.id,
        ]);
        const detail = await readContact(db, id, weddingId, b.id);
        expect(detail).toMatchObject({ isOwner: false });
        expect(detail).not.toHaveProperty("appointedMembershipIds");
        await expect(
          update(id, 1, { visibility: "shared" }),
        ).rejects.toMatchObject({ reason: "unavailable" });
        await expect(
          update(id, 1, { appointedMembershipIds: [] }),
        ).rejects.toMatchObject({ reason: "unavailable" });
      }
      expect((await list(actor.helper)).items).toEqual([]);
      await expect(list(actor.helper, b.id)).rejects.toMatchObject({
        reason: "unavailable",
      });
      await expect(
        readContact(db, actor.helper, weddingId, b.id),
      ).rejects.toMatchObject({ reason: "unavailable" });
      await expect(
        operation(db, actor.helper, weddingId, b.id),
      ).rejects.toThrow();
      const [foreignMember] = await db
        .select()
        .from(tables.weddingMemberships)
        .where(eq(tables.weddingMemberships.weddingId, foreignWeddingId));
      await expect(
        update(owner.actorId, 1, {
          appointedMembershipIds: [foreignMember!.id],
        }),
      ).rejects.toMatchObject({ reason: "unavailable" });
      expect(
        await update(appointed.actorId, 1, { company: "Changed" }),
      ).toMatchObject({ version: 2 });
      const page = await listContacts(db, {
        actorId: appointed.actorId,
        weddingId,
        query: { limit: 1 },
      });
      expect(page.next).toBe(a.id);
      const previouslyAllowed = await operation(
        db,
        appointed.actorId,
        weddingId,
        b.id,
      );
      await update(owner.actorId, 2, { appointedMembershipIds: [] });
      expect(
        (
          await listContacts(db, {
            actorId: appointed.actorId,
            weddingId,
            query: { limit: 1 },
            page: { afterId: page.next!, scope: page.scope },
          })
        ).items,
      ).toEqual([]);
      expect((await list(appointed.actorId, a.id)).items).toEqual([]);
      await expect(list(appointed.actorId, b.id)).rejects.toMatchObject({
        reason: "unavailable",
      });
      await expect(
        changeContact(db, previouslyAllowed, b.id, {
          kind: "archive",
          input: { expectedVersion: 3 },
        }),
      ).rejects.toThrow();
      expect(
        await update(owner.actorId, 3, { visibility: "shared" }),
      ).toMatchObject({ visibility: "shared", version: 4 });
      await expect(
        update(actor.partner, 4, { visibility: "private" }),
      ).rejects.toMatchObject({ reason: "unavailable" });
      expect(await update(owner.actorId, 4)).toMatchObject({
        visibility: "private",
        version: 5,
      });
      await db
        .update(tables.weddingMemberships)
        .set({
          permissionOverrides: [
            { area: "contacts", action: "view", effect: "deny" },
          ],
        })
        .where(eq(tables.weddingMemberships.id, appointed.id));
      await expect(
        readContact(db, appointed.actorId, weddingId, a.id),
      ).rejects.toMatchObject({ reason: "unavailable" });
      await expect(
        update(owner.actorId, 5, { appointedMembershipIds: [appointed.id] }),
      ).rejects.toMatchObject({ reason: "unavailable" });
      expect(await db.select().from(tables.auditEvents)).toHaveLength(0);
      const notices = await db.select().from(tables.outboxEvents);
      expect(notices).toHaveLength(3);
      expect(
        notices.every(
          (event) => event.eventType === "contact.appointments_changed",
        ),
      ).toBe(true);
      expect(JSON.stringify(notices)).not.toContain("example.test");
    });
  });
  it("requires the current wedding assignment of an organization member, including when a previously issued capability is used", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      async function assign(owner: string, targetWedding: string) {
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
            permissionCeiling: [
              { area: "contacts", actions: ["view", "edit"] },
            ],
          })
          .returning();
        const [access] = await db
          .insert(tables.weddingOrganizationAccesses)
          .values({
            weddingId: targetWedding,
            organizationId: org!.id,
            invitationId: inv!.id,
            grantedByActorId: owner,
            permissionCeiling: [
              { area: "contacts", actions: ["view", "edit"] },
            ],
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
            area: "contacts",
            action,
            scope: "workspace",
            effect: "allow",
          })),
        });
        return { planner, accessId: access!.id };
      }
      const a = await assign(actor.partner, weddingId),
        b = await assign(actor.outsider, foreignWeddingId);
      const source = await createContact(
        db,
        await operation(db, a.planner, weddingId),
        { ...fields, types: ["vendor"], requestId: randomUUID() },
      );
      const hidden = await createContact(
        db,
        await operation(db, actor.partner, weddingId),
        {
          ...fields,
          types: ["guest"],
          visibility: "private",
          requestId: randomUUID(),
        },
      );
      await expect(
        readContact(db, a.planner, weddingId, hidden.id),
      ).rejects.toMatchObject({ reason: "unavailable" });
      await expect(
        operation(db, a.planner, weddingId, hidden.id),
      ).rejects.toThrow();
      const collection = (actorId: string, duplicateOf?: string) =>
        listContacts(db, {
          actorId,
          weddingId,
          query: { search: "Synthetic", limit: 10, duplicateOf },
        });
      expect((await collection(a.planner)).items).toHaveLength(1);
      await expect(
        readContact(db, b.planner, weddingId, source.id),
      ).rejects.toMatchObject({ reason: "unavailable" });
      await expect(collection(b.planner)).rejects.toMatchObject({
        reason: "unavailable",
      });
      await expect(collection(b.planner, source.id)).rejects.toMatchObject({
        reason: "unavailable",
      });
      await expect(
        operation(db, b.planner, weddingId, source.id),
      ).rejects.toThrow();
      await expect(
        createContact(db, await operation(db, a.planner, weddingId), {
          ...fields,
          requestId: randomUUID(),
        }),
      ).rejects.toMatchObject({ reason: "unavailable" });
      await createContact(db, await operation(db, actor.partner, weddingId), {
        ...fields,
        requestId: randomUUID(),
      });
      await expect(
        createContact(db, await operation(db, a.planner, weddingId), {
          ...fields,
          requestId: randomUUID(),
        }),
      ).resolves.toMatchObject({ types: ["vendor", "Quartet"] });
      // A stale staff assignment pointing at a different organization's access must fail closed.
      const [foreignAssignment] = await db
        .select()
        .from(tables.weddingOrganizationStaffAssignments)
        .where(
          eq(tables.weddingOrganizationStaffAssignments.accessId, b.accessId),
        );
      const [incorrectMember] = await db
        .insert(tables.weddingMemberships)
        .values({ weddingId, actorId: b.planner, role: "planner" })
        .returning();
      await db.insert(tables.weddingOrganizationStaffAssignments).values({
        accessId: a.accessId,
        organizationMembershipId: foreignAssignment!.organizationMembershipId,
        weddingMembershipId: incorrectMember!.id,
        assignedByActorId: a.planner,
        permissionOverrides: foreignAssignment!.permissionOverrides,
      });
      await expect(collection(b.planner)).rejects.toMatchObject({
        reason: "unavailable",
      });
      await expect(
        operation(db, b.planner, weddingId, source.id),
      ).rejects.toThrow();
      const stale = await operation(db, a.planner, weddingId, source.id);
      await db
        .update(tables.weddingOrganizationAccesses)
        .set({
          status: "revoked",
          revokedAt: new Date(),
          revokedByActorId: actor.partner,
        })
        .where(eq(tables.weddingOrganizationAccesses.id, a.accessId));
      await expect(
        changeContact(db, stale, source.id, {
          kind: "archive",
          input: { expectedVersion: 1 },
        }),
      ).rejects.toThrow();
      await expect(collection(a.planner)).rejects.toMatchObject({
        reason: "unavailable",
      });
      expect(
        await readContact(db, actor.partner, weddingId, source.id),
      ).toMatchObject({ version: 1, archived: false });
    });
  });
});
