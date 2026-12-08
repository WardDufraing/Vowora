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
      email: `${name}@planning.example.test`,
      emailVerified: true,
    })),
  );
  const weddingId = createUuidV7();
  const foreignWeddingId = createUuidV7();
  await database.insert(tables.weddings).values([
    {
      id: weddingId,
      name: "Planning wedding",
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
  const memberships = await database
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
    helperMembershipId: memberships.find((row) => row.actorId === actor.helper)!
      .id,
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
      const privateId = (await create(actor.partner, weddingId)).id;
      await db
        .update(tables.weddingContacts)
        .set({ visibility: "private" })
        .where(eq(tables.weddingContacts.id, privateId));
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
      for (const id of [privateId, other.id]) {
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
      await expect(list({}, actor.helper)).rejects.toMatchObject({
        reason: "unavailable",
      });
      await expect(list({}, actor.outsider)).rejects.toMatchObject({
        reason: "unavailable",
      });
      await expect(operation(db, actor.helper, weddingId)).rejects.toThrow();
    });
  });
});
