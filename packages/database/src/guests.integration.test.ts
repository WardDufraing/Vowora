import { randomUUID } from "node:crypto";
import pg from "pg";
import { eq } from "drizzle-orm";
import { describe, it, expect } from "vitest";
import { authorizeWeddingServerOperation } from "@vowora/domain";
import { parseTestMigrationConfig } from "./config.js";
import { createTestDatabase, withIsolatedTestSchema } from "./migrations.js";
import * as tables from "./schema.js";
import { seed, assignPlanner } from "./test/wedding-members.js";
import {
  GuestAuthorizationState,
  listGuestGroups,
  createGuestGroup,
  updateGuestGroup,
  readGuestGroup,
} from "./guests.js";

const config = parseTestMigrationConfig(process.env);
type DB = ReturnType<typeof createTestDatabase>;
function authorize(
  db: DB,
  actorId: string,
  weddingId: string,
  id?: string,
  action = "edit",
) {
  const input = { weddingId, action, correlationId: randomUUID() };
  return authorizeWeddingServerOperation(
    { actorId },
    id
      ? { ...input, resource: "existing", recordId: id }
      : { ...input, resource: "new", area: "guests" },
    new GuestAuthorizationState(db, weddingId),
  );
}
const fields = {
  name: "Synthetic household",
  adults: 4,
  children: 2,
  confirmed: false,
};
const input = () => ({ ...fields, requestId: randomUUID() });
const zero = { adults: 0, children: 0, total: 0 };
describe("guest groups", () => {
  it("reconciles all pages against current counts on confirmation, adjustment and reversal, with only meaningful changes in activity", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const op = (id?: string) => authorize(db, actor.partner, weddingId, id);
      const query = { actorId: actor.partner, weddingId, limit: 1 };
      const list = () => listGuestGroups(db, query);
      expect((await list()).totals).toEqual({
        listed: zero,
        confirmed: zero,
        unconfirmed: zero,
      });
      const group = await createGuestGroup(db, await op(), input());
      const another = await createGuestGroup(db, await op(), {
        ...input(),
        name: "a",
        adults: 0,
        children: 1,
        confirmed: true,
      });
      const third = await createGuestGroup(db, await op(), {
        ...input(),
        name: "A",
        adults: 1,
        children: 0,
      });
      await createGuestGroup(
        db,
        await authorize(db, actor.outsider, foreignWeddingId),
        input(),
      );
      const first = await list();
      expect(first.items).toEqual([another]);
      const second = await listGuestGroups(db, { ...query, page: first.next! });
      expect(second.items).toEqual([third]);
      expect(
        (await listGuestGroups(db, { ...query, page: second.next! })).items,
      ).toEqual([group]);
      expect(first.totals).toEqual({
        listed: { adults: 5, children: 3, total: 8 },
        confirmed: { adults: 0, children: 1, total: 1 },
        unconfirmed: { adults: 5, children: 2, total: 7 },
      });
      expect(second.totals).toEqual(first.totals);
      const confirm = { ...fields, confirmed: true, adults: 2, children: 1 };
      const edit = async (
        expectedVersion: number,
        patch: Partial<typeof fields> = {},
      ) =>
        updateGuestGroup(db, await op(group.id), group.id, {
          ...confirm,
          ...patch,
          expectedVersion,
        });
      expect(await edit(1)).toMatchObject({ version: 2, ...confirm });
      expect((await list()).totals).toEqual({
        listed: { adults: 3, children: 2, total: 5 },
        confirmed: { adults: 2, children: 2, total: 4 },
        unconfirmed: { adults: 1, children: 0, total: 1 },
      });
      expect(await edit(2)).toMatchObject({ version: 2 });
      await edit(2, { children: 0 });
      expect((await list()).totals.confirmed).toEqual({
        adults: 2,
        children: 1,
        total: 3,
      });
      await edit(3, { children: 0, confirmed: false });
      expect((await list()).totals).toEqual({
        listed: { adults: 3, children: 1, total: 4 },
        confirmed: { adults: 0, children: 1, total: 1 },
        unconfirmed: { adults: 3, children: 0, total: 3 },
      });
      const activity = await db
        .select()
        .from(tables.guestActivity)
        .where(eq(tables.guestActivity.groupId, group.id))
        .orderBy(tables.guestActivity.version);
      expect(activity).toMatchObject([
        { actorId: actor.partner, weddingId, current: fields },
        {
          previous: { adults: 4, children: 2, confirmed: false },
          current: { adults: 2, children: 1, confirmed: true },
        },
        { previous: { children: 1 }, current: { children: 0 } },
        { previous: { confirmed: true }, current: { confirmed: false } },
      ]);
      expect(activity[1]!.previous).not.toHaveProperty("name");
      for (const rows of [
        await db.select().from(tables.auditEvents),
        await db.select().from(tables.outboxEvents),
      ]) {
        expect(rows).toHaveLength(7);
        expect(JSON.stringify(rows)).not.toContain(fields.name);
      }
      await updateGuestGroup(db, await op(another.id), another.id, {
        ...fields,
        expectedVersion: 1,
      });
      await expect(
        listGuestGroups(db, { ...query, page: first.next! }),
      ).rejects.toMatchObject({ reason: "invalid_page" });
    });
  });
  it("denies scoped helpers, mismatched grants, stale access, wrong operations and cross-wedding reads or edits", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const group = await createGuestGroup(
        db,
        await authorize(db, actor.partner, weddingId),
        input(),
      );
      const list = (actorId: string) =>
        listGuestGroups(db, { actorId, weddingId, limit: 5 });
      for (const id of [actor.helper, actor.outsider]) {
        await expect(list(id)).rejects.toMatchObject({ reason: "denied" });
        await expect(
          authorize(db, id, weddingId, group.id, "view"),
        ).rejects.toThrow();
      }
      for (const action of ["view", "edit"])
        await expect(
          authorize(db, actor.outsider, foreignWeddingId, group.id, action),
        ).rejects.toThrow();
      const grants = (actions: string[]) =>
        db
          .update(tables.weddingMemberships)
          .set({
            permissionOverrides: actions.map((action) => ({
              area: "guests",
              action,
              effect: "allow",
              scope: action === "edit" ? "assigned" : "workspace",
            })),
          })
          .where(eq(tables.weddingMemberships.actorId, actor.helper));
      await grants(["edit"]);
      await expect(
        createGuestGroup(
          db,
          await authorize(db, actor.helper, weddingId),
          input(),
        ),
      ).rejects.toMatchObject({ reason: "denied" });
      await grants(["view"]);
      expect((await list(actor.helper)).editable).toBe(false);
      const view = () =>
        authorize(db, actor.helper, weddingId, group.id, "view");
      expect(await readGuestGroup(db, await view(), group.id)).toEqual(group);
      await expect(
        updateGuestGroup(db, await view(), group.id, {
          ...fields,
          expectedVersion: 1,
        }),
      ).rejects.toThrow();
      await grants(["view", "edit"]);
      await expect(
        authorize(db, actor.helper, weddingId, group.id),
      ).rejects.toThrow();
      const stale = await view();
      await grants([]);
      await expect(readGuestGroup(db, stale, group.id)).rejects.toThrow();
      expect((await list(actor.partner)).items).toEqual([group]);
    });
  });
  it("uses the current planner organization assignment even for previously issued operations", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const a = await assignPlanner(db, "guests", actor.partner, weddingId);
      const b = await assignPlanner(
        db,
        "guests",
        actor.outsider,
        foreignWeddingId,
      );
      const list = (actorId: string) =>
        listGuestGroups(db, { actorId, weddingId, limit: 1 });
      expect((await list(a.planner)).editable).toBe(true);
      const stale = await authorize(db, a.planner, weddingId);
      await expect(list(b.planner)).rejects.toMatchObject({ reason: "denied" });
      await expect(authorize(db, b.planner, weddingId)).rejects.toThrow();
      await db
        .update(tables.weddingOrganizationAccesses)
        .set({
          status: "revoked",
          revokedAt: new Date(),
          revokedByActorId: actor.partner,
        })
        .where(eq(tables.weddingOrganizationAccesses.id, a.accessId));
      await expect(createGuestGroup(db, stale, input())).rejects.toThrow();
      await expect(list(a.planner)).rejects.toMatchObject({ reason: "denied" });
    });
  });
  it("serializes simultaneous retries and competing edits on separate connections", async () => {
    await withIsolatedTestSchema(
      config,
      randomUUID(),
      async ({ client, schemaName }) => {
        const other = new pg.Client({
          connectionString: config.connectionString,
          options: `-c search_path=${schemaName},public`,
        });
        await other.connect();
        try {
          const db = createTestDatabase(client);
          const { actor, weddingId } = await seed(db);
          const databases = [db, createTestDatabase(other)];
          const body = input();
          const [one, two] = await Promise.all(
            databases.map(async (d) =>
              createGuestGroup(
                d,
                await authorize(d, actor.partner, weddingId),
                body,
              ),
            ),
          );
          expect(one).toEqual(two);
          await expect(
            createGuestGroup(
              db,
              await authorize(db, actor.partner, weddingId),
              { ...body, children: 5 },
            ),
          ).rejects.toMatchObject({ reason: "conflict" });
          const id = one!.id;
          const outcomes = await Promise.allSettled(
            databases.map(async (d, i) =>
              updateGuestGroup(
                d,
                await authorize(d, actor.partner, weddingId, id),
                id,
                {
                  ...fields,
                  adults: 1 + i,
                  confirmed: true,
                  expectedVersion: 1,
                },
              ),
            ),
          );
          expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(
            1,
          );
          expect(outcomes.find((o) => o.status === "rejected")).toMatchObject({
            reason: { reason: "conflict" },
          });
          expect(await db.select().from(tables.guestActivity)).toHaveLength(2);
          expect(await db.select().from(tables.outboxEvents)).toHaveLength(2);
        } finally {
          await other.end();
        }
      },
    );
  });
});
