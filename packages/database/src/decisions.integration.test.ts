import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import type {
  CreateDecision,
  UpdateDecision,
  DecisionCategoryCommand,
} from "@vowora/contracts";
import { authorizeWeddingServerOperation } from "@vowora/domain";
import { parseTestMigrationConfig } from "./config.js";
import { createTestDatabase, withIsolatedTestSchema } from "./migrations.js";
import { seed, assignPlanner } from "./test/wedding-members.js";
import * as t from "./schema.js";
import { DecisionAuthorizationState } from "./decision-access.js";
import {
  createDecision,
  updateDecision,
  readDecision,
  readDecisionHistory,
  listDecisions,
  decisionAttention,
} from "./decisions.js";
import { decisionShares } from "./decision-shares.js";
import { manageDecisionCategories } from "./decision-categories.js";
import { createUuidV7 } from "./uuid.js";

const config = parseTestMigrationConfig(process.env);
type DB = ReturnType<typeof createTestDatabase>;
const record = () => ({
  title: "Synthetic private title",
  requestId: randomUUID(),
});
function as(db: DB, weddingId: string, actorId: string) {
  const op = (id?: string, action = "edit") =>
    authorizeWeddingServerOperation(
      { actorId },
      {
        weddingId,
        correlationId: randomUUID(),
        action,
        ...(id
          ? { resource: "existing", recordId: id }
          : { resource: "new", area: "decisions" }),
      },
      new DecisionAuthorizationState(db, weddingId),
    );
  const view = (id: string) => op(id, "view");
  const list = (limit = 25) => listDecisions(db, { actorId, weddingId, limit });
  return {
    op,
    view,
    list,
    create: async (input: CreateDecision = record()) =>
      createDecision(db, await op(), input),
    read: async (id: string) => readDecision(db, await view(id), id),
    update: async (
      id: string,
      expectedVersion: number,
      patch: Omit<UpdateDecision, "expectedVersion">,
    ) => updateDecision(db, await op(id), id, { expectedVersion, ...patch }),
    attention: () => decisionAttention(db, { actorId, weddingId }),
    detail: async (id: string) =>
      (
        await readDecisionHistory(db, await view(id), id, {
          limit: 25,
          includeDetail: true,
        })
      ).detail!,
    history: async (id: string, limit = 25) =>
      readDecisionHistory(db, await view(id), id, { limit }),
    share: async (
      id: string,
      target: string,
      shared: boolean,
      expectedVersion = 0,
    ) =>
      decisionShares(db, await op(id), id, {
        actorId: target,
        shared,
        expectedVersion,
      }),
    categories: async (
      change: DecisionCategoryCommand["change"],
      version?: string,
    ) =>
      manageDecisionCategories(db, await op(), {
        expectedVersion: version ?? (await list()).catalog.version,
        change,
      }),
  };
}

describe("wedding decisions", () => {
  it("replaces due dates on deferral, records decided edits and reopens without losing previous values", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const partner = as(db, weddingId, actor.partner);
      const initial = {
        ...record(),
        dueDate: "2027-09-04",
        reminderDate: "2027-09-01",
        options: ["Band", "DJ"],
      };
      const { id } = await partner.create(initial);
      expect(
        await partner.update(id, 1, {
          status: "deferred",
          dueDate: "2027-10-01",
        }),
      ).toMatchObject({ version: 2, dueDate: "2027-10-01" });
      await expect(
        partner.update(id, 2, { status: "decided" }),
      ).rejects.toThrow();
      const selected = {
        kind: "option",
        value: "Band",
        rationale: null,
      } as const;
      expect(
        await partner.update(id, 2, { status: "decided", outcome: selected }),
      ).toMatchObject({ version: 3, reminderDate: null });
      await expect(partner.update(id, 3, { options: [] })).rejects.toThrow();
      const custom = {
        kind: "custom",
        value: "Both",
        rationale: "Synthetic rationale",
      } as const;
      await partner.update(id, 3, { options: [], outcome: custom });
      expect(await partner.update(id, 4, { status: "open" })).toMatchObject({
        version: 5,
        outcome: null,
      });
      expect(await partner.update(id, 5, { status: "deferred" })).toMatchObject(
        { version: 6, dueDate: null },
      );
      expect(await partner.update(id, 6, { status: "deferred" })).toMatchObject(
        { version: 6 },
      );
      const changes = await partner.history(id, 3);
      expect(changes.items).toMatchObject([
        {
          actorName: "partner",
          accessRemoved: false,
          previous: { dueDate: "2027-10-01" },
          current: { dueDate: null },
        },
        {
          actorId: actor.partner,
          previous: { outcome: custom },
          current: { status: "open", outcome: null },
        },
        { previous: { outcome: selected }, current: { outcome: custom } },
      ]);
      expect(changes.items[0]?.occurredAt).toMatch(/Z$/);
      const older = await readDecisionHistory(db, await partner.view(id), id, {
        limit: 3,
        page: changes.next!,
      });
      expect(older.items.map((i) => i.version)).toEqual([3, 2, 1]);
      for (const rows of [
        await db.select().from(t.auditEvents),
        await db.select().from(t.outboxEvents),
      ]) {
        expect(rows).toHaveLength(10);
        expect(
          rows.filter((r) => r.eventType === "decision.reminder_scheduled"),
        ).toHaveLength(2);
        expect(
          rows.filter((r) => r.eventType === "decision.reminder_cancelled"),
        ).toHaveLength(2);
        expect(JSON.stringify(rows)).not.toMatch(/Synthetic|Both|Band|2027-09/);
      }
    });
  });
  it("returns all and only authorized unresolved summaries in date order, with no private fields", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const partner = as(db, weddingId, actor.partner);
      const helper = as(db, weddingId, actor.helper);
      await as(db, foreignWeddingId, actor.outsider).create();
      await expect(
        as(db, foreignWeddingId, actor.partner).attention(),
      ).rejects.toMatchObject({ reason: "denied" });
      for (const status of ["cancelled", "decided"] as const) {
        await partner.create({
          ...record(),
          status,
          outcome:
            status === "decided" ? { kind: "custom", value: "Details" } : null,
        });
      }
      expect(await partner.attention()).toEqual([]);
      const undated = await partner.create();
      for (let i = 0; i < 25; i++)
        await partner.create({ ...record(), dueDate: "2028-07-14" });
      const { id } = await partner.create({
        ...record(),
        title: "Venue choice",
        categoryId: "venue",
        options: ["private"],
        status: "deferred",
        dueDate: "2028-02-29",
        reminderDate: "2028-02-28",
      });
      await partner.categories({
        action: "rename",
        id: "venue",
        name: "Location",
      });
      await partner.categories({ action: "hide", id: "venue", hidden: true });
      const rows = await partner.attention();
      expect(rows).toHaveLength(27);
      expect(rows.at(-1)?.id).toBe(undated.id);
      expect(rows[0]).toEqual({
        id,
        title: "Venue choice",
        categoryId: "venue",
        categoryName: "Location",
        status: "deferred",
        dueDate: "2028-02-29",
      });
      expect(await helper.attention()).toEqual([]);
      await partner.share(id, actor.helper, true);
      expect(await helper.attention()).toEqual([rows[0]]);
      expect(await helper.detail(id)).toMatchObject({
        item: { id },
        editable: false,
        shares: null,
        linkedGroups: [],
      });
      expect((await partner.detail(id)).shares?.members).toMatchObject([
        { shared: true, access: "view" },
      ]);
      await partner.share(id, actor.helper, false, 1);
      expect(await helper.attention()).toEqual([]);
      await expect(helper.detail(id)).rejects.toThrow();
    });
  });
  it("orders unresolved decisions first with stale and foreign anchors rejected", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const partner = as(db, weddingId, actor.partner);
      const foreign = await as(db, foreignWeddingId, actor.outsider).create();
      const done = await partner.create({
        ...record(),
        status: "cancelled",
        dueDate: "2025-01-01",
      });
      const undated = await partner.create();
      const later = await partner.create({
        ...record(),
        dueDate: "2027-09-03",
      });
      const soon = await partner.create({
        ...record(),
        status: "deferred",
        dueDate: "2027-09-01",
      });
      const first = await partner.list(1);
      const query = { weddingId, actorId: actor.partner, limit: 1 };
      let page = first;
      for (const item of [soon, later, undated, done]) {
        expect(page.items.map((i) => i.id)).toEqual([item.id]);
        if (page.next)
          page = await listDecisions(db, { ...query, page: page.next });
      }
      expect(page.next).toBeNull();
      await partner.update(soon.id, 1, { title: "Changed" });
      for (const anchor of [
        first.next!,
        { ...first.next!, id: foreign.id },
        { ...first.next!, scope: "stale" },
      ])
        await expect(
          listDecisions(db, { ...query, page: anchor }),
        ).rejects.toMatchObject({ reason: "invalid" });
    });
  });
});
describe("Decision sharing and tenant boundaries", () => {
  it("rejects stale access confirmations without writing a share or invalidation", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const partner = as(db, weddingId, actor.partner);
      const { id } = await partner.create();
      const changeGrant = async (action: "edit" | "view") =>
        db
          .update(t.weddingMemberships)
          .set({
            permissionOverrides: [
              {
                area: "decisions",
                action,
                effect: "allow",
                scope: "explicitly_shared",
              },
            ],
          })
          .where(eq(t.weddingMemberships.actorId, actor.helper));
      const confirm = async (
        shared: boolean,
        expectedVersion: number,
        expectedAccess: "none" | "view" | "edit",
        expectedResult: "none" | "view" | "edit",
      ) =>
        decisionShares(db, await partner.op(id), id, {
          actorId: actor.helper,
          shared,
          expectedVersion,
          expectedAccess,
          expectedResult,
        });
      const before = await db.select().from(t.outboxEvents);
      await changeGrant("edit");
      await expect(confirm(true, 0, "none", "view")).rejects.toMatchObject({
        reason: "conflict",
      });
      expect(await db.select().from(t.decisionShares)).toHaveLength(0);
      expect(await db.select().from(t.outboxEvents)).toEqual(before);
      await confirm(true, 0, "none", "edit");
      await changeGrant("view");
      await expect(confirm(false, 1, "edit", "none")).rejects.toMatchObject({
        reason: "conflict",
      });
      expect((await partner.detail(id)).shares?.members).toMatchObject([
        { version: 1, shared: true, access: "view" },
      ]);
    });
  });
  it("binds grants to explicit shares, protects other records, and retains attribution after unsharing", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const partner = as(db, weddingId, actor.partner);
      const helper = as(db, weddingId, actor.helper);
      const outsider = as(db, foreignWeddingId, actor.outsider);
      const catalog = await partner.categories({
        action: "create",
        name: "Lighting",
      });
      const categoryId = catalog.items.at(-1)!.id;
      const { id } = await partner.create({ ...record(), categoryId });
      const other = await partner.create({ ...record(), categoryId });
      expect((await helper.list()).items).toEqual([]);
      await expect(helper.read(id)).rejects.toThrow();
      await expect(outsider.read(id)).rejects.toThrow();
      await expect(partner.share(id, actor.outsider, true)).rejects.toThrow();
      await expect(
        outsider.create({ ...record(), categoryId }),
      ).rejects.toMatchObject({ reason: "invalid" });
      await expect(outsider.history(id)).rejects.toThrow();
      await expect(
        partner.update(other.id, 1, { title: "changed" }),
      ).resolves.toMatchObject({ version: 2 });
      await expect(
        readDecision(db, await partner.view(id), other.id),
      ).rejects.toThrow();
      const shared = await partner.share(id, actor.helper, true);
      expect(shared.members).toMatchObject([
        { access: "view", shared: true, version: 1 },
      ]);
      await expect(
        helper.update(id, 1, { status: "cancelled" }),
      ).rejects.toThrow();
      expect((await helper.history(id)).items).toHaveLength(1);
      await db
        .update(t.weddingMemberships)
        .set({
          permissionOverrides: [
            {
              area: "decisions",
              action: "edit",
              effect: "allow",
              scope: "explicitly_shared",
            },
          ],
        })
        .where(eq(t.weddingMemberships.actorId, actor.helper));
      const managed = await helper.categories({
        action: "create",
        name: "Shared category",
      });
      const custom = managed.items.find(
        (item) => item.name === "Shared category",
      )!;
      await helper.categories({
        action: "trash",
        id: custom.id,
        confirmName: custom.name!,
        confirmCount: 0,
      });
      await helper.categories({ action: "restore", id: custom.id });
      const page = await helper.list();
      expect(page.items).toMatchObject([{ id, editable: true }]);
      expect(
        page.catalog.items.find((c) => c.id === categoryId)?.assigned,
      ).toBe(1);
      await expect(
        helper.categories({
          action: "trash",
          id: categoryId,
          confirmName: "Lighting",
          confirmCount: 1,
        }),
      ).rejects.toMatchObject({ reason: "denied" });
      expect((await partner.read(id)).version).toBe(1);
      await helper.update(id, 1, {
        status: "decided",
        outcome: { kind: "custom", value: "Candles", rationale: null },
      });
      await expect(
        helper.share(id, actor.helper, false, 1),
      ).rejects.toMatchObject({ reason: "denied" });
      await expect(helper.read(other.id)).rejects.toThrow();
      await expect(
        helper.update(other.id, 2, { status: "cancelled" }),
      ).rejects.toThrow();
      const request = record();
      const receipt = await helper.create(request);
      expect(receipt).toEqual({ id: expect.any(String) });
      await partner.update(receipt.id, 1, { title: "Partner private edit" });
      expect(await helper.create(request)).toEqual(receipt);
      await expect(helper.read(receipt.id)).rejects.toThrow();
      const stale = await helper.op(id);
      const oldHistory = await helper.view(id);
      await partner.share(id, actor.helper, false, 1);
      await expect(
        partner.share(id, actor.helper, true, 0),
      ).rejects.toMatchObject({ reason: "conflict" });
      await expect(
        updateDecision(db, stale, id, { expectedVersion: 2, status: "open" }),
      ).rejects.toThrow();
      await expect(
        readDecisionHistory(db, oldHistory, id, { limit: 5 }),
      ).rejects.toThrow();
      expect((await helper.list()).items).toHaveLength(0);
      const history = await partner.history(id);
      expect(history.items).toHaveLength(2);
      expect(history.items[0]).toMatchObject({
        actorName: "helper",
        accessRemoved: true,
        current: { status: "decided" },
      });
      expect(
        await db
          .select()
          .from(t.outboxEvents)
          .where(eq(t.outboxEvents.eventType, "decision.share_changed")),
      ).toHaveLength(2);
      await partner.share(id, actor.helper, true, 2);
      await db
        .update(t.weddingMemberships)
        .set({
          permissionOverrides: [
            { area: "decisions", action: "view", effect: "deny" },
          ],
        })
        .where(eq(t.weddingMemberships.actorId, actor.helper));
      await expect(helper.history(id)).rejects.toThrow();
      await expect(helper.list()).rejects.toMatchObject({ reason: "denied" });
    });
  });
  it("filters current and historical guest links independently, checks planner organization and lead status at commit", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const partner = as(db, weddingId, actor.partner);
      const a = await assignPlanner(db, "decisions", actor.partner, weddingId);
      const b = await assignPlanner(
        db,
        "decisions",
        actor.outsider,
        foreignWeddingId,
      );
      const planner = as(db, weddingId, a.planner);
      const foreign = as(db, weddingId, b.planner);
      const guestGroupId = createUuidV7();
      await db.insert(t.guestGroups).values({
        id: guestGroupId,
        weddingId,
        creatorActorId: actor.partner,
        requestId: randomUUID(),
        requestFingerprint: "a".repeat(64),
        name: "Private guest",
        adults: 1,
        children: 0,
        confirmed: true,
      });
      const { id } = await partner.create({ ...record(), guestGroupId });
      await expect(
        as(db, foreignWeddingId, actor.outsider).create({
          ...record(),
          guestGroupId,
        }),
      ).rejects.toMatchObject({ reason: "denied" });
      await expect(foreign.list()).rejects.toMatchObject({ reason: "denied" });
      await expect(foreign.attention()).rejects.toMatchObject({
        reason: "denied",
      });
      await expect(foreign.detail(id)).rejects.toThrow();
      await expect(foreign.history(id)).rejects.toThrow();
      await expect(foreign.share(id, actor.helper, true)).rejects.toThrow();
      await expect(planner.share(id, actor.helper, true)).rejects.toMatchObject(
        { reason: "denied" },
      );
      await expect(
        planner.categories({ action: "hide", id: "venue", hidden: true }),
      ).rejects.toMatchObject({ reason: "denied" });
      await db
        .update(t.weddingOrganizationStaffAssignments)
        .set({ isLead: true })
        .where(eq(t.weddingOrganizationStaffAssignments.accessId, a.accessId));
      await planner.share(id, actor.helper, true);
      await expect(
        planner.create({ ...record(), guestGroupId }),
      ).rejects.toMatchObject({ reason: "denied" });
      await expect(
        planner.update(id, 1, { guestGroupId: null }),
      ).rejects.toMatchObject({ reason: "denied" });
      const updated = await planner.update(id, 1, { title: "Edited" });
      for (const result of [
        updated,
        await planner.read(id),
        await planner.list(),
        await planner.history(id),
        await planner.detail(id),
        await planner.attention(),
      ]) {
        expect(JSON.stringify(result)).not.toContain(guestGroupId);
        expect(JSON.stringify(result)).not.toContain("guestGroupId");
      }
      expect((await partner.read(id)).guestGroupId).toBe(guestGroupId);
      expect((await partner.detail(id)).linkedGroups).toEqual([
        { id: guestGroupId, name: "Private guest" },
      ]);
      expect((await planner.detail(id)).linkedGroups).toEqual([]);
      const stale = await planner.op(id);
      await db
        .update(t.weddingOrganizationAccesses)
        .set({
          status: "revoked",
          revokedAt: new Date(),
          revokedByActorId: actor.partner,
        })
        .where(eq(t.weddingOrganizationAccesses.id, a.accessId));
      await expect(
        updateDecision(db, stale, id, {
          expectedVersion: 2,
          status: "cancelled",
        }),
      ).rejects.toThrow();
      await expect(planner.history(id)).rejects.toThrow();
      await expect(planner.detail(id)).rejects.toThrow();
      await expect(planner.attention()).rejects.toThrow();
    });
  });
});

describe("Decision categories and consistency", () => {
  it("rejects a stale create after permanent deletion without recreating the category or its events", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { weddingId, actor } = await seed(db);
      const partner = as(db, weddingId, actor.partner);
      const initial = (await partner.list()).catalog;
      const command = { action: "create", name: "Lighting" } as const;
      const created = await partner.categories(command, initial.version);
      const id = created.items.at(-1)!.id;
      await partner.categories({
        action: "trash",
        id,
        confirmName: command.name,
        confirmCount: 0,
      });
      const deleted = await partner.categories({
        action: "delete",
        id,
        confirmName: command.name,
      });
      expect(deleted.items).toEqual(initial.items);
      await expect(
        partner.categories(command, initial.version),
      ).rejects.toMatchObject({ reason: "conflict" });
      expect(deleted.version).not.toBe(initial.version);
      expect((await partner.list()).catalog).toEqual(deleted);
      expect(await db.select().from(t.auditEvents)).toHaveLength(3);
      expect(await db.select().from(t.outboxEvents)).toHaveLength(3);
    });
  });
  it("preserves hidden assignments and restores only still-uncategorized decisions after confirmed trash", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId } = await seed(db);
      const partner = as(db, weddingId, actor.partner);
      const { id } = await partner.create({ ...record(), categoryId: "venue" });
      const order = await partner.categories({
        action: "order",
        ids: ["attire", "venue", "budget"],
      });
      expect(order.items.map((c) => c.id)).toEqual([
        "attire",
        "venue",
        "budget",
      ]);
      await partner.categories({
        action: "rename",
        id: "venue",
        name: "Venue details",
      });
      await partner.categories({ action: "hide", id: "venue", hidden: true });
      await expect(
        partner.categories(
          { action: "hide", id: "venue", hidden: false },
          order.version,
        ),
      ).rejects.toMatchObject({ reason: "conflict" });
      expect(
        await partner.update(id, 1, {
          title: "New title",
          categoryId: "venue",
        }),
      ).toMatchObject({ categoryId: "venue" });
      await expect(
        partner.create({ ...record(), categoryId: "venue" }),
      ).rejects.toMatchObject({ reason: "invalid" });
      await partner.categories({ action: "hide", id: "venue", hidden: false });
      const created = await partner.categories({
        action: "create",
        name: "Lighting",
      });
      const custom = created.items.at(-1)!.id;
      const one = await partner.create({ ...record(), categoryId: custom });
      const two = await partner.create({ ...record(), categoryId: custom });
      const change = {
        action: "trash",
        id: custom,
        confirmName: "Lighting",
        confirmCount: 2,
      } as const;
      await expect(
        partner.categories({ ...change, confirmCount: 1 }),
      ).rejects.toMatchObject({ reason: "conflict" });
      await expect(
        partner.categories({ ...change, confirmName: "old name" }),
      ).rejects.toMatchObject({ reason: "conflict" });
      const trashed = await partner.categories(change);
      expect(trashed.items.at(-1)?.expiresAt).toMatch(/Z$/);
      await expect(
        partner.create({ ...record(), categoryId: custom }),
      ).rejects.toMatchObject({ reason: "invalid" });
      expect(await partner.read(one.id)).toMatchObject({
        categoryId: null,
        version: 2,
      });
      await partner.update(two.id, 2, { categoryId: "venue" });
      await partner.categories({ action: "restore", id: custom });
      expect(await partner.read(one.id)).toMatchObject({
        categoryId: custom,
        version: 3,
      });
      expect(await partner.read(two.id)).toMatchObject({
        categoryId: "venue",
        version: 3,
      });
      await partner.categories({ ...change, confirmCount: 1 });
      await expect(
        partner.categories({
          action: "delete",
          id: custom,
          confirmName: "Incorrect",
        }),
      ).rejects.toMatchObject({ reason: "conflict" });
      await partner.categories({
        action: "delete",
        id: custom,
        confirmName: "Lighting",
      });
      expect(await partner.read(one.id)).toMatchObject({ categoryId: null });
      expect((await partner.history(one.id)).items).toHaveLength(4);
      const another = await partner.categories({
        action: "create",
        name: "Expired",
      });
      const expiring = another.items.at(-1)!.id;
      await partner.categories({
        action: "trash",
        id: expiring,
        confirmName: "Expired",
        confirmCount: 0,
      });
      await db
        .update(t.decisionCategories)
        .set({ expiresAt: new Date(0) })
        .where(eq(t.decisionCategories.id, expiring));
      expect((await partner.list()).catalog.items).toHaveLength(3);
      await expect(
        partner.categories({ action: "restore", id: expiring }),
      ).rejects.toMatchObject({ reason: "invalid" });
      await partner.categories({ action: "create", name: "Another" });
      expect(
        await db
          .select()
          .from(t.decisionCategories)
          .where(eq(t.decisionCategories.id, expiring)),
      ).toHaveLength(0);
    });
  });
  it("enforces wedding-bound foreign keys and rejects malformed outcome data even below the repository", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { actor, weddingId, foreignWeddingId } = await seed(db);
      const partner = as(db, weddingId, actor.partner);
      const other = as(db, foreignWeddingId, actor.outsider);
      const own = await partner.create();
      const foreign = await other.create();
      const category = (
        await other.categories({ action: "create", name: "Foreign category" })
      ).items.at(-1)!;
      const guest = createUuidV7();
      await db.insert(t.guestGroups).values({
        id: guest,
        weddingId: foreignWeddingId,
        creatorActorId: actor.outsider,
        requestId: randomUUID(),
        requestFingerprint: "x".repeat(64),
        name: "Foreign",
        adults: 1,
        children: 0,
        confirmed: true,
      });
      for (const [statement, params] of [
        ["UPDATE decisions SET guest_group_id=$2 WHERE id=$1", [own.id, guest]],
        [
          "UPDATE decisions SET category_id=$2 WHERE id=$1",
          [own.id, category.id],
        ],
        [
          "UPDATE decisions SET restorable_category_id=$2 WHERE id=$1",
          [own.id, category.id],
        ],
        [
          "UPDATE decision_history SET decision_id=$2 WHERE decision_id=$1",
          [own.id, foreign.id],
        ],
        [
          "INSERT INTO decision_shares VALUES ($1,$2,$3,true,1)",
          [weddingId, own.id, actor.outsider],
        ],
        [
          "INSERT INTO decision_shares VALUES ($1,$2,$3,true,1)",
          [weddingId, foreign.id, actor.helper],
        ],
      ] as [string, string[]][])
        await expect(client.query(statement, params)).rejects.toMatchObject({
          code: "23503",
        });
      for (const outcome of [
        { kind: "option", value: "Missing", rationale: null },
        { kind: "custom", value: null, rationale: null },
        { kind: "custom", value: "Choice", rationale: 23 },
      ]) {
        await expect(
          client.query(
            "UPDATE decisions SET status='decided',outcome=$2 WHERE id=$1",
            [own.id, outcome],
          ),
        ).rejects.toMatchObject({ code: "23514" });
      }
    });
  });
  it("serializes retries and edits and rolls back history when outbox insertion fails", async () => {
    await withIsolatedTestSchema(
      config,
      randomUUID(),
      async ({ client, schemaName }) => {
        const db = createTestDatabase(client);
        const { actor, weddingId } = await seed(db);
        const other = new pg.Client({
          connectionString: config.connectionString,
          options: "-c search_path=" + schemaName + ",public",
        });
        await other.connect();
        try {
          const editors = [db, createTestDatabase(other)].map((d) =>
            as(d, weddingId, actor.partner),
          );
          const input = record();
          const [one, two] = await Promise.all(
            editors.map((p) => p.create(input)),
          );
          expect(one).toEqual(two);
          const id = one!.id;
          const partner = editors[0]!;
          await expect(
            partner.create({ ...input, title: "Reused key" }),
          ).rejects.toMatchObject({ reason: "conflict" });
          const results = await Promise.allSettled(
            editors.map((p, i) => p.update(id, 1, { title: "Title " + i })),
          );
          expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(
            1,
          );
          expect(results.find((r) => r.status === "rejected")).toMatchObject({
            reason: { reason: "conflict" },
          });
          await client.query(
            "ALTER TABLE outbox_events ADD CONSTRAINT test_failure CHECK (false) NOT VALID",
          );
          await expect(
            partner.update(id, 2, { status: "cancelled" }),
          ).rejects.toThrow();
          expect((await partner.read(id)).version).toBe(2);
          expect((await partner.history(id)).items).toHaveLength(2);
          expect(await db.select().from(t.auditEvents)).toHaveLength(2);
        } finally {
          await other.end();
        }
      },
    );
  });
});

describe("Decision scope changes", () => {
  it("rejects a write authorized before an access change committed during a lock wait", async () => {
    await withIsolatedTestSchema(
      config,
      randomUUID(),
      async ({ client, schemaName }) => {
        const db = createTestDatabase(client);
        const { weddingId, actor } = await seed(db);
        const partner = as(db, weddingId, actor.partner);
        const id = (await partner.create()).id;
        const writer = new pg.Client({
          connectionString: config.connectionString,
          options: "-c search_path=" + schemaName + ",public",
        });
        await writer.connect();
        try {
          const helper = as(
            createTestDatabase(writer),
            weddingId,
            actor.helper,
          );
          await client.query(
            `UPDATE wedding_memberships SET permission_overrides='[{"area":"decisions","action":"edit","effect":"allow","scope":"explicitly_shared"}]' WHERE actor_id=$1`,
            [actor.helper],
          );
          await partner.share(id, actor.helper, true);
          const {
            rows: [backend],
          } = await writer.query("SELECT pg_backend_pid() AS pid");
          await client.query("BEGIN");
          await client.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text,1003))",
            [weddingId],
          );
          // Keep this decision editable. A scope change elsewhere must still
          // invalidate the operation consumed just before the lock wait.
          await client.query(
            "UPDATE wedding_memberships SET permission_scope_version=permission_scope_version+1 WHERE actor_id=$1",
            [actor.helper],
          );
          const pending = helper
            .update(id, 1, { title: "Stale edit" })
            .catch((error: unknown) => error);
          const deadline = Date.now() + 5000;
          let blocked = false;
          while (!blocked && Date.now() < deadline) {
            const {
              rows: [row],
            } = await client.query(
              "SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked",
              [backend.pid],
            );
            blocked = row.blocked;
            if (!blocked)
              await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await client.query("COMMIT");
          expect(await pending).toMatchObject({ reason: "denied" });
          expect(blocked).toBe(true);
          expect(
            await helper.update(id, 1, { title: "Current edit" }),
          ).toMatchObject({ version: 2 });
        } finally {
          await writer.end();
        }
      },
    );
  });
  it("unsharing overrides workspace View until explicitly restored, including counts, attribution and creation retries", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { weddingId, actor } = await seed(db);
      const helper = as(db, weddingId, actor.helper);
      const partner = as(db, weddingId, actor.partner);
      await db
        .update(t.weddingMemberships)
        .set({
          permissionOverrides: [
            {
              area: "decisions",
              action: "view",
              effect: "allow",
              scope: "workspace",
            },
            {
              area: "decisions",
              action: "edit",
              effect: "allow",
              scope: "explicitly_shared",
            },
          ],
        })
        .where(eq(t.weddingMemberships.actorId, actor.helper));
      const input = { ...record(), categoryId: "venue" };
      const { id } = await helper.create(input);
      const unaffected = await partner.create({
        ...record(),
        categoryId: "venue",
      });
      expect((await helper.list()).items).toHaveLength(2);
      await partner.share(id, actor.helper, true);
      await helper.update(id, 1, { title: "Shared edit" });
      const stale = await helper.view(id);
      const beforeReShare = await helper.view(id);
      const revoked = await partner.share(id, actor.helper, false, 1);
      expect(revoked.members).toMatchObject([
        { access: "none", shared: false, sharedAccess: "edit" },
      ]);
      expect(
        (await decisionShares(db, await partner.view(id), id)).members,
      ).toEqual(revoked.members);
      await partner.update(id, 2, { title: "Private edit" });
      expect(await helper.create(input)).toEqual({ id });
      await expect(helper.read(id)).rejects.toThrow();
      await expect(helper.history(id)).rejects.toThrow();
      await expect(
        helper.update(id, 3, { status: "cancelled" }),
      ).rejects.toThrow();
      await expect(readDecision(db, stale, id)).rejects.toThrow();
      const page = await helper.list();
      expect(page.items.map((row) => row.id)).toEqual([unaffected.id]);
      expect(page.catalog.items.find((c) => c.id === "venue")?.assigned).toBe(
        1,
      );
      expect(
        (await partner.history(id)).items
          .filter((row) => row.actorId === actor.helper)
          .map((row) => row.accessRemoved),
      ).toEqual([true, true]);
      const restored = await partner.share(id, actor.helper, true, 2);
      await expect(readDecision(db, beforeReShare, id)).rejects.toThrow();
      expect(restored.members).toMatchObject([
        { access: "edit", shared: true },
      ]);
      expect((await helper.read(id)).title).toBe("Private edit");
      expect(
        (await helper.history(id)).items.every((row) => !row.accessRemoved),
      ).toBe(true);
      await helper.update(id, 3, { status: "deferred" });
    });
  });
  it.each(["workspace", "assigned"])(
    "allows assigned Edit with %s View to manage custom categories, never an unshared decision",
    async (scope) => {
      await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
        const db = createTestDatabase(client);
        const { weddingId, actor } = await seed(db);
        const helper = as(db, weddingId, actor.helper);
        const partner = as(db, weddingId, actor.partner);
        await db
          .update(t.weddingMemberships)
          .set({
            permissionOverrides: [
              { area: "decisions", action: "view", effect: "allow", scope },
              {
                area: "decisions",
                action: "edit",
                effect: "allow",
                scope: "assigned",
              },
            ],
          })
          .where(eq(t.weddingMemberships.actorId, actor.helper));
        const created = await helper.create();
        const page = await helper.list();
        expect(page).toMatchObject({
          creatable: true,
          editable: true,
          catalog: { canManageSuggested: false },
        });
        expect(page.items).toHaveLength(scope === "assigned" ? 0 : 1);
        const managed = await helper.categories({
          action: "create",
          name: "Lights",
        });
        const id = managed.items.find((item) => item.name === "Lights")!.id;
        await helper.categories({
          action: "trash",
          id,
          confirmName: "Lights",
          confirmCount: 0,
        });
        await helper.categories({ action: "restore", id });
        await expect(
          helper.categories({ action: "rename", id: "venue", name: "Locked" }),
        ).rejects.toMatchObject({ reason: "denied" });
        await expect(
          helper.update(created.id, 1, { categoryId: id }),
        ).rejects.toThrow();
        await partner.update(created.id, 1, { categoryId: id });
        await expect(
          helper.categories({
            action: "trash",
            id,
            confirmName: "Lights",
            confirmCount: scope === "assigned" ? 0 : 1,
          }),
        ).rejects.toMatchObject({ reason: "denied" });
        expect((await partner.read(created.id)).categoryId).toBe(id);
      });
    },
  );
  it("invalidates both cursors on a non-anchor share change and rolls back a failed invalidation", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { weddingId, actor } = await seed(db);
      const helper = as(db, weddingId, actor.helper);
      const partner = as(db, weddingId, actor.partner);
      const anchor = await partner.create({
        ...record(),
        dueDate: "2028-01-01",
      });
      const other = await partner.create();
      await partner.update(anchor.id, 1, { title: "Shared choice" });
      await partner.share(anchor.id, actor.helper, true);
      await partner.share(other.id, actor.helper, true);
      const first = await helper.list(1);
      const history = await helper.history(anchor.id, 1);
      const stale = await helper.view(anchor.id);
      expect(first.next!.id).toBe(anchor.id);
      const partnerScope = (await partner.list(1)).next!.scope;
      await partner.share(other.id, actor.helper, false, 1);
      await expect(
        listDecisions(db, {
          actorId: actor.helper,
          weddingId,
          limit: 1,
          page: first.next!,
        }),
      ).rejects.toMatchObject({ reason: "invalid" });
      await expect(
        readDecisionHistory(db, await helper.view(anchor.id), anchor.id, {
          limit: 1,
          page: history.next!,
        }),
      ).rejects.toMatchObject({ reason: "invalid" });
      await expect(readDecision(db, stale, anchor.id)).rejects.toThrow();
      const currentScope = (await helper.history(anchor.id, 1)).next!.scope;
      expect(currentScope).not.toBe(history.next!.scope);
      expect((await partner.list(1)).next!.scope).toBe(partnerScope);
      const [member] = await db
        .select()
        .from(t.weddingMemberships)
        .where(eq(t.weddingMemberships.actorId, actor.helper));
      const invalidations = await db
        .select()
        .from(t.outboxEvents)
        .where(
          eq(
            t.outboxEvents.eventType,
            "authorization.permission_scope_invalidated",
          ),
        );
      expect(invalidations).toHaveLength(3);
      expect(invalidations.map((row) => row.payload)).toContainEqual({
        change: "permissions_changed",
        effectiveAccess: "reduced",
        membershipId: member!.id,
        permissionScopeVersion: currentScope,
        scope: "wedding",
        scopeId: weddingId,
      });
      expect(await db.select().from(t.auditEvents)).toHaveLength(3);
      await client.query(
        "ALTER TABLE outbox_events ADD CONSTRAINT invalidation_failure CHECK (event_type <> 'authorization.permission_scope_invalidated') NOT VALID",
      );
      await expect(
        partner.share(other.id, actor.helper, true, 2),
      ).rejects.toThrow();
      expect((await helper.history(anchor.id, 1)).next!.scope).toBe(
        currentScope,
      );
      await expect(helper.read(other.id)).rejects.toThrow();
      expect(
        await db
          .select()
          .from(t.outboxEvents)
          .where(eq(t.outboxEvents.eventType, "decision.share_changed")),
      ).toHaveLength(3);
    });
  });
  it("distinguishes never-shared creation from actual access removal", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { weddingId, actor } = await seed(db);
      const helper = as(db, weddingId, actor.helper);
      const partner = as(db, weddingId, actor.partner);
      await db
        .update(t.weddingMemberships)
        .set({
          permissionOverrides: [
            {
              area: "decisions",
              action: "edit",
              effect: "allow",
              scope: "explicitly_shared",
            },
          ],
        })
        .where(eq(t.weddingMemberships.actorId, actor.helper));
      const { id } = await helper.create();
      const entry = async () => (await partner.history(id)).items[0]!;
      const retained = { accessRemoved: false, accessExpired: false };
      expect(await entry()).toMatchObject(retained);
      await partner.share(id, actor.helper, true);
      expect(await entry()).toMatchObject(retained);
      await partner.share(id, actor.helper, false, 1);
      expect(await entry()).toMatchObject({
        accessRemoved: true,
        accessExpired: false,
      });
    });
  });
  it("distinguishes expired access from unsharing and clears expiry on restoration", async () => {
    await withIsolatedTestSchema(config, randomUUID(), async ({ client }) => {
      const db = createTestDatabase(client);
      const { weddingId, actor } = await seed(db);
      const helper = as(db, weddingId, actor.helper);
      const partner = as(db, weddingId, actor.partner);
      await db
        .update(t.weddingMemberships)
        .set({
          permissionOverrides: [
            {
              area: "decisions",
              action: "edit",
              effect: "allow",
              scope: "explicitly_shared",
            },
          ],
        })
        .where(eq(t.weddingMemberships.actorId, actor.helper));
      const { id } = await partner.create();
      const neverShared = await helper.create();
      await partner.share(id, actor.helper, true);
      await helper.update(id, 1, { title: "Shared edit" });
      const expiry = (accessExpiresAt: Date) =>
        db
          .update(t.weddingMemberships)
          .set({ accessExpiresAt })
          .where(eq(t.weddingMemberships.actorId, actor.helper));
      await expiry(new Date(0));
      await expect(helper.history(id)).rejects.toThrow();
      expect((await partner.history(id)).items[0]).toMatchObject({
        actorName: "helper",
        accessExpired: true,
        accessRemoved: false,
        current: { title: "Shared edit" },
      });
      expect((await partner.history(neverShared.id)).items[0]).toMatchObject({
        accessExpired: false,
        accessRemoved: false,
      });
      await expiry(new Date(Date.now() + 86400000));
      expect((await helper.history(id)).items[0]).toMatchObject({
        actorName: "helper",
        accessExpired: false,
        accessRemoved: false,
      });
      await partner.share(id, actor.helper, false, 1);
      expect((await partner.history(id)).items[0]).toMatchObject({
        actorName: "helper",
        accessExpired: false,
        accessRemoved: true,
      });
    });
  });
});
