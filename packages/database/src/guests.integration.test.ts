import { randomUUID } from "node:crypto";
import pg from "pg";
import {
  defaultGuestLabels,
  emptyGuestDetails,
  type GuestLabelCommand,
} from "@vowora/contracts";
import { eq } from "drizzle-orm";
import { describe, it, expect } from "vitest";
import { authorizeWeddingServerOperation } from "@vowora/domain";
import { parseTestMigrationConfig } from "./config.js";
import { createTestDatabase, withIsolatedTestSchema } from "./migrations.js";
import * as tables from "./schema.js";
import { seed, assignPlanner } from "./test/wedding-members.js";
import {
  manageGuestLabels,
  GuestAuthorizationState,
  listGuestGroups,
  previewGuestExport,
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
      expect(await readGuestGroup(db, await view(), group.id)).toEqual({
        ...group,
        catalog: { version: 0, labels: defaultGuestLabels() },
      });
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
      const preview = (actorId: string) =>
        previewGuestExport(db, {
          actorId,
          weddingId,
          options: {
            filters: { search: "", labels: [] },
            catalogVersion: 0,
            format: "pdf",
            includeCapacity: false,
          },
        });
      // Neither this wedding's planner with Edit nor a planner from
      // another organization has this wedding's Download/Export grant.
      expect(await list(a.planner)).toMatchObject({
        editable: true,
        exportable: false,
      });
      for (const id of [a.planner, b.planner])
        await expect(preview(id)).rejects.toMatchObject({ reason: "denied" });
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
describe("guest labels", () => {
  it("records the direction of confirmed access changes and no-ops without private data", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const grant = async (expectedVersion: number, enabled: boolean) =>
        manageGuestLabels(db, await authorize(db, actor.partner, weddingId), {
          expectedVersion,
          change: { action: "grant", enabled, confirmed: true },
        });
      await grant(0, true);
      await expect(grant(0, false)).rejects.toMatchObject({
        reason: "catalog_changed",
      });
      await grant(1, true);
      await grant(2, false);
      const changes = [
        {
          version: 1,
          change: "grant",
          previousPlannerManagement: false,
          plannerManagement: true,
        },
        {
          version: 2,
          change: "grant",
          previousPlannerManagement: true,
          plannerManagement: true,
        },
        {
          version: 3,
          change: "grant",
          previousPlannerManagement: true,
          plannerManagement: false,
        },
      ];
      const audit = await db
        .select()
        .from(tables.auditEvents)
        .where(eq(tables.auditEvents.eventType, "guest_catalog.updated"));
      const outbox = await db
        .select()
        .from(tables.outboxEvents)
        .where(eq(tables.outboxEvents.eventType, "guest_catalog.updated"));
      expect(audit).toHaveLength(3);
      expect(outbox).toHaveLength(3);
      expect(audit.map((v) => v.metadata)).toEqual(
        expect.arrayContaining(changes),
      );
      expect(outbox.map((v) => v.payload)).toEqual(
        expect.arrayContaining(
          changes.map((change) => ({ subjectId: weddingId, ...change })),
        ),
      );
      for (const event of [...audit, ...outbox])
        expect(event).toMatchObject({ actorId: actor.partner, weddingId });
    });
  });
  it("rejects stale allergy meanings and keeps both historical names private after deletion", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const op = (id?: string) => authorize(db, actor.partner, weddingId, id);
      const manage = async (
        expectedVersion: number,
        change: GuestLabelCommand["change"],
      ) => manageGuestLabels(db, await op(), { expectedVersion, change });
      await manage(0, {
        action: "create",
        type: "dietary",
        name: "Nut allergy",
      });
      const catalog = (
        await listGuestGroups(db, {
          actorId: actor.partner,
          weddingId,
          limit: 1,
        })
      ).catalog;
      const id = catalog.labels.at(-1)!.id;
      const details = { ...emptyGuestDetails(), dietary: [{ id, count: 1 }] };
      const group = await createGuestGroup(db, await op(), {
        ...input(),
        details,
        catalogVersion: 1,
      });
      await manage(1, { action: "rename", id, name: "Shellfish" });
      const patch = {
        ...fields,
        details: { ...details, dietary: [{ id, count: 2 }] },
        expectedVersion: 1,
        catalogVersion: 1,
      };
      await expect(
        updateGuestGroup(db, await op(group.id), group.id, patch),
      ).rejects.toMatchObject({ reason: "catalog_changed" });
      const saved = await readGuestGroup(
        db,
        await authorize(db, actor.partner, weddingId, group.id, "view"),
        group.id,
      );
      expect(saved).toMatchObject({
        version: 1,
        details,
        catalog: { version: 2 },
      });
      expect(saved.catalog.labels.at(-1)).toMatchObject({
        id,
        name: "Shellfish",
      });
      const { removal } = await manage(2, { action: "preview", id });
      await manage(2, {
        action: "delete",
        id,
        preview: removal!.preview,
        replacements: [],
        confirmed: true,
      });
      const history = await db
        .select()
        .from(tables.guestActivity)
        .orderBy(tables.guestActivity.version);
      expect(history).toHaveLength(2);
      expect(history[0].current).toMatchObject({
        details,
        customLabels: [{ id, type: "dietary", name: "Nut allergy" }],
      });
      expect(history[1].previous).toMatchObject({
        details,
        customLabels: [{ id, type: "dietary", name: "Shellfish" }],
      });
      expect(history[1].current).toEqual({ details: emptyGuestDetails() });
      for (const rows of [
        await db.select().from(tables.auditEvents),
        await db.select().from(tables.outboxEvents),
      ])
        expect(JSON.stringify(rows)).not.toMatch(/Nut allergy|Shellfish/);
    });
  });
  it("tracks overlapping quantities, individual matches, gaps and hidden labels across pages without changing headcounts", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const op = (id?: string) => authorize(db, actor.partner, weddingId, id);
      const manage = async (
        expectedVersion: number,
        change: GuestLabelCommand["change"],
      ) => manageGuestLabels(db, await op(), { expectedVersion, change });
      const list = (labels: string[] = []) =>
        listGuestGroups(db, {
          actorId: actor.partner,
          weddingId,
          labels,
          limit: 1,
        });
      await manage(0, {
        action: "create",
        type: "general",
        name: "Private VIP",
      });
      const vip = (await list()).catalog.labels.at(-1)!.id;
      const details = emptyGuestDetails();
      const person = (number: number) => ({
        age: "adult" as const,
        number,
        name: null,
        id: randomUUID(),
        labels: ["vegan", vip],
      });
      details.people = [person(1), person(2)];
      details.dietary = [
        { id: "vegan", count: 2 },
        { id: "vegetarian", count: 2 },
      ];
      details.labels = ["dinner", vip];
      const body = {
        ...input(),
        adults: 2,
        children: 0,
        details,
        catalogVersion: 1,
      };
      const group = await createGuestGroup(db, await op(), body);
      await createGuestGroup(db, await op(), { ...input(), name: "A" });
      await manage(1, { action: "hide", id: "vegan", hidden: true });
      expect((await list()).items[0].name).toBe("A");
      const filtered = await list([vip, "vegan", "reception", "dinner"]);
      expect(filtered.items).toEqual([group]);
      expect(filtered.catalog.assigned).toContain("vegan");
      expect(filtered.totals.listed.total).toBe(8);
      expect((await list([vip, "reception"])).items).toHaveLength(0);
      expect(await createGuestGroup(db, await op(), body)).toEqual(group);
      await expect(
        createGuestGroup(db, await op(), { ...body, requestId: randomUUID() }),
      ).rejects.toMatchObject({ reason: "catalog_changed" });
      await expect(
        createGuestGroup(db, await op(), {
          ...body,
          catalogVersion: 2,
          requestId: randomUUID(),
        }),
      ).rejects.toMatchObject({ reason: "invalid_labels" });
      const edit = async (
        expectedVersion: number,
        patch: Partial<typeof fields> & { details?: typeof details },
      ) =>
        updateGuestGroup(db, await op(group.id), group.id, {
          ...fields,
          adults: 2,
          children: 0,
          expectedVersion,
          catalogVersion: (await list()).catalog.version,
          ...patch,
        });
      for (const patch of [
        { adults: 1 },
        { details: { ...details, dietary: [] } },
        { details: { ...details, people: [person(1)] } },
        { details: { ...details, labels: ["vegan"] } },
        {
          details: {
            ...details,
            people: [{ ...person(1), labels: ["dinner"] }],
          },
        },
      ]) {
        await expect(edit(1, patch)).rejects.toMatchObject({
          reason: "invalid_labels",
        });
      }
      const named = {
        ...details,
        people: [{ ...details.people[1], name: "Private person" }],
      };
      const updated = await edit(1, { details: named, confirmed: true });
      expect(updated.details?.people[0]).toMatchObject({
        number: 2,
        labels: ["vegan", vip],
        name: "Private person",
      });
      await expect(
        edit(2, {
          details: { ...named, people: [{ ...named.people[0], number: 1 }] },
        }),
      ).rejects.toMatchObject({ reason: "invalid_labels" });
      await expect(
        manage(2, { action: "preview", id: "vegan" }),
      ).rejects.toMatchObject({ reason: "invalid_labels" });
      const { removal } = await manage(2, { action: "preview", id: vip });
      await manage(2, {
        action: "delete",
        id: vip,
        confirmed: true,
        preview: removal!.preview,
        replacements: [],
      });
      expect((await list(["vegan"])).items[0]).toMatchObject({
        version: 3,
        details: { labels: ["dinner"], people: [{ labels: ["vegan"] }] },
      });
      await edit(3, { details: emptyGuestDetails() });
      expect((await list()).catalog.assigned).not.toContain("vegan");
      await manage(3, { action: "hide", id: "vegan", hidden: false });
      await expect(edit(4, { details })).rejects.toMatchObject({
        reason: "invalid_labels",
      });
      await edit(4, {
        details: { ...emptyGuestDetails(), dietary: details.dietary },
      });
      for (const rows of [
        await db.select().from(tables.auditEvents),
        await db.select().from(tables.outboxEvents),
      ])
        expect(JSON.stringify(rows)).not.toMatch(/Private|vegan|vegetarian/);
      const history = await db
        .select()
        .from(tables.guestActivity)
        .where(eq(tables.guestActivity.groupId, group.id))
        .orderBy(tables.guestActivity.version);
      expect(history[2]).toMatchObject({
        actorId: actor.partner,
        previous: {
          details: named,
          customLabels: [{ id: vip, name: "Private VIP", type: "general" }],
        },
        current: { details: { labels: ["dinner"] } },
      });
    });
  });
  it("scopes planner management to the authorized wedding, guest edit access and current couple grant", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const { planner, accessId } = await assignPlanner(
        db,
        "guests",
        actor.partner,
        weddingId,
      );
      const op = (user: string) => authorize(db, user, weddingId);
      const create = {
        action: "create",
        name: "Afterparty",
        type: "attendance",
      } as const;
      const manage = async (
        user: string,
        expectedVersion: number,
        change: GuestLabelCommand["change"],
      ) => manageGuestLabels(db, await op(user), { expectedVersion, change });
      await expect(manage(planner, 0, create)).rejects.toMatchObject({
        reason: "denied",
      });
      await expect(
        manage(planner, 0, { action: "grant", confirmed: true, enabled: true }),
      ).rejects.toMatchObject({ reason: "denied" });
      await manage(planner, 0, { ...create, type: "dietary" });
      await manage(actor.partner, 1, {
        action: "grant",
        confirmed: true,
        enabled: true,
      });
      await manage(planner, 2, create);
      const list = () =>
        listGuestGroups(db, { actorId: planner, weddingId, limit: 1 });
      const { catalog } = await list();
      const part = catalog.labels.at(-1)!.id;
      expect(catalog.canManageParts).toBe(true);
      const foreign = () => authorize(db, actor.outsider, foreignWeddingId);
      await expect(
        manageGuestLabels(db, await foreign(), {
          expectedVersion: 0,
          change: { action: "rename", id: part, name: "Foreign" },
        }),
      ).rejects.toMatchObject({ reason: "invalid_labels" });
      await expect(
        createGuestGroup(db, await foreign(), {
          ...input(),
          catalogVersion: 0,
          details: { ...emptyGuestDetails(), labels: [part] },
        }),
      ).rejects.toMatchObject({ reason: "invalid_labels" });
      await expect(manage(actor.outsider, 3, create)).rejects.toThrow();
      await manage(planner, 3, { action: "hide", id: part, hidden: true });
      const stale = await op(planner);
      await manage(actor.partner, 4, {
        action: "grant",
        confirmed: true,
        enabled: false,
      });
      await expect(
        manageGuestLabels(db, stale, {
          expectedVersion: 5,
          change: { action: "hide", id: part, hidden: false },
        }),
      ).rejects.toMatchObject({ reason: "denied" });
      const revoked = await op(planner);
      await db
        .update(tables.weddingOrganizationAccesses)
        .set({
          status: "revoked",
          revokedAt: new Date(),
          revokedByActorId: actor.partner,
        })
        .where(eq(tables.weddingOrganizationAccesses.id, accessId));
      await expect(
        manageGuestLabels(db, revoked, {
          expectedVersion: 5,
          change: { action: "color", id: "dinner", color: "#222222" },
        }),
      ).rejects.toThrow();
      await expect(list()).rejects.toThrow();
    });
  });
  it("serializes hide versus assignment and refuses an outdated removal preview before atomic bulk reassignment", async () => {
    await withIsolatedTestSchema(
      config,
      randomUUID(),
      async ({ client, schemaName }) => {
        const db = createTestDatabase(client);
        const { actor, weddingId } = await seed(db);
        const other = new pg.Client({
          connectionString: config.connectionString,
          options: `-c search_path=${schemaName},public`,
        });
        await other.connect();
        try {
          const second = createTestDatabase(other);
          const op = (d: DB = db) => authorize(d, actor.partner, weddingId);
          const list = () =>
            listGuestGroups(db, {
              actorId: actor.partner,
              weddingId,
              limit: 10,
            });
          const manage = async (
            expectedVersion: number,
            change: GuestLabelCommand["change"],
          ) => manageGuestLabels(db, await op(), { expectedVersion, change });
          const body = {
            ...input(),
            catalogVersion: 0,
            details: { ...emptyGuestDetails(), labels: ["dinner"] },
          };
          const race = await Promise.allSettled([
            manage(0, { action: "hide", id: "dinner", hidden: true }),
            createGuestGroup(second, await op(second), body),
          ]);
          expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
          const result = await list();
          if (result.catalog.version)
            await manage(1, { action: "hide", id: "dinner", hidden: false });
          else
            await expect(
              manage(0, { action: "hide", id: "dinner", hidden: true }),
            ).rejects.toMatchObject({ reason: "assigned" });
          const version = (await list()).catalog.version;
          await manage(version, {
            action: "create",
            type: "attendance",
            name: "Tea",
          });
          const part = (await list()).catalog.labels.at(-1)!.id;
          const assign = async (d: DB) =>
            createGuestGroup(d, await op(d), {
              ...input(),
              catalogVersion: (await list()).catalog.version,
              details: { ...emptyGuestDetails(), labels: [part, "dance"] },
            });
          const group = await assign(db);
          await manage(version + 1, {
            action: "rename",
            id: part,
            name: "Coffee",
          });
          await manage(version + 2, {
            action: "order",
            parts: [part, "dance", "dinner", "ceremony", "reception"],
          });
          await expect(
            updateGuestGroup(
              db,
              await authorize(db, actor.partner, weddingId, group.id),
              group.id,
              {
                ...fields,
                details: group.details,
                expectedVersion: 1,
                catalogVersion: version + 1,
              },
            ),
          ).rejects.toMatchObject({ reason: "catalog_changed" });
          const ordered = await list();
          expect(ordered.catalog.labels[0]).toMatchObject({
            name: "Coffee",
            id: part,
          });
          expect(ordered.items).toContainEqual(group);
          const preview = async () =>
            (await manage(version + 3, { action: "preview", id: part }))
              .removal!;
          const remove = (preview: string, replacements: string[]) =>
            manage(version + 3, {
              action: "delete",
              confirmed: true,
              id: part,
              preview,
              replacements,
            });
          const old = await preview();
          await assign(second);
          await expect(remove(old.preview, ["ceremony"])).rejects.toMatchObject(
            { reason: "catalog_changed" },
          );
          const fresh = await preview();
          expect(fresh.groups).toHaveLength(2);
          for (const invalid of [[], [part], ["vegan"]])
            await expect(remove(fresh.preview, invalid)).rejects.toThrow();
          await remove(fresh.preview, ["ceremony", "dance", "reception"]);
          const final = await list();
          const history = await db
            .select()
            .from(tables.guestActivity)
            .where(eq(tables.guestActivity.groupId, group.id))
            .orderBy(tables.guestActivity.version);
          expect(history[0].current).toMatchObject({
            customLabels: [{ id: part, name: "Tea", type: "attendance" }],
          });
          expect(history[1].previous).toMatchObject({
            customLabels: [{ id: part, name: "Coffee", type: "attendance" }],
          });
          for (const rows of [
            await db.select().from(tables.auditEvents),
            await db.select().from(tables.outboxEvents),
          ])
            expect(JSON.stringify(rows)).not.toMatch(/Tea|Coffee/);
          expect(final.catalog.labels.some((l) => l.id === part)).toBe(false);
          expect(
            final.items
              .filter((g) => g.version === 2)
              .map((g) => g.details?.labels),
          ).toEqual(Array(2).fill(["dance", "ceremony", "reception"]));
          await expect(
            manage(version + 3, {
              action: "grant",
              confirmed: true,
              enabled: true,
            }),
          ).rejects.toMatchObject({ reason: "catalog_changed" });
        } finally {
          await other.end();
        }
      },
    );
  });
});

it("filters before paging and keeps event and dietary quantities independent across all groups in this wedding", async () => {
  await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
    const db = createTestDatabase(client);
    const { actor, weddingId, foreignWeddingId } = await seed(db);
    const owner = () => authorize(db, actor.partner, weddingId);
    const details = {
      labels: ["ceremony", "dinner"],
      dietary: [
        { id: "vegan", count: 5 },
        { id: "vegetarian", count: 4 },
      ],
      people: [
        {
          name: "Al%_pha",
          age: "adult" as const,
          number: 1,
          id: randomUUID(),
          labels: ["vegan"],
        },
      ],
    };
    const draft = { ...fields, catalogVersion: 0, details };
    const query = { actorId: actor.partner, weddingId, limit: 1 };
    const filters = {
      labels: ["dance", "dinner", "vegan"],
      search: "%_",
      confirmed: false,
    };
    const options = {
      filters,
      catalogVersion: 0,
      format: "pdf" as const,
      includeCapacity: true,
    };
    const preview = () => previewGuestExport(db, { ...query, options });
    await createGuestGroup(
      db,
      await authorize(db, actor.outsider, foreignWeddingId),
      { ...input(), ...draft },
    );
    await createGuestGroup(db, await owner(), { ...input(), name: "A" });
    await createGuestGroup(db, await owner(), {
      ...input(),
      ...draft,
      name: "B",
      confirmed: true,
    });
    const c = await createGuestGroup(db, await owner(), {
      ...input(),
      ...draft,
      name: "C",
    });
    const d = await createGuestGroup(db, await owner(), {
      ...input(),
      ...draft,
      name: "D%_",
      details: { ...details, people: [] },
    });
    const first = await listGuestGroups(db, { ...query, ...filters });
    const second = await listGuestGroups(db, {
      ...query,
      ...filters,
      page: first.next!,
    });
    expect(first.items).toEqual([c]);
    expect(second.items).toEqual([d]);
    expect(second.next).toBeNull();
    expect(second.matchingGroups).toBe(2);
    expect(
      (await listGuestGroups(db, { ...query, search: "pHa" })).matchingGroups,
    ).toBe(2);
    expect(
      (await listGuestGroups(db, { ...query, search: "vegan" })).items,
    ).toEqual([]);
    expect(first.totals.listed).toEqual({ adults: 16, children: 8, total: 24 });
    expect(first.attendance).toEqual(second.attendance);
    const part = {
      confirmed: { adults: 4, children: 2, total: 6 },
      unconfirmed: { adults: 8, children: 4, total: 12 },
    };
    expect(first.attendance).toEqual([
      { id: "ceremony", ...part },
      { id: "reception", confirmed: zero, unconfirmed: zero },
      { id: "dinner", ...part },
      { id: "dance", confirmed: zero, unconfirmed: zero },
    ]);
    expect(first.dietary).toEqual([
      { id: "vegan", confirmed: 5, unconfirmed: 10 },
      { id: "vegetarian", confirmed: 4, unconfirmed: 8 },
    ]);
    expect(first.exportable).toBe(true);
    expect(await preview()).toEqual({ matchingGroups: 2 });
    await updateGuestGroup(
      db,
      await authorize(db, actor.partner, weddingId, c.id),
      c.id,
      { ...fields, confirmed: true, expectedVersion: 1 },
    );
    expect(await preview()).toEqual({ matchingGroups: 1 });
    await manageGuestLabels(db, await owner(), {
      expectedVersion: 0,
      change: { action: "hide", id: "vegan", hidden: true },
    });
    await expect(preview()).rejects.toMatchObject({
      reason: "catalog_changed",
    });
    const updated = await listGuestGroups(db, { ...query, ...filters });
    expect(updated.dietary[0]).toEqual({
      id: "vegan",
      confirmed: 10,
      unconfirmed: 5,
    });
    expect(updated.attendance[2]?.confirmed).toEqual({
      adults: 8,
      children: 4,
      total: 12,
    });
  });
});

it("checks Guests View and separate workspace Download/Export for every preview, including revoked access", async () => {
  await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
    const db = createTestDatabase(client);
    const { actor, weddingId } = await seed(db);
    const options = {
      filters: { search: "", labels: [] },
      catalogVersion: 0,
      includeCapacity: false,
      format: "xlsx" as const,
    };
    const query = { actorId: actor.helper, weddingId };
    const list = () => listGuestGroups(db, { ...query, limit: 1 });
    const preview = (actorId = actor.helper) =>
      previewGuestExport(db, { actorId, weddingId, options });
    const grant = (actions: string[], scope = "workspace") =>
      db
        .update(tables.weddingMemberships)
        .set({
          permissionOverrides: actions.map((action) => ({
            area: "guests",
            action,
            effect: "allow",
            scope: action === "download_export" ? scope : "workspace",
          })),
        })
        .where(eq(tables.weddingMemberships.actorId, actor.helper));
    await expect(preview(actor.outsider)).rejects.toMatchObject({
      reason: "denied",
    });
    await grant(["download_export"]);
    await expect(preview()).rejects.toMatchObject({ reason: "denied" });
    await grant(["view", "download_export"], "assigned");
    expect((await list()).exportable).toBe(false);
    await expect(preview()).rejects.toMatchObject({ reason: "denied" });
    await grant(["view", "download_export"]);
    expect(await list()).toMatchObject({ exportable: true, editable: false });
    expect(await preview()).toEqual({ matchingGroups: 0 });
    await grant(["view"]);
    expect(await list()).toMatchObject({ exportable: false, editable: false });
    await expect(preview()).rejects.toMatchObject({ reason: "denied" });
    await grant([]);
    await expect(list()).rejects.toMatchObject({ reason: "denied" });
  });
});
