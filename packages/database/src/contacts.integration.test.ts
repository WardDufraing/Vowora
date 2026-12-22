import { randomUUID } from "node:crypto";
import pg from "pg";
import { eq } from "drizzle-orm";
import { describe, it, expect } from "vitest";
import { authorizeWeddingServerOperation } from "@vowora/domain";
import { type ContactFields } from "@vowora/contracts";
import { parseTestMigrationConfig } from "./config.js";
import { createTestDatabase, withIsolatedTestSchema } from "./migrations.js";
import * as tables from "./schema.js";
import { createUuidV7 } from "./uuid.js";
import {
  canActorCreateContact,
  createContact,
  changeContact,
  readContact,
  listContacts,
  listScheduleEmergencyContacts,
  ContactAuthorizationState,
} from "./contacts.js";
import { DatabaseWeddingAuthorizationState } from "./weddings.js";
import type { WeddingPermissionAction } from "@vowora/domain";

import {
  VendorContactAuthorizationState,
  changeVendorContact,
  readScheduleVendorDayContact,
  readVendorContacts,
} from "./vendor-contacts.js";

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
  it("only returns eligible same-wedding appointees on an editable owner read and preserves off-page appointments", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const roster = Array.from({ length: 28 }, (_, index) => ({
        id: createUuidV7(),
        actorId: createUuidV7(),
        name: `Member ${String(index).padStart(2, "0")}`,
      }));
      await db.insert(tables.user).values(
        roster.map(({ actorId: id, name }) => ({
          id,
          name,
          email: id + "@directory.example.test",
          emailVerified: true,
        })),
      );
      await db.insert(tables.weddingMemberships).values(
        roster.map(({ id, actorId }, index) => ({
          id,
          actorId,
          weddingId,
          role: index === 2 ? "planner" : "helper",
          status: index === 0 ? "revoked" : "active",
          accessExpiresAt: index === 1 ? new Date(0) : null,
        })),
      );
      const appointed = roster.at(-1)!,
        secondAppointed = roster.at(-2)!;
      const assigned = [appointed.id, secondAppointed.id].sort();
      const created = await createContact(
        db,
        await operation(db, actor.partner, weddingId),
        {
          ...fields,
          visibility: "private",
          requestId: randomUUID(),
          appointedMembershipIds: assigned,
        },
      );
      const ownerRead = (offset?: number) =>
        readContact(db, actor.partner, weddingId, created.id, offset);
      expect(await ownerRead()).not.toHaveProperty("appointmentOptions");
      const first = await ownerRead(0);
      expect(first).toMatchObject({
        editable: true,
        appointedMembershipIds: assigned,
        nextAppointmentOffset: 25,
      });
      if (!("appointmentOptions" in first))
        throw new Error("Missing editor options");
      for (const row of [roster[0], roster[1], roster[2]])
        expect(first.appointmentOptions).not.toContainEqual({
          id: row.id,
          name: row.name,
        });
      expect(first.appointmentOptions).toEqual(
        expect.arrayContaining(
          [appointed, secondAppointed].map(({ id, name }) => ({ id, name })),
        ),
      );
      const second = await ownerRead(25);
      expect(second).toMatchObject({
        appointmentOptions: expect.arrayContaining([
          { id: appointed.id, name: appointed.name },
        ]),
        nextAppointmentOffset: null,
      });
      const helper = await readContact(
        db,
        appointed.actorId,
        weddingId,
        created.id,
        0,
      );
      expect(helper).toMatchObject({ isOwner: false, editable: false });
      expect(helper).not.toHaveProperty("appointmentOptions");
      expect(helper).not.toHaveProperty("appointedMembershipIds");
      const edited = await changeContact(
        db,
        await operation(db, actor.partner, weddingId, created.id),
        created.id,
        {
          kind: "update",
          input: {
            ...fields,
            visibility: "private",
            expectedVersion: 1,
            notes: "Independent source edit",
          },
        },
      );
      expect(edited).toMatchObject({
        appointedMembershipIds: assigned,
        version: 2,
      });
    });
  });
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
  it("rejects a future-version editor while the owner's visibility change is uncommitted", async () => {
    await withIsolatedTestSchema(
      config,
      randomUUID(),
      async ({ client, schemaName }) => {
        const db = createTestDatabase(client);
        const { actor, weddingId } = await seed(db);
        const partner2 = createUuidV7();
        await db.insert(tables.user).values({
          id: partner2,
          name: "Second partner",
          email: "second@example.test",
          emailVerified: true,
        });
        await db
          .insert(tables.weddingMemberships)
          .values({ weddingId, actorId: partner2, role: "partner" });
        const record = await createContact(
          db,
          await operation(db, actor.partner, weddingId),
          { ...fields, requestId: randomUUID() },
        );
        const editor = await operation(db, partner2, weddingId, record.id);
        const writer = new pg.Client({
          connectionString: config.connectionString,
          options: `-c search_path=${schemaName},public`,
        });
        await writer.connect();
        try {
          await writer.query("BEGIN");
          await writer.query(
            "UPDATE wedding_contacts SET visibility='private',version=2 WHERE id=$1",
            [record.id],
          );
          await client.query("SET lock_timeout='1s'");
          await expect(
            changeContact(db, editor, record.id, {
              kind: "update",
              input: { ...fields, expectedVersion: 2 },
            }),
          ).rejects.toMatchObject({ reason: "conflict" });
          await writer.query("COMMIT");
          expect(
            await readContact(db, partner2, weddingId, record.id),
          ).toMatchObject({ visibility: "private", version: 2 });
        } finally {
          await writer.end();
        }
      },
    );
  });
  it("serializes writes and new appointments with concurrent membership revocation", async () => {
    await withIsolatedTestSchema(
      config,
      randomUUID(),
      async ({ client, schemaName }) => {
        const db = createTestDatabase(client);
        const { actor, weddingId } = await seed(db);
        const {
          rows: [backend],
        } = await client.query("SELECT pg_backend_pid() AS pid");
        const admin = new pg.Client({
          connectionString: config.connectionString,
          options: `-c search_path=${schemaName},public`,
        });
        await admin.connect();
        try {
          for (const revokeWriter of [true, false]) {
            const helper = createUuidV7();
            await db.insert(tables.user).values({
              id: helper,
              name: "Helper",
              email: helper + "@example.test",
              emailVerified: true,
            });
            const [member] = await db
              .insert(tables.weddingMemberships)
              .values({
                weddingId,
                actorId: helper,
                role: "helper",
                permissionOverrides: [
                  {
                    area: "contacts",
                    action: "edit",
                    effect: "allow",
                    scope: "explicitly_shared",
                  },
                ],
              })
              .returning();
            const privateFields = {
              ...fields,
              types: ["guest"],
              visibility: "private" as const,
            };
            const contact = await createContact(
              db,
              await operation(db, actor.partner, weddingId),
              {
                ...privateFields,
                requestId: randomUUID(),
                appointedMembershipIds: revokeWriter ? [member!.id] : [],
              },
            );
            const allowed = await operation(
              db,
              revokeWriter ? helper : actor.partner,
              weddingId,
              contact.id,
            );
            await admin.query("BEGIN");
            await admin.query(
              "UPDATE wedding_memberships SET status='revoked' WHERE id=$1",
              [member!.id],
            );
            let done = false;
            const result = changeContact(db, allowed, contact.id, {
              kind: "update",
              input: {
                ...privateFields,
                expectedVersion: 1,
                ...(revokeWriter
                  ? {}
                  : {
                      appointedMembershipIds: [member!.id],
                      notes: "Unsaved note",
                    }),
              },
            })
              .then(
                () => undefined,
                (error: unknown) => error,
              )
              .finally(() => {
                done = true;
              });
            let blocked = false;
            const deadline = Date.now() + 5000;
            while (!done && !blocked && Date.now() < deadline) {
              const state = await admin.query(
                "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
                [backend.pid],
              );
              blocked = state.rows[0].blocked;
              if (!blocked)
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await admin.query("COMMIT");
            const denial = await result;
            expect(denial).toBeInstanceOf(Error);
            if (!revokeWriter)
              expect(denial).toMatchObject({ reason: "invalid_appointment" });
            else
              expect(denial).not.toMatchObject({
                reason: "invalid_appointment",
              });
            expect(blocked).toBe(true);
            expect(
              await readContact(db, actor.partner, weddingId, contact.id),
            ).toMatchObject({
              version: 1,
              appointedMembershipIds: revokeWriter ? [member!.id] : [],
            });
          }
        } finally {
          await admin.end();
        }
      },
    );
  });
  it("does not notify initial appointees who already see a new contact through their role or workspace grant", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const partnerId = createUuidV7();
      await db.insert(tables.user).values({
        id: partnerId,
        name: "Second partner",
        email: "second@example.test",
        emailVerified: true,
      });
      const [partner] = await db
        .insert(tables.weddingMemberships)
        .values({ weddingId, actorId: partnerId, role: "partner" })
        .returning();
      const [viewer] = await db
        .update(tables.weddingMemberships)
        .set({
          permissionOverrides: [
            {
              area: "contacts",
              action: "view",
              scope: "workspace",
              effect: "allow",
            },
          ],
        })
        .where(eq(tables.weddingMemberships.actorId, actor.helper))
        .returning();
      for (const [member, visibility] of [
        [partner!, "private"],
        [viewer!, "shared"],
      ] as const) {
        const command = {
          ...fields,
          visibility,
          requestId: randomUUID(),
          appointedMembershipIds: [member.id.toUpperCase()],
        };
        const contact = await createContact(
          db,
          await operation(db, actor.partner, weddingId),
          command,
        );
        expect(
          await createContact(
            db,
            await operation(db, actor.partner, weddingId),
            { ...command, appointedMembershipIds: [member.id] },
          ),
        ).toEqual(contact);
        expect(
          await readContact(db, member.actorId, weddingId, contact.id),
        ).toMatchObject({ id: contact.id, visibility });
        expect(contact).toMatchObject({ appointedMembershipIds: [member.id] });
      }
      expect(
        await db
          .select()
          .from(tables.outboxEvents)
          .where(
            eq(tables.outboxEvents.eventType, "contact.appointments_changed"),
          ),
      ).toEqual([]);
    });
  });
  it("emits private delivery facts only when appointments affect access, including preserved rosters across visibility changes", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const [helper] = await db
        .select()
        .from(tables.weddingMemberships)
        .where(eq(tables.weddingMemberships.actorId, actor.helper));
      const record = await createContact(
        db,
        await operation(db, actor.partner, weddingId),
        {
          ...fields,
          requestId: randomUUID(),
          appointedMembershipIds: [helper!.id],
        },
      );
      const notices = () =>
        db
          .select()
          .from(tables.outboxEvents)
          .where(
            eq(tables.outboxEvents.eventType, "contact.appointments_changed"),
          )
          .orderBy(tables.outboxEvents.eventId);
      expect(await notices()).toEqual([]);
      for (const [version, visibility] of [
        [1, "private"],
        [2, "shared"],
      ] as const) {
        await changeContact(
          db,
          await operation(db, actor.partner, weddingId, record.id),
          record.id,
          {
            kind: "update",
            input: { ...fields, expectedVersion: version, visibility },
          },
        );
      }
      expect((await notices()).map((event) => event.payload)).toEqual([
        {
          subjectId: record.id,
          addedMembershipIds: [helper!.id],
          removedMembershipIds: [],
        },
        {
          subjectId: record.id,
          addedMembershipIds: [],
          removedMembershipIds: [helper!.id],
        },
      ]);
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
      ).rejects.toMatchObject({ reason: "invalid_appointment" });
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
      ).rejects.toMatchObject({ reason: "invalid_appointment" });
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
      expect(await canActorCreateContact(db, a.planner, weddingId)).toBe(true);
      await expect(
        canActorCreateContact(db, b.planner, weddingId),
      ).rejects.toMatchObject({ reason: "unavailable" });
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
      ).rejects.toMatchObject({ reason: "invalid_type" });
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
      const originalLabel = "Temporary shared label";
      const labelRecord = await createContact(
        db,
        await operation(db, actor.partner, weddingId),
        { ...fields, types: [originalLabel], requestId: randomUUID() },
      );
      const originalInput = {
        ...fields,
        types: [originalLabel],
        requestId: randomUUID(),
      };
      const copy = await createContact(
        db,
        await operation(db, a.planner, weddingId),
        originalInput,
      );
      await changeContact(
        db,
        await operation(db, actor.partner, weddingId, labelRecord.id),
        labelRecord.id,
        { kind: "archive", input: { expectedVersion: 1 } },
      );
      await changeContact(
        db,
        await operation(db, a.planner, weddingId, copy.id),
        copy.id,
        {
          kind: "update",
          input: { ...fields, types: ["vendor"], expectedVersion: 1 },
        },
      );
      expect(
        await createContact(
          db,
          await operation(db, a.planner, weddingId),
          originalInput,
        ),
      ).toMatchObject({ id: copy.id, version: 2, types: ["vendor"] });
      await expect(
        createContact(db, await operation(db, a.planner, weddingId), {
          ...originalInput,
          requestId: randomUUID(),
        }),
      ).rejects.toMatchObject({ reason: "invalid_type" });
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
      await expect(
        canActorCreateContact(db, a.planner, weddingId),
      ).rejects.toMatchObject({ reason: "unavailable" });
      await expect(collection(a.planner)).rejects.toMatchObject({
        reason: "unavailable",
      });
      expect(
        await readContact(db, actor.partner, weddingId, source.id),
      ).toMatchObject({ version: 1, archived: false });
    });
  });
});

// Use a fixture only for the future 15-a schedule record adapter. Both issuance and consumption
// still use the real wedding membership loader and the central permission engine.
function relatedOperation(
  db: TestDatabase,
  actorId: string,
  weddingId: string,
  id: string,
  area: "schedule" | "vendors",
  action: WeddingPermissionAction,
) {
  class RelatedState extends DatabaseWeddingAuthorizationState<
    import("drizzle-orm/node-postgres").NodePgQueryResultHKT
  > {
    override async loadWeddingRecord(input: {
      recordId: string;
      authorizationSession?: unknown;
    }) {
      if (input.recordId !== id) return undefined;
      return {
        area,
        visibility: "wedding_shared" as const,
        relationship: "workspace" as const,
        weddingId,
      };
    }
  }
  return authorizeWeddingServerOperation(
    { actorId },
    {
      resource: "existing",
      weddingId,
      recordId: id,
      action,
      correlationId: randomUUID(),
    },
    area === "vendors"
      ? new VendorContactAuthorizationState(db, weddingId, action)
      : new RelatedState(db),
  );
}

describe("operational contact relationships", () => {
  it("requires explicit selection, preserves older updates and filters metadata for the recipient and material", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const create = async (
        selected?: boolean,
        visibility: "shared" | "private" = "shared",
        w = weddingId,
        a = actor.partner,
      ) =>
        createContact(db, await operation(db, a, w), {
          ...fields,
          types: ["emergency_contact"],
          visibility,
          requestId: randomUUID(),
          ...(selected !== undefined ? { emergencySelected: selected } : {}),
        });
      const unselected = await create();
      const selected = await create(true);
      const hidden = await create(true, "private");
      await create(true, "shared", foreignWeddingId, actor.outsider);
      const scheduleId = createUuidV7();
      const metadata = async (
        a: string,
        material: "offline" | "pdf",
        action: WeddingPermissionAction = material === "offline"
          ? "view"
          : "download_export",
      ) =>
        listScheduleEmergencyContacts(
          db,
          await relatedOperation(
            db,
            a,
            weddingId,
            scheduleId,
            "schedule",
            action,
          ),
          scheduleId,
          material,
        );
      expect(unselected.emergencySelected).toBe(false);
      expect(await metadata(actor.partner, "pdf")).toEqual([
        { id: selected.id, version: 1 },
        { id: hidden.id, version: 1 },
      ]);
      const edit = async (
        id: string,
        version: number,
        patch: { emergencySelected?: boolean } = {},
      ) =>
        changeContact(
          db,
          await operation(db, actor.partner, weddingId, id),
          id,
          {
            kind: "update",
            input: { ...fields, expectedVersion: version, ...patch },
          },
        );
      expect(await edit(selected.id, 1)).toMatchObject({
        emergencySelected: true,
        version: 2,
      });
      await db
        .update(tables.weddingMemberships)
        .set({ role: "coordinator" })
        .where(eq(tables.weddingMemberships.actorId, actor.helper));
      expect(await metadata(actor.helper, "offline")).toEqual([
        { id: selected.id, version: 2 },
      ]);
      await expect(metadata(actor.helper, "pdf", "view")).rejects.toThrow();
      await db
        .update(tables.weddingMemberships)
        .set({
          permissionOverrides: [
            {
              area: "schedule",
              action: "download_export",
              effect: "allow",
              scope: "workspace",
            },
          ],
        })
        .where(eq(tables.weddingMemberships.actorId, actor.helper));
      expect(await metadata(actor.helper, "pdf")).toEqual([]);
      expect(
        await edit(selected.id, 2, { emergencySelected: false }),
      ).toMatchObject({ emergencySelected: false });
      expect(await metadata(actor.helper, "offline")).toEqual([]);
      await expect(
        edit(selected.id, 2, { emergencySelected: true }),
      ).rejects.toMatchObject({ reason: "conflict" });
      await changeContact(
        db,
        await operation(db, actor.partner, weddingId, hidden.id),
        hidden.id,
        { kind: "archive", input: { expectedVersion: 1 } },
      );
      expect(await metadata(actor.partner, "pdf")).toEqual([]);
      const beforeRevoke = await relatedOperation(
        db,
        actor.helper,
        weddingId,
        scheduleId,
        "schedule",
        "view",
      );
      await db
        .update(tables.weddingMemberships)
        .set({ status: "revoked" })
        .where(eq(tables.weddingMemberships.actorId, actor.helper));
      await expect(
        listScheduleEmergencyContacts(db, beforeRevoke, scheduleId, "offline"),
      ).rejects.toThrow();
    });
  });
  it("mutates only the link with specific vendor Edit plus contact View, and rechecks revocation and scope", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const vendorId = createUuidV7(),
        other = createUuidV7();
      await db.insert(tables.weddingVendors).values([
        { id: vendorId, weddingId },
        { id: other, weddingId },
      ]);
      const grant = {
        weddingId,
        vendorId,
        actorId: actor.helper,
        relationship: "assigned" as const,
      };
      await db.insert(tables.vendorRecordRelationships).values(grant);
      const vendorPermissions = [
        { area: "vendors", action: "view", effect: "allow", scope: "assigned" },
        { area: "vendors", action: "edit", effect: "allow", scope: "assigned" },
      ];
      const grantHelper = async (contactView: boolean) =>
        db
          .update(tables.weddingMemberships)
          .set({
            permissionOverrides: [
              ...vendorPermissions,
              ...(contactView
                ? [
                    {
                      area: "contacts",
                      action: "view",
                      effect: "allow",
                      scope: "workspace",
                    },
                  ]
                : []),
            ],
          })
          .where(eq(tables.weddingMemberships.actorId, actor.helper));
      await grantHelper(true);
      const contact = async (
        a: string,
        w: string,
        visibility: "shared" | "private",
      ) =>
        createContact(db, await operation(db, a, w), {
          ...fields,
          visibility,
          requestId: randomUUID(),
        });
      const source = await contact(actor.partner, weddingId, "shared"),
        hidden = await contact(actor.partner, weddingId, "private"),
        foreign = await contact(actor.outsider, foreignWeddingId, "shared");
      const cap = (id = vendorId) =>
        relatedOperation(db, actor.helper, weddingId, id, "vendors", "edit");
      const mutate = async (
        id: string,
        change: import("@vowora/contracts").VendorContactChange,
      ) => changeVendorContact(db, await cap(), vendorId, id, change);
      const link = {
        kind: "link",
        role: "Office",
        expectedVersion: 1,
      } as const;
      await expect(cap(other)).rejects.toThrow();
      for (const id of [hidden.id, foreign.id, createUuidV7()])
        await expect(mutate(id, link)).rejects.toMatchObject({
          reason: "unavailable",
        });
      await grantHelper(false);
      await expect(mutate(source.id, link)).rejects.toMatchObject({
        reason: "unavailable",
      });
      await grantHelper(true);
      await expect(
        operation(db, actor.helper, weddingId, source.id),
      ).rejects.toThrow();
      expect(await mutate(source.id, link)).toEqual({ version: 2 });
      await expect(mutate(source.id, link)).rejects.toMatchObject({
        reason: "conflict",
      });
      expect(
        await mutate(source.id, {
          kind: "role",
          role: "Day manager",
          expectedVersion: 2,
        }),
      ).toEqual({ version: 3 });
      expect(
        await mutate(source.id, {
          kind: "designation",
          designation: "primary",
          selected: true,
          expectedVersion: 3,
        }),
      ).toEqual({ version: 4 });
      expect(
        await mutate(source.id, {
          kind: "designation",
          designation: "wedding_day",
          selected: true,
          expectedVersion: 4,
        }),
      ).toEqual({ version: 5 });
      const scheduleId = createUuidV7();
      const material = async (who: string) =>
        readScheduleVendorDayContact(
          db,
          {
            id: scheduleId,
            operation: await relatedOperation(
              db,
              actor.partner,
              weddingId,
              scheduleId,
              "schedule",
              "download_export",
            ),
          },
          {
            id: vendorId,
            operation: await relatedOperation(
              db,
              who,
              weddingId,
              vendorId,
              "vendors",
              "download_export",
            ),
          },
          "pdf",
        );
      expect(await material(actor.partner)).toEqual({
        id: source.id,
        version: 1,
      });
      await expect(material(actor.helper)).rejects.toThrow();
      expect(
        await mutate(source.id, { kind: "unlink", expectedVersion: 5 }),
      ).toEqual({ version: 6 });
      expect(await material(actor.partner)).toBeNull();
      expect(
        await readContact(db, actor.partner, weddingId, source.id),
      ).toEqual(source);
      await expect(
        operation(db, actor.helper, weddingId, source.id),
      ).rejects.toThrow();
      const issued = await cap();
      await db
        .delete(tables.vendorRecordRelationships)
        .where(eq(tables.vendorRecordRelationships.vendorId, vendorId));
      await expect(
        changeVendorContact(db, issued, vendorId, source.id, {
          ...link,
          expectedVersion: 6,
        }),
      ).rejects.toThrow();
      await expect(cap()).rejects.toThrow();
    });
  });
  it("checks View on a displaced designation and clears a visible unlinked designation without relinking", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const vendorId = createUuidV7();
      await db
        .insert(tables.weddingVendors)
        .values({ id: vendorId, weddingId });
      await db.insert(tables.vendorRecordRelationships).values({
        weddingId,
        vendorId,
        actorId: actor.helper,
        relationship: "assigned",
      });
      await db
        .update(tables.weddingMemberships)
        .set({
          permissionOverrides: [
            {
              area: "vendors",
              action: "view",
              effect: "allow",
              scope: "assigned",
            },
            {
              area: "vendors",
              action: "edit",
              effect: "allow",
              scope: "assigned",
            },
            {
              area: "contacts",
              action: "view",
              effect: "allow",
              scope: "workspace",
            },
          ],
        })
        .where(eq(tables.weddingMemberships.actorId, actor.helper));
      const create = async (visibility: "shared" | "private") =>
        createContact(db, await operation(db, actor.partner, weddingId), {
          ...fields,
          visibility,
          requestId: randomUUID(),
        });
      const previous = await create("private"),
        replacement = await create("shared");
      await db.insert(tables.vendorContactLinks).values([
        {
          weddingId,
          vendorId,
          contactId: previous.id,
          isPrimary: true,
          isWeddingDay: true,
        },
        { weddingId, vendorId, contactId: replacement.id },
      ]);
      const change = async (
        actorId: string,
        contactId: string,
        input: import("@vowora/contracts").VendorContactChange,
      ) =>
        changeVendorContact(
          db,
          await relatedOperation(
            db,
            actorId,
            weddingId,
            vendorId,
            "vendors",
            "edit",
          ),
          vendorId,
          contactId,
          input,
        );
      const read = async (actorId: string) =>
        readVendorContacts(
          db,
          await relatedOperation(
            db,
            actorId,
            weddingId,
            vendorId,
            "vendors",
            "view",
          ),
          vendorId,
        );
      for (const designation of ["primary", "wedding_day"] as const) {
        await expect(
          change(actor.helper, replacement.id, {
            kind: "designation",
            designation,
            selected: true,
            expectedVersion: 1,
          }),
        ).rejects.toMatchObject({ reason: "unavailable" });
      }
      expect(await read(actor.partner)).toMatchObject({
        version: 1,
        contacts: [
          { id: previous.id, isPrimary: true, isWeddingDay: true },
          { id: replacement.id, isPrimary: false, isWeddingDay: false },
        ],
      });
      await change(actor.partner, previous.id, {
        kind: "unlink",
        expectedVersion: 1,
      });
      const restricted = await read(actor.helper);
      expect(restricted).toMatchObject({
        needsReview: { primary: true, weddingDay: true },
        reviewContactIds: {},
      });
      expect(JSON.stringify(restricted)).not.toContain(previous.id);
      expect(await read(actor.partner)).toMatchObject({
        needsReview: { primary: true, weddingDay: true },
        reviewContactIds: { primary: previous.id, weddingDay: previous.id },
      });
      await change(actor.partner, previous.id, {
        kind: "designation",
        designation: "wedding_day",
        selected: false,
        expectedVersion: 2,
      });
      await change(actor.partner, replacement.id, {
        kind: "designation",
        designation: "primary",
        selected: true,
        expectedVersion: 3,
      });
      expect(await read(actor.partner)).toMatchObject({
        version: 4,
        needsReview: { primary: false, weddingDay: false },
        reviewContactIds: {},
        contacts: [
          { id: replacement.id, isPrimary: true, isWeddingDay: false },
        ],
      });
    });
  });
  it("serializes competing designations and waits for an uncommitted record-grant revocation", async () => {
    await withIsolatedTestSchema(
      config,
      randomUUID(),
      async ({ client, schemaName }) => {
        const db = createTestDatabase(client);
        const { actor, weddingId } = await seed(db);
        const vendorId = createUuidV7();
        await db
          .insert(tables.weddingVendors)
          .values({ id: vendorId, weddingId });
        await db.insert(tables.vendorRecordRelationships).values({
          weddingId,
          vendorId,
          actorId: actor.helper,
          relationship: "assigned",
        });
        await db
          .update(tables.weddingMemberships)
          .set({
            permissionOverrides: [
              {
                area: "vendors",
                action: "view",
                effect: "allow",
                scope: "assigned",
              },
              {
                area: "vendors",
                action: "edit",
                effect: "allow",
                scope: "assigned",
              },
              {
                area: "contacts",
                action: "view",
                effect: "allow",
                scope: "workspace",
              },
            ],
          })
          .where(eq(tables.weddingMemberships.actorId, actor.helper));
        const create = async () =>
          createContact(db, await operation(db, actor.partner, weddingId), {
            ...fields,
            requestId: randomUUID(),
          });
        const first = await create(),
          second = await create();
        await db.insert(tables.vendorContactLinks).values(
          [first, second].map((c) => ({
            weddingId,
            vendorId,
            contactId: c.id,
          })),
        );
        const admin = new pg.Client({
          connectionString: config.connectionString,
          options: `-c search_path=${schemaName},public`,
        });
        await admin.connect();
        const {
          rows: [backend],
        } = await client.query("SELECT pg_backend_pid() AS pid");
        const waitForVendorLock = async () => {
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const {
              rows: [row],
            } = await admin.query(
              "SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked",
              [backend.pid],
            );
            if (row.blocked) return;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          throw new Error(
            "Vendor contact writer never waited for the other transaction",
          );
        };
        try {
          const adminDb = createTestDatabase(admin);
          const firstOp = await relatedOperation(
            adminDb,
            actor.helper,
            weddingId,
            vendorId,
            "vendors",
            "edit",
          );
          const competingOp = await relatedOperation(
            db,
            actor.helper,
            weddingId,
            vendorId,
            "vendors",
            "edit",
          );
          const designation = {
            kind: "designation" as const,
            designation: "primary" as const,
            selected: true,
            expectedVersion: 1,
          };
          let competing: Promise<unknown> | undefined;
          await adminDb.transaction(async (tx) => {
            await changeVendorContact(
              tx,
              firstOp,
              vendorId,
              first.id,
              designation,
            );
            competing = changeVendorContact(
              db,
              competingOp,
              vendorId,
              second.id,
              designation,
            ).then(
              () => null,
              (err) => err,
            );
            await waitForVendorLock();
          });
          expect(await competing).toMatchObject({ reason: "conflict" });
          const authorized = await relatedOperation(
            db,
            actor.helper,
            weddingId,
            vendorId,
            "vendors",
            "edit",
          );
          let revoked: Promise<unknown> | undefined;
          await adminDb.transaction(async (tx) => {
            await tx
              .delete(tables.vendorRecordRelationships)
              .where(eq(tables.vendorRecordRelationships.vendorId, vendorId));
            revoked = changeVendorContact(db, authorized, vendorId, second.id, {
              ...designation,
              expectedVersion: 2,
            }).then(
              () => null,
              (err) => err,
            );
            await waitForVendorLock();
          });
          expect(await revoked).toMatchObject({ reason: "unavailable" });
          const result = await readVendorContacts(
            db,
            await relatedOperation(
              db,
              actor.partner,
              weddingId,
              vendorId,
              "vendors",
              "view",
            ),
            vendorId,
          );
          expect(result).toMatchObject({
            version: 2,
            contacts: [
              { id: first.id, isPrimary: true },
              { id: second.id, isPrimary: false },
            ],
          });
        } finally {
          await admin.end();
        }
      },
    );
  });
  it("resolves canonical vendor contacts, protects restricted designations and enforces both same-wedding foreign keys", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const vendorId = createUuidV7();
      const foreignVendorId = createUuidV7();
      await db.insert(tables.weddingVendors).values([
        { id: vendorId, weddingId },
        { id: foreignVendorId, weddingId: foreignWeddingId },
      ]);
      const create = async (
        a: string,
        w: string,
        visibility: "private" | "shared",
      ) =>
        createContact(db, await operation(db, a, w), {
          ...fields,
          visibility,
          requestId: randomUUID(),
        });
      const day = await create(actor.partner, weddingId, "private"),
        additional = await create(actor.partner, weddingId, "shared"),
        foreign = await create(actor.outsider, foreignWeddingId, "shared");
      const link = {
        vendorId,
        weddingId,
        contactId: day.id,
        role: "Event manager",
        isPrimary: true,
        isWeddingDay: true,
      };
      await db.insert(tables.vendorContactLinks).values(link);
      const insert = (values: typeof tables.vendorContactLinks.$inferInsert) =>
        db.insert(tables.vendorContactLinks).values(values);
      for (const [values, constraint] of [
        [
          {
            ...link,
            contactId: foreign.id,
            isPrimary: false,
            isWeddingDay: false,
          },
          "vendor_contact_links_contact_fk",
        ],
        [
          {
            ...link,
            vendorId: foreignVendorId,
            isPrimary: false,
            isWeddingDay: false,
          },
          "vendor_contact_links_vendor_fk",
        ],
      ] as const) {
        await expect(insert(values)).rejects.toMatchObject({
          cause: { code: "23503", constraint },
        });
      }
      for (const [values, constraint] of [
        [
          { ...link, contactId: additional.id, isWeddingDay: false },
          "vendor_contact_links_primary_idx",
        ],
        [
          { ...link, contactId: additional.id, isPrimary: false },
          "vendor_contact_links_wedding_day_idx",
        ],
        [
          { ...link, isPrimary: false, isWeddingDay: false },
          "vendor_contact_links_identity_idx",
        ],
      ] as const) {
        await expect(insert(values)).rejects.toMatchObject({
          cause: { code: "23505", constraint },
        });
      }
      await insert({
        vendorId,
        weddingId,
        contactId: additional.id,
        role: "Service",
      });
      const read = async (a: string, action: "view" | "edit") =>
        readVendorContacts(
          db,
          await relatedOperation(db, a, weddingId, vendorId, "vendors", action),
          vendorId,
        );
      expect((await read(actor.partner, "edit")).contacts).toHaveLength(2);
      await changeContact(
        db,
        await operation(db, actor.partner, weddingId, day.id),
        day.id,
        {
          kind: "update",
          input: {
            ...fields,
            visibility: "private",
            name: "Changed at source",
            expectedVersion: 1,
          },
        },
      );
      expect((await read(actor.partner, "view")).contacts[0]).toMatchObject({
        id: day.id,
        name: "Changed at source",
        version: 2,
        isPrimary: true,
        isWeddingDay: true,
      });
      await db
        .update(tables.weddingMemberships)
        .set({
          role: "coordinator",
          permissionOverrides: [
            {
              area: "vendors",
              action: "view",
              effect: "allow",
              scope: "workspace",
            },
            {
              area: "contacts",
              action: "view",
              effect: "allow",
              scope: "workspace",
            },
          ],
        })
        .where(eq(tables.weddingMemberships.actorId, actor.helper));
      const limited = await read(actor.helper, "view");
      expect(limited).not.toHaveProperty("needsReview");
      expect(limited.contacts.map((c) => c.id)).toEqual([additional.id]);
      expect(JSON.stringify(limited)).not.toContain(day.id);
      await expect(read(actor.outsider, "view")).rejects.toThrow();
      await expect(
        readVendorContacts(
          db,
          await operation(db, actor.partner, weddingId, day.id),
          vendorId,
        ),
      ).rejects.toThrow();
      await db
        .update(tables.vendorContactLinks)
        .set({ linked: false })
        .where(eq(tables.vendorContactLinks.contactId, day.id));
      expect(await read(actor.partner, "edit")).toMatchObject({
        contacts: [{ id: additional.id }],
        needsReview: { primary: true, weddingDay: true },
      });
      await db
        .update(tables.vendorContactLinks)
        .set({ linked: true })
        .where(eq(tables.vendorContactLinks.contactId, day.id));
      await changeContact(
        db,
        await operation(db, actor.partner, weddingId, day.id),
        day.id,
        { kind: "archive", input: { expectedVersion: 2 } },
      );
      expect(await read(actor.partner, "edit")).toMatchObject({
        contacts: [{ id: additional.id }],
        needsReview: { primary: true, weddingDay: true },
      });
    });
  });
});
