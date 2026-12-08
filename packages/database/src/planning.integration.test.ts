import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import pg from "pg";
import { describe, expect, it } from "vitest";

import {
  authorizeCoupleWeddingCreation,
  authorizeWeddingServerOperation,
} from "@vowora/domain";

import { parseTestMigrationConfig } from "./config.js";
import { createTestDatabase, withIsolatedTestSchema } from "./migrations.js";
import {
  createPlanningRecord,
  listPlanningWorkspace,
  readPlanningTimeline,
  updatePlanningRecord,
} from "./planning.js";
import {
  materializeStarterPlan,
  type StarterEntry,
} from "./planning-templates.js";
import * as tables from "./schema.js";
import { withAuthorizedTenantTransaction } from "./tenant.js";
import { createUuidV7 } from "./uuid.js";
import {
  createCoupleWedding,
  updateWeddingSettings,
  DatabaseWeddingAuthorizationState,
} from "./weddings.js";

const config = parseTestMigrationConfig(process.env);
const { Client } = pg;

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

function createOperation(
  database: TestDatabase,
  actorId: string,
  weddingId: string,
) {
  return authorizeWeddingServerOperation(
    { actorId },
    {
      resource: "new",
      area: "tasks",
      weddingId,
      action: "edit",
      correlationId: randomUUID(),
    },
    new DatabaseWeddingAuthorizationState(database),
  );
}

function updateOperation(
  database: TestDatabase,
  actorId: string,
  weddingId: string,
  recordId: string,
) {
  return authorizeWeddingServerOperation(
    { actorId },
    {
      resource: "existing",
      recordId,
      weddingId,
      action: "edit",
      correlationId: randomUUID(),
    },
    new DatabaseWeddingAuthorizationState(database),
  );
}

describe("task and milestone domain", () => {
  it("creates separate phases, assignments and milestones within one wedding", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-domain-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const taskPhase = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          { kind: "task_phase", name: "Booking", position: 1 },
        );
        const milestonePhase = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          { kind: "milestone_phase", name: "Venue", position: 1 },
        );
        const task = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "  Confirm venue  ",
            description: "Call the venue",
            dueDate: null,
            phaseId: taskPhase.id,
            ownerMembershipId: state.helperMembershipId,
          },
        );
        if (task.recordType !== "task") throw new Error("Expected task");
        const milestone = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "milestone",
            title: "Venue confirmed",
            description: null,
            plannedDate: "2027-03-01",
            phaseId: milestonePhase.id,
          },
        );
        expect(task).toMatchObject({
          title: "Confirm venue",
          status: "not_started",
          owner: { membershipId: state.helperMembershipId },
        });
        expect(milestone).toMatchObject({
          plannedDate: "2027-03-01",
          status: "not_started",
        });
        const partnerView = await listPlanningWorkspace(database, {
          actorId: state.actor.partner,
          weddingId: state.weddingId,
        });
        expect(partnerView).toMatchObject({ canEdit: true });
        expect(partnerView.tasks).toHaveLength(1);
        expect(partnerView.milestones).toHaveLength(1);
        const helperView = await listPlanningWorkspace(database, {
          actorId: state.actor.helper,
          weddingId: state.weddingId,
        });
        expect(helperView.canEdit).toBe(false);
        expect(helperView.tasks).toMatchObject([
          { id: task.id, editable: false },
        ]);
        expect(helperView.milestones).toHaveLength(0);
      },
    );
  });

  it("records completion and reopen as distinct optimistic changes", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-state-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const task = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Confirm",
            description: null,
            dueDate: "2027-03-01",
            phaseId: null,
            ownerMembershipId: state.helperMembershipId,
          },
        );
        if (task.recordType !== "task") throw new Error("Expected task");
        const complete = await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            task.id,
          ),
          task.id,
          {
            kind: "task",
            expectedVersion: 1,
            title: task.title,
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
            status: "complete",
            blockedReason: null,
            lifecycle: "active",
          },
          new Date("2026-11-22T10:00:00Z"),
        );
        expect(complete).toMatchObject({
          status: "complete",
          version: 2,
          completedAt: "2026-11-22T10:00:00.000Z",
        });
        await expect(
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.partner,
              state.weddingId,
              task.id,
            ),
            task.id,
            {
              kind: "task",
              expectedVersion: 1,
              title: task.title,
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: null,
              status: "in_progress",
              blockedReason: null,
              lifecycle: "active",
            },
          ),
        ).rejects.toMatchObject({ reason: "conflict" });
        const reopened = await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            task.id,
          ),
          task.id,
          {
            kind: "task",
            expectedVersion: 2,
            title: task.title,
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
            status: "in_progress",
            blockedReason: null,
            lifecycle: "active",
          },
        );
        expect(reopened).toMatchObject({
          status: "in_progress",
          version: 3,
          completedAt: null,
        });
        const events = await database
          .select({ type: tables.auditEvents.eventType })
          .from(tables.auditEvents);
        expect(events.map((event) => event.type)).toEqual(
          expect.arrayContaining([
            "planning.task_completed",
            "planning.task_reopened",
            "planning.task_assignment_changed",
            "planning.task_due_date_changed",
          ]),
        );
      },
    );
  });

  it("allows a blocked task without a reason and rejects a reason on other statuses", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-blocked-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const task = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Await confirmation",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
          },
        );
        if (task.recordType !== "task") throw new Error("Expected task");
        await expect(
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.partner,
              state.weddingId,
              task.id,
            ),
            task.id,
            {
              kind: "task",
              expectedVersion: 1,
              title: task.title,
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: null,
              status: "blocked",
              blockedReason: null,
              lifecycle: "active",
            },
          ),
        ).resolves.toMatchObject({ status: "blocked", blockedReason: null });
        await expect(
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.partner,
              state.weddingId,
              task.id,
            ),
            task.id,
            {
              kind: "task",
              expectedVersion: 2,
              title: task.title,
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: null,
              status: "in_progress",
              blockedReason: "Waiting",
              lifecycle: "active",
            },
          ),
        ).rejects.toMatchObject({ reason: "invalid" });
      },
    );
  });

  it("denies cross-wedding phases, owners, records and outsider collections", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-tenant-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        await expect(
          createPlanningRecord(
            database,
            await createOperation(
              database,
              state.actor.partner,
              state.weddingId,
            ),
            {
              kind: "task",
              title: "Cross tenant",
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: createUuidV7(),
            },
          ),
        ).rejects.toMatchObject({ reason: "invalid" });
        await expect(
          listPlanningWorkspace(database, {
            actorId: state.actor.outsider,
            weddingId: state.weddingId,
          }),
        ).rejects.toMatchObject({ reason: "access_denied" });
        const foreignTask = await createPlanningRecord(
          database,
          await createOperation(
            database,
            state.actor.outsider,
            state.foreignWeddingId,
          ),
          {
            kind: "task",
            title: "Foreign",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
          },
        );
        await expect(
          updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            foreignTask.id,
          ),
        ).rejects.toThrow();
      },
    );
  });

  it("limits assigned-scope creation to the actor's own task and filters in SQL", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-assigned-scope-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        await database
          .update(tables.weddingMemberships)
          .set({
            role: "coordinator",
            permissionOverrides: [
              {
                area: "tasks",
                action: "view",
                effect: "allow",
                scope: "assigned",
              },
              {
                area: "tasks",
                action: "edit",
                effect: "allow",
                scope: "assigned",
              },
            ],
            permissionScopeVersion: 2,
          })
          .where(eq(tables.weddingMemberships.id, state.helperMembershipId));
        await expect(
          createPlanningRecord(
            database,
            await createOperation(
              database,
              state.actor.helper,
              state.weddingId,
            ),
            {
              kind: "task",
              title: "Unassigned escape",
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: null,
            },
          ),
        ).rejects.toMatchObject({ reason: "access_denied" });
        await expect(
          createPlanningRecord(
            database,
            await createOperation(
              database,
              state.actor.helper,
              state.weddingId,
            ),
            { kind: "milestone_phase", name: "Escape", position: 0 },
          ),
        ).rejects.toMatchObject({ reason: "access_denied" });
        const assignedPhase = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          { kind: "task_phase", name: "Assigned work", position: 0 },
        );
        const assigned = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Existing assigned task",
            description: null,
            dueDate: null,
            phaseId: assignedPhase.id,
            ownerMembershipId: state.helperMembershipId,
          },
        );
        if (assigned.recordType !== "task") throw new Error("Expected task");
        await expect(
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.helper,
              state.weddingId,
              assigned.id,
            ),
            assigned.id,
            {
              kind: "task",
              expectedVersion: 1,
              title: assigned.title,
              description: null,
              dueDate: null,
              phaseId: assignedPhase.id,
              ownerMembershipId: state.helperMembershipId,
              status: "in_progress",
              blockedReason: null,
              lifecycle: "active",
            },
          ),
        ).resolves.toMatchObject({ status: "in_progress", version: 2 });
        const hiddenPrerequisite = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Partner-only prerequisite",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
          },
        );
        if (hiddenPrerequisite.recordType !== "task")
          throw new Error("Expected task");
        await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            assigned.id,
          ),
          assigned.id,
          {
            kind: "task",
            expectedVersion: 2,
            title: assigned.title,
            description: null,
            dueDate: null,
            phaseId: assignedPhase.id,
            ownerMembershipId: state.helperMembershipId,
            prerequisiteTaskIds: [hiddenPrerequisite.id],
            status: "in_progress",
            blockedReason: null,
            lifecycle: "active",
          },
        );
        const scopedUpdate = await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.helper,
            state.weddingId,
            assigned.id,
          ),
          assigned.id,
          {
            kind: "task",
            expectedVersion: 3,
            title: assigned.title,
            description: null,
            dueDate: null,
            phaseId: assignedPhase.id,
            ownerMembershipId: state.helperMembershipId,
            status: "blocked",
            blockedReason: null,
            lifecycle: "active",
          },
        );
        if (scopedUpdate.recordType !== "task")
          throw new Error("Expected task");
        expect(scopedUpdate.prerequisites).toEqual([]);
        expect(JSON.stringify(scopedUpdate.activity)).not.toContain(
          hiddenPrerequisite.id,
        );
        expect(
          await database
            .select()
            .from(tables.planningTaskDependencies)
            .where(eq(tables.planningTaskDependencies.taskId, assigned.id)),
        ).toHaveLength(1);
        await expect(
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.helper,
              state.weddingId,
              assigned.id,
            ),
            assigned.id,
            {
              kind: "task",
              expectedVersion: 4,
              title: assigned.title,
              description: null,
              dueDate: null,
              phaseId: assignedPhase.id,
              ownerMembershipId: state.helperMembershipId,
              prerequisiteTaskIds: [],
              status: "blocked",
              blockedReason: null,
              lifecycle: "active",
            },
          ),
        ).rejects.toMatchObject({ reason: "access_denied" });
        const own = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.helper, state.weddingId),
          {
            kind: "task",
            title: "My task",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: state.helperMembershipId,
          },
        );
        if (own.recordType !== "task") throw new Error("Expected task");
        await expect(
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.helper,
              state.weddingId,
              own.id,
            ),
            own.id,
            {
              kind: "task",
              expectedVersion: 1,
              title: own.title,
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: null,
              status: "not_started",
              blockedReason: null,
              lifecycle: "active",
            },
          ),
        ).rejects.toMatchObject({ reason: "access_denied" });
        await createPlanningRecord(
          database,
          await createOperation(database, state.actor.helper, state.weddingId),
          {
            kind: "task",
            title: "My second task",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: state.helperMembershipId,
          },
        );
        const view = await listPlanningWorkspace(database, {
          actorId: state.actor.helper,
          weddingId: state.weddingId,
          limit: 1,
        });
        expect(view.canEdit).toBe(false);
        expect(view.tasks).toHaveLength(1);
        expect(view.page.nextTaskCursor).not.toBeNull();
        expect(view.milestones).toEqual([]);
      },
    );
  });

  it("trashes and restores custom phases with only still-unassigned milestones", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-phase-lifecycle-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const phase = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          { kind: "milestone_phase", name: "Venue", position: 1 },
        );
        const milestone = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "milestone",
            title: "Venue booked",
            description: null,
            plannedDate: "2027-03-01",
            phaseId: phase.id,
          },
        );
        await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            phase.id,
          ),
          phase.id,
          {
            kind: "milestone_phase",
            expectedVersion: 1,
            name: "Venue planning",
            position: 2,
            hidden: false,
            confirmedAssignmentCount: 1,
            lifecycle: "trashed",
          },
        );
        expect(
          await database.query.planningMilestones.findFirst({
            where: eq(tables.planningMilestones.id, milestone.id),
          }),
        ).toMatchObject({
          phaseId: null,
          restorablePhaseId: phase.id,
          version: 2,
        });
        await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            phase.id,
          ),
          phase.id,
          {
            kind: "milestone_phase",
            expectedVersion: 2,
            name: "Venue planning",
            position: 2,
            hidden: false,
            lifecycle: "active",
          },
        );
        expect(
          await database.query.planningMilestones.findFirst({
            where: eq(tables.planningMilestones.id, milestone.id),
          }),
        ).toMatchObject({
          phaseId: phase.id,
          restorablePhaseId: null,
          version: 3,
        });
        const events = await database
          .select({ type: tables.auditEvents.eventType })
          .from(tables.auditEvents);
        expect(events.map((event) => event.type)).toEqual(
          expect.arrayContaining([
            "planning.milestone_phase_renamed",
            "planning.milestone_phase_reordered",
            "planning.milestone_phase_trashed",
            "planning.milestone_phase_restored",
          ]),
        );
      },
    );
  });

  it("coordinates phase trash and restore with milestones trashed in either order", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-phase-trashed-milestones-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const phase = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          { kind: "milestone_phase", name: "Venue", position: 1 },
        );
        const beforePhaseTrash = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "milestone",
            title: "Trashed before phase",
            description: null,
            plannedDate: "2027-03-01",
            phaseId: phase.id,
          },
        );
        const afterPhaseTrash = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "milestone",
            title: "Trashed after phase",
            description: null,
            plannedDate: "2027-03-02",
            phaseId: phase.id,
          },
        );
        if (
          beforePhaseTrash.recordType !== "milestone" ||
          afterPhaseTrash.recordType !== "milestone"
        )
          throw new Error("Expected milestones");

        await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            beforePhaseTrash.id,
          ),
          beforePhaseTrash.id,
          {
            kind: "milestone",
            expectedVersion: 1,
            title: beforePhaseTrash.title,
            description: beforePhaseTrash.description,
            plannedDate: beforePhaseTrash.plannedDate,
            phaseId: phase.id,
            status: "not_started",
            lifecycle: "trashed",
          },
        );
        await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            phase.id,
          ),
          phase.id,
          {
            kind: "milestone_phase",
            expectedVersion: 1,
            name: "Venue",
            position: 1,
            hidden: false,
            confirmedAssignmentCount: 2,
            lifecycle: "trashed",
          },
        );
        expect(
          await database.query.planningMilestones.findFirst({
            where: eq(tables.planningMilestones.id, beforePhaseTrash.id),
          }),
        ).toMatchObject({
          lifecycle: "trashed",
          phaseId: null,
          restorablePhaseId: phase.id,
          version: 3,
        });

        await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            afterPhaseTrash.id,
          ),
          afterPhaseTrash.id,
          {
            kind: "milestone",
            expectedVersion: 2,
            title: afterPhaseTrash.title,
            description: afterPhaseTrash.description,
            plannedDate: afterPhaseTrash.plannedDate,
            phaseId: null,
            status: "not_started",
            lifecycle: "trashed",
          },
        );
        await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            phase.id,
          ),
          phase.id,
          {
            kind: "milestone_phase",
            expectedVersion: 2,
            name: "Venue",
            position: 1,
            hidden: false,
            lifecycle: "active",
          },
        );
        for (const milestoneId of [beforePhaseTrash.id, afterPhaseTrash.id]) {
          expect(
            await database.query.planningMilestones.findFirst({
              where: eq(tables.planningMilestones.id, milestoneId),
            }),
          ).toMatchObject({
            lifecycle: "trashed",
            phaseId: phase.id,
            restorablePhaseId: null,
            version: 4,
          });
        }
      },
    );
  });

  it("keeps trashed milestone contents immutable and restores the prior state", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-milestone-trash-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const milestone = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "milestone",
            title: "Venue confirmed",
            description: "Keep this state",
            plannedDate: "2027-03-01",
            phaseId: null,
          },
        );
        if (milestone.recordType !== "milestone")
          throw new Error("Expected milestone");
        const inProgress = await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            milestone.id,
          ),
          milestone.id,
          {
            kind: "milestone",
            expectedVersion: 1,
            title: milestone.title,
            description: milestone.description,
            plannedDate: milestone.plannedDate,
            phaseId: null,
            status: "in_progress",
            lifecycle: "active",
          },
        );
        if (inProgress.recordType !== "milestone")
          throw new Error("Expected milestone");
        const trashed = await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            milestone.id,
          ),
          milestone.id,
          {
            kind: "milestone",
            expectedVersion: 2,
            title: inProgress.title,
            description: inProgress.description,
            plannedDate: inProgress.plannedDate,
            phaseId: null,
            status: "in_progress",
            lifecycle: "trashed",
          },
        );
        expect(trashed).toMatchObject({
          lifecycle: "trashed",
          status: "in_progress",
          version: 3,
        });
        await expect(
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.partner,
              state.weddingId,
              milestone.id,
            ),
            milestone.id,
            {
              kind: "milestone",
              expectedVersion: 3,
              title: "Changed in trash",
              description: inProgress.description,
              plannedDate: inProgress.plannedDate,
              phaseId: null,
              status: "complete",
              lifecycle: "trashed",
            },
          ),
        ).rejects.toMatchObject({ reason: "invalid" });
        const restored = await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            milestone.id,
          ),
          milestone.id,
          {
            kind: "milestone",
            expectedVersion: 3,
            title: inProgress.title,
            description: inProgress.description,
            plannedDate: inProgress.plannedDate,
            phaseId: null,
            status: "in_progress",
            lifecycle: "active",
          },
        );
        expect(restored).toMatchObject({
          title: "Venue confirmed",
          description: "Keep this state",
          status: "in_progress",
          lifecycle: "active",
          version: 4,
        });
        await expect(
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.partner,
              state.weddingId,
              milestone.id,
            ),
            milestone.id,
            {
              kind: "milestone",
              expectedVersion: 3,
              title: inProgress.title,
              description: inProgress.description,
              plannedDate: inProgress.plannedDate,
              phaseId: null,
              status: "in_progress",
              lifecycle: "active",
            },
          ),
        ).rejects.toMatchObject({ reason: "conflict" });
      },
    );
  });

  it("serializes phase trash against a stale concurrent milestone edit", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-phase-race-${randomUUID()}`,
      async ({ client, schemaName }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const phase = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          { kind: "milestone_phase", name: "Venue", position: 1 },
        );
        const milestone = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "milestone",
            title: "Venue confirmed",
            description: null,
            plannedDate: "2027-03-01",
            phaseId: phase.id,
          },
        );
        const connection = {
          connectionString: config.connectionString,
          options: `-c search_path=${schemaName},public`,
        };
        const phaseWriter = new Client(connection);
        const staleWriter = new Client(connection);
        await phaseWriter.connect();
        await staleWriter.connect();
        try {
          await phaseWriter.query("BEGIN");
          await staleWriter.query("BEGIN");
          await phaseWriter.query(
            `UPDATE milestone_phases
                SET status = 'trashed', trashed_at = now(), version = 2,
                    updated_at = now()
              WHERE id = $1 AND version = 1`,
            [phase.id],
          );
          const staleEdit = staleWriter.query(
            `UPDATE planning_milestones
                SET title = 'Stale edit', version = 2, updated_at = now()
              WHERE id = $1 AND version = 1`,
            [milestone.id],
          );
          await phaseWriter.query("COMMIT");
          expect((await staleEdit).rowCount).toBe(0);
          await staleWriter.query("COMMIT");
        } finally {
          await phaseWriter.query("ROLLBACK").catch(() => undefined);
          await staleWriter.query("ROLLBACK").catch(() => undefined);
          await phaseWriter.end();
          await staleWriter.end();
        }
        expect(
          await database.query.planningMilestones.findFirst({
            where: eq(tables.planningMilestones.id, milestone.id),
          }),
        ).toMatchObject({
          title: "Venue confirmed",
          phaseId: null,
          restorablePhaseId: phase.id,
          version: 2,
        });
      },
    );
  });

  it("persists checklist, collaborator, reminder and non-blocking prerequisite context", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-interactions-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const prerequisite = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Choose venue",
            description: null,
            dueDate: "2027-03-01",
            phaseId: null,
            ownerMembershipId: null,
          },
        );
        if (prerequisite.recordType !== "task")
          throw new Error("Expected task");
        await expect(
          createPlanningRecord(
            database,
            await createOperation(
              database,
              state.actor.partner,
              state.weddingId,
            ),
            {
              kind: "task",
              title: "Reject caller-owned checklist identity",
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: null,
              checklist: [
                {
                  id: createUuidV7(),
                  label: "Invalid identity",
                  completed: false,
                },
              ],
            },
          ),
        ).rejects.toMatchObject({ reason: "invalid" });
        const dependent = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Finalize invitations",
            description: null,
            dueDate: "2027-03-01",
            reminderDate: "2027-02-25",
            phaseId: null,
            ownerMembershipId: null,
            collaboratorMembershipIds: [state.helperMembershipId],
            prerequisiteTaskIds: [prerequisite.id],
            checklist: [
              { id: null, label: "Proofread", completed: false },
              { id: null, label: "Approve", completed: true },
            ],
          },
          new Date("2027-03-02T10:00:00Z"),
        );
        if (dependent.recordType !== "task") throw new Error("Expected task");
        expect(dependent).toMatchObject({
          reminderDate: "2027-02-25",
          overdue: true,
          checklistProgress: { completed: 1, total: 2 },
          collaborators: [{ membershipId: state.helperMembershipId }],
          prerequisites: [
            { taskId: prerequisite.id, unresolved: true, overdue: true },
          ],
        });
        expect(dependent.activity.map((item) => item.eventType)).toContain(
          "planning.task_reminder_scheduled",
        );
        await expect(
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.partner,
              state.weddingId,
              dependent.id,
            ),
            dependent.id,
            {
              kind: "task",
              expectedVersion: 1,
              title: dependent.title,
              description: null,
              dueDate: dependent.dueDate,
              reminderDate: dependent.reminderDate,
              phaseId: null,
              ownerMembershipId: null,
              collaboratorMembershipIds: [state.helperMembershipId],
              prerequisiteTaskIds: [prerequisite.id],
              checklist: dependent.checklist.map((item) => ({
                id: item.id,
                label: item.label,
                completed: item.completed,
              })),
              confirmIncompleteChecklist: false,
              status: "complete",
              blockedReason: null,
              lifecycle: "active",
            },
          ),
        ).rejects.toMatchObject({ reason: "confirmation_required" });
        const completed = await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            dependent.id,
          ),
          dependent.id,
          {
            kind: "task",
            expectedVersion: 1,
            title: dependent.title,
            description: null,
            dueDate: dependent.dueDate,
            reminderDate: dependent.reminderDate,
            phaseId: null,
            ownerMembershipId: null,
            collaboratorMembershipIds: [state.helperMembershipId],
            prerequisiteTaskIds: [prerequisite.id],
            checklist: dependent.checklist.map((item) => ({
              id: item.id,
              label: item.label,
              completed: item.completed,
            })),
            confirmIncompleteChecklist: true,
            status: "complete",
            blockedReason: null,
            lifecycle: "active",
          },
        );
        if (completed.recordType !== "task") throw new Error("Expected task");
        expect(completed).toMatchObject({
          status: "complete",
          overdue: false,
          checklistProgress: { completed: 1, total: 2 },
        });
        expect(completed.activity.map((item) => item.eventType)).toEqual(
          expect.arrayContaining(["planning.task_completed"]),
        );
        const reopened = await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            dependent.id,
          ),
          dependent.id,
          {
            kind: "task",
            expectedVersion: 2,
            title: dependent.title,
            description: null,
            dueDate: dependent.dueDate,
            reminderDate: null,
            phaseId: null,
            ownerMembershipId: null,
            status: "in_progress",
            blockedReason: null,
            lifecycle: "active",
          },
        );
        if (reopened.recordType !== "task") throw new Error("Expected task");
        expect(reopened.reminderDate).toBeNull();
        expect(reopened.activity.map((item) => item.eventType)).toContain(
          "planning.task_reminder_cancelled",
        );

        const allChecked = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Submit stationery order",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
            checklist: [
              { id: null, label: "Approve final proof", completed: false },
            ],
          },
        );
        if (allChecked.recordType !== "task") throw new Error("Expected task");
        await expect(
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.partner,
              state.weddingId,
              allChecked.id,
            ),
            allChecked.id,
            {
              kind: "task",
              expectedVersion: 1,
              title: allChecked.title,
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: null,
              checklist: allChecked.checklist.map((item) => ({
                id: item.id,
                label: item.label,
                completed: true,
              })),
              status: "complete",
              blockedReason: null,
              lifecycle: "active",
            },
          ),
        ).resolves.toMatchObject({
          status: "complete",
          checklistProgress: { completed: 1, total: 1 },
        });

        const archived = await updatePlanningRecord(
          database,
          await updateOperation(
            database,
            state.actor.partner,
            state.weddingId,
            dependent.id,
          ),
          dependent.id,
          {
            kind: "task",
            expectedVersion: 3,
            title: reopened.title,
            description: null,
            dueDate: reopened.dueDate,
            phaseId: null,
            ownerMembershipId: null,
            status: reopened.status,
            blockedReason: null,
            lifecycle: "archived",
          },
        );
        if (archived.recordType !== "task") throw new Error("Expected task");
        expect(archived.lifecycle).toBe("archived");
        await expect(
          database
            .delete(tables.planningTaskChecklistItems)
            .where(eq(tables.planningTaskChecklistItems.taskId, dependent.id)),
        ).rejects.toMatchObject({ cause: { code: "23514" } });
      },
    );
  });

  it("caps activity history independently per task with stable ordering", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-activity-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const quiet = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Quiet task",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
          },
        );
        const noisy = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Noisy task",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
          },
        );
        if (quiet.recordType !== "task" || noisy.recordType !== "task")
          throw new Error("Expected tasks");
        const occurredAt = new Date("2028-01-01T00:00:00.000Z");
        const eventIds = Array.from({ length: 200 }, () => createUuidV7());
        await database.insert(tables.auditEvents).values(
          eventIds.map((eventId, sequence) => ({
            eventId,
            eventType: "planning.task_test_activity",
            schemaVersion: 1,
            occurredAt,
            actorId: state.actor.partner,
            weddingId: state.weddingId,
            organizationId: null,
            correlationId: randomUUID(),
            subjectType: "planning_task",
            subjectId: noisy.id,
            metadata: { sequence },
          })),
        );
        await database.insert(tables.auditEvents).values([
          {
            eventId: createUuidV7(),
            eventType: "planning.task_foreign_wedding_contaminant",
            schemaVersion: 1,
            occurredAt: new Date("2029-01-01T00:00:00.000Z"),
            actorId: state.actor.partner,
            weddingId: state.foreignWeddingId,
            organizationId: null,
            correlationId: randomUUID(),
            subjectType: "planning_task",
            subjectId: noisy.id,
            metadata: {},
          },
          {
            eventId: createUuidV7(),
            eventType: "planning.task_wrong_subject_contaminant",
            schemaVersion: 1,
            occurredAt: new Date("2029-01-01T00:00:00.000Z"),
            actorId: state.actor.partner,
            weddingId: state.weddingId,
            organizationId: null,
            correlationId: randomUUID(),
            subjectType: "not_a_planning_task",
            subjectId: noisy.id,
            metadata: {},
          },
        ]);

        const workspace = await listPlanningWorkspace(database, {
          actorId: state.actor.partner,
          weddingId: state.weddingId,
        });
        const quietView = workspace.tasks.find((task) => task.id === quiet.id);
        const noisyView = workspace.tasks.find((task) => task.id === noisy.id);
        expect(quietView?.activity.map((event) => event.eventType)).toContain(
          "planning.task_created",
        );
        expect(noisyView?.activity).toHaveLength(100);
        expect(noisyView?.activity.map((event) => event.eventType)).not.toEqual(
          expect.arrayContaining([
            "planning.task_foreign_wedding_contaminant",
            "planning.task_wrong_subject_contaminant",
          ]),
        );
        expect(
          noisyView?.activity.map((event) => event.metadata.sequence),
        ).toEqual(
          eventIds
            .map((eventId, sequence) => ({ eventId, sequence }))
            .sort((left, right) => right.eventId.localeCompare(left.eventId))
            .slice(0, 100)
            .map(({ sequence }) => sequence),
        );
      },
    );
  });

  it("rejects self, cross-wedding and circular prerequisite graphs", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-dependencies-${randomUUID()}`,
      async ({ client }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const first = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "First",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
          },
        );
        const second = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Second",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
            prerequisiteTaskIds: [first.id],
          },
        );
        const foreign = await createPlanningRecord(
          database,
          await createOperation(
            database,
            state.actor.outsider,
            state.foreignWeddingId,
          ),
          {
            kind: "task",
            title: "Foreign",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
          },
        );
        if (
          first.recordType !== "task" ||
          second.recordType !== "task" ||
          foreign.recordType !== "task"
        )
          throw new Error("Expected tasks");
        const updateFirst = async (prerequisiteTaskIds: string[]) =>
          updatePlanningRecord(
            database,
            await updateOperation(
              database,
              state.actor.partner,
              state.weddingId,
              first.id,
            ),
            first.id,
            {
              kind: "task",
              expectedVersion: 1,
              title: first.title,
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: null,
              prerequisiteTaskIds,
              status: "not_started",
              blockedReason: null,
              lifecycle: "active",
            },
          );
        await expect(updateFirst([first.id])).rejects.toMatchObject({
          reason: "invalid",
        });
        await expect(updateFirst([foreign.id])).rejects.toMatchObject({
          reason: "invalid",
        });
        await expect(updateFirst([second.id])).rejects.toMatchObject({
          reason: "invalid",
        });
        await expect(
          database.insert(tables.planningTaskDependencies).values({
            weddingId: state.weddingId,
            taskId: first.id,
            prerequisiteTaskId: second.id,
          }),
        ).rejects.toMatchObject({ cause: { code: "23514" } });
      },
    );
  });

  it("serializes concurrent opposite dependency updates without creating a cycle", async () => {
    await withIsolatedTestSchema(
      config,
      `planning-dependency-race-${randomUUID()}`,
      async ({ client, schemaName }) => {
        const database = createTestDatabase(client);
        const state = await seed(database);
        const first = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "First concurrent task",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
          },
        );
        const second = await createPlanningRecord(
          database,
          await createOperation(database, state.actor.partner, state.weddingId),
          {
            kind: "task",
            title: "Second concurrent task",
            description: null,
            dueDate: null,
            phaseId: null,
            ownerMembershipId: null,
          },
        );
        if (first.recordType !== "task" || second.recordType !== "task")
          throw new Error("Expected tasks");
        const connection = {
          connectionString: config.connectionString,
          options: `-c search_path=${schemaName},public`,
        };
        const firstClient = new Client(connection);
        const secondClient = new Client(connection);
        await firstClient.connect();
        await secondClient.connect();
        try {
          const firstDatabase = createTestDatabase(firstClient);
          const secondDatabase = createTestDatabase(secondClient);
          const firstOperation = await updateOperation(
            firstDatabase,
            state.actor.partner,
            state.weddingId,
            first.id,
          );
          const secondOperation = await updateOperation(
            secondDatabase,
            state.actor.partner,
            state.weddingId,
            second.id,
          );
          const outcomes = await Promise.allSettled([
            updatePlanningRecord(firstDatabase, firstOperation, first.id, {
              kind: "task",
              expectedVersion: 1,
              title: first.title,
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: null,
              prerequisiteTaskIds: [second.id],
              status: "not_started",
              blockedReason: null,
              lifecycle: "active",
            }),
            updatePlanningRecord(secondDatabase, secondOperation, second.id, {
              kind: "task",
              expectedVersion: 1,
              title: second.title,
              description: null,
              dueDate: null,
              phaseId: null,
              ownerMembershipId: null,
              prerequisiteTaskIds: [first.id],
              status: "not_started",
              blockedReason: null,
              lifecycle: "active",
            }),
          ]);
          expect(
            outcomes.filter((outcome) => outcome.status === "fulfilled"),
          ).toHaveLength(1);
          expect(
            outcomes
              .filter((outcome) => outcome.status === "rejected")
              .map((outcome) => outcome.reason),
          ).toEqual([expect.objectContaining({ reason: "invalid" })]);
        } finally {
          await firstClient.end();
          await secondClient.end();
        }
        expect(
          await database.select().from(tables.planningTaskDependencies),
        ).toHaveLength(1);
      },
    );
  });
});

describe("wedding timeline and template boundaries", () => {
  it("installs all six approved entries at bootstrap with their exact wedding-local dates and topics", async () => {
    await withIsolatedTestSchema(
      config,
      `approved-catalog-${randomUUID()}`,
      async ({ client }) => {
        const db = createTestDatabase(client),
          { actor } = await seed(db);
        const key = randomUUID();
        const create = () =>
          createCoupleWedding(
            db,
            authorizeCoupleWeddingCreation({
              actorId: actor.partner,
              correlationId: randomUUID(),
              creationRequestId: key,
              name: "Catalog",
              timeZone: "Pacific/Auckland",
              weddingDate: "2028-03-01",
            }),
          );
        const { wedding } = await create();
        expect((await create()).replayed).toBe(true);
        const input = { actorId: actor.partner, weddingId: wedding.id };
        const timeline = await readPlanningTimeline(db, input);
        expect(
          timeline.items.map(
            ({ kind, title, date, phase, owner, linkedTasks }) => [
              kind,
              title,
              date,
              phase,
              owner,
              linkedTasks,
            ],
          ),
        ).toEqual([
          ["task", "Shortlist venues", "2027-03-02", null, null, []],
          ["milestone", "Venue confirmed", "2027-06-05", "Venue", null, []],
          ["task", "Draft the guest list", "2027-09-03", null, null, []],
          [
            "milestone",
            "Guest list confirmed",
            "2027-11-02",
            "Guest List",
            null,
            [],
          ],
          ["task", "Prepare invitations", "2027-12-02", null, null, []],
          [
            "milestone",
            "Final arrangements reviewed",
            "2028-02-16",
            "Final Preparations",
            null,
            [],
          ],
        ]);
        const activity = await db
          .select()
          .from(tables.auditEvents)
          .where(eq(tables.auditEvents.weddingId, wedding.id));
        const pending = await db
          .select()
          .from(tables.outboxEvents)
          .where(eq(tables.outboxEvents.weddingId, wedding.id));
        for (const item of timeline.items) {
          const type = "planning." + item.kind + "_created";
          expect(
            activity.filter(
              (event) =>
                event.eventType === type && event.subjectId === item.id,
            ),
          ).toHaveLength(1);
          expect(
            pending.filter(
              (event) =>
                event.eventType === type &&
                (event.payload as { subjectId: string }).subjectId === item.id,
            ),
          ).toHaveLength(1);
        }
        const entry = timeline.items.find(
          (i) => i.title === "Venue confirmed",
        )!;
        await updatePlanningRecord(
          db,
          await updateOperation(db, actor.partner, wedding.id, entry.id),
          entry.id,
          {
            kind: "milestone",
            expectedVersion: entry.version,
            title: "Our chosen venue",
            description: null,
            plannedDate: "2027-04-03",
            phaseId: entry.phaseId,
            status: "in_progress",
            lifecycle: "active",
          },
        );
        expect(
          await createPlanningRecord(
            db,
            await createOperation(db, actor.partner, wedding.id),
            { kind: "apply_starter_plan" },
          ),
        ).toMatchObject({ created: 0 });
        await db.insert(tables.milestonePhases).values(
          Array.from({ length: 50 }, (_, index) => ({
            weddingId: wedding.id,
            name: "Custom phase " + index,
            position: 0,
          })),
        );
        for (const [locale, title, phase] of [
          ["nl", "Bereid de uitnodigingen voor", "Trouwlocatie"],
          ["fr", "Préparer les invitations", "Lieu de réception"],
          ["de", "Einladungen vorbereiten", "Hochzeitslocation"],
        ] as const) {
          const localized = await readPlanningTimeline(db, {
            ...input,
            locale,
          });
          expect(localized.phases.map((p) => p.id)).not.toContain(
            entry.phaseId,
          );
          expect(localized.items).toHaveLength(6);
          expect(localized.items.some((i) => i.title === title)).toBe(true);
          expect(localized.items.find((i) => i.id === entry.id)).toMatchObject({
            title: "Our chosen venue",
            date: "2027-04-03",
            phase,
          });
        }
      },
    );
  });
  it("keeps undated starter tasks, previews draft checkpoints and creates them only when the first date is entered", async () => {
    await withIsolatedTestSchema(
      config,
      `approved-draft-${randomUUID()}`,
      async ({ client }) => {
        const db = createTestDatabase(client),
          { actor } = await seed(db);
        const created = await createCoupleWedding(
          db,
          authorizeCoupleWeddingCreation({
            actorId: actor.partner,
            correlationId: randomUUID(),
            creationRequestId: randomUUID(),
            name: "No date yet",
            timeZone: "Europe/Brussels",
            weddingDate: null,
          }),
        );
        const weddingId = created.wedding.id,
          input = { actorId: actor.partner, weddingId };
        const draft = await readPlanningTimeline(db, {
          ...input,
          locale: "fr",
        });
        expect(draft.items).toHaveLength(3);
        expect(
          draft.items.every((i) => i.kind === "task" && i.date === null),
        ).toBe(true);
        expect(draft.draftMilestones).toEqual([
          "Lieu de réception confirmé",
          "Liste des invités confirmée",
          "Derniers préparatifs vérifiés",
        ]);
        await updateWeddingSettings(
          db,
          await updateOperation(db, actor.partner, weddingId, weddingId),
          {
            expectedVersion: 1,
            name: "Dated",
            weddingDate: "2028-03-01",
            timeZone: "Europe/Brussels",
          },
        );
        const dated = await readPlanningTimeline(db, input);
        expect(dated.items).toHaveLength(6);
        expect(dated.draftMilestones).toEqual([]);
        expect(
          dated.items
            .filter((i) => i.kind === "task")
            .map((i) => i.id)
            .sort(),
        ).toEqual(draft.items.map((i) => i.id).sort());
        expect(
          dated.items
            .filter((i) => i.kind === "task")
            .every((i) => i.date === null && i.suggestion?.date),
        ).toBe(true);
      },
    );
  });
  it("offers explicit application to an existing workspace without adopting similarly named custom records", async () => {
    await withIsolatedTestSchema(
      config,
      `approved-legacy-${randomUUID()}`,
      async ({ client }) => {
        const db = createTestDatabase(client),
          { actor, weddingId } = await seed(db);
        const [custom] = await db
          .insert(tables.planningTasks)
          .values({
            weddingId,
            title: "Shortlist venues",
            dueDate: "2027-03-05",
          })
          .returning();
        await updateWeddingSettings(
          db,
          await updateOperation(db, actor.partner, weddingId, weddingId),
          {
            expectedVersion: 1,
            name: "Existing workspace",
            weddingDate: "2028-03-01",
            timeZone: "Europe/Brussels",
          },
        );
        const input = { actorId: actor.partner, weddingId };
        expect(await readPlanningTimeline(db, input)).toMatchObject({
          canApplyStarter: true,
          items: [{ id: custom!.id }],
        });
        const apply = async () =>
          createPlanningRecord(
            db,
            await createOperation(db, actor.partner, weddingId),
            { kind: "apply_starter_plan" },
          );
        expect(await apply()).toMatchObject({ created: 6 });
        expect(await apply()).toMatchObject({ created: 0 });
        const timeline = await readPlanningTimeline(db, {
          ...input,
          locale: "de",
        });
        expect(timeline.items).toHaveLength(7);
        expect(timeline.items.find((i) => i.id === custom!.id)).toMatchObject({
          title: "Shortlist venues",
          date: "2027-03-05",
          suggestion: null,
        });
      },
    );
  });
  it("materializes dated and draft entries once, retains edits and requires confirmation to move dates", async () => {
    await withIsolatedTestSchema(
      config,
      `starter-${randomUUID()}`,
      async ({ client, schemaName }) => {
        const db = createTestDatabase(client),
          state = await seed(db);
        const { actor, weddingId } = state;
        const entries: StarterEntry[] = [
          {
            kind: "task",
            key: "fixture-task",
            title: "Fixture task",
            offsetDays: -7,
          },
          {
            kind: "milestone",
            key: "fixture-milestone",
            title: "Fixture milestone",
            topic: "Venue",
            offsetDays: -1,
          },
        ];
        const apply = async (target = db) =>
          withAuthorizedTenantTransaction(
            target,
            await createOperation(target, actor.partner, weddingId),
            (call) => materializeStarterPlan(call, new Date(), entries),
          );
        const concurrent = new Client({
          connectionString: config.connectionString,
          options: `-c search_path=${schemaName},public`,
        });
        await concurrent.connect();
        try {
          const secondDb = createTestDatabase(concurrent);
          const results = await Promise.all([apply(), apply(secondDb)]);
          expect(results.flat()).toMatchObject([{ kind: "task", date: null }]);
          expect(results.map((result) => result.length).sort()).toEqual([0, 1]);
        } finally {
          await concurrent.end();
        }
        expect(await apply()).toEqual([]);
        await db
          .update(tables.weddings)
          .set({ weddingDate: "2028-03-01" })
          .where(eq(tables.weddings.id, weddingId));
        const [milestone] = await apply();
        expect(milestone).toMatchObject({
          kind: "milestone",
          date: "2028-02-29",
        });
        expect(await apply()).toEqual([]);
        const original = await readPlanningTimeline(db, {
          actorId: actor.partner,
          weddingId,
        });
        expect(original.phases).toHaveLength(7);
        expect(original.items.find((i) => i.kind === "task")).toMatchObject({
          date: null,
          suggestion: { date: "2028-02-23" },
        });
        const id = milestone!.id;
        const op = () => updateOperation(db, actor.partner, weddingId, id);
        await updatePlanningRecord(db, await op(), id, {
          kind: "milestone",
          expectedVersion: 1,
          title: "Edited",
          description: null,
          plannedDate: "2028-02-20",
          phaseId: null,
          status: "in_progress",
          lifecycle: "active",
        });
        await db
          .update(tables.weddings)
          .set({ weddingDate: "2028-04-01" })
          .where(eq(tables.weddings.id, weddingId));
        expect(await apply()).toEqual([]);
        const timeline = await readPlanningTimeline(db, {
          actorId: actor.partner,
          weddingId,
        });
        expect(timeline.items.find((row) => row.id === id)).toMatchObject({
          date: "2028-02-20",
          title: "Edited",
          suggestion: { custom: true, date: "2028-03-31" },
        });
        await expect(
          updatePlanningRecord(db, await op(), id, {
            kind: "apply_suggested_date",
            expectedVersion: 2,
            expectedWeddingDate: "2028-03-01",
            suggestedDate: "2028-02-29",
          }),
        ).rejects.toMatchObject({ reason: "conflict" });
        await updatePlanningRecord(db, await op(), id, {
          kind: "apply_suggested_date",
          expectedVersion: 2,
          expectedWeddingDate: "2028-04-01",
          suggestedDate: "2028-03-31",
        });
        expect(
          (
            await readPlanningTimeline(db, {
              actorId: actor.partner,
              weddingId,
            })
          ).items.find((row) => row.id === id),
        ).toMatchObject({ date: "2028-03-31", suggestion: { custom: false } });
      },
    );
  });
  it("returns scoped timeline items, counts accessible links and persists one versioned same-day order", async () => {
    await withIsolatedTestSchema(
      config,
      `timeline-${randomUUID()}`,
      async ({ client }) => {
        const db = createTestDatabase(client),
          { actor, weddingId, foreignWeddingId, helperMembershipId } =
            await seed(db);
        const day = "2028-02-29";
        const [task, privateTask] = await db
          .insert(tables.planningTasks)
          .values([
            {
              weddingId,
              title: "Mine",
              ownerMembershipId: helperMembershipId,
              dueDate: day,
            },
            { weddingId, title: "Private to helper", dueDate: day },
          ])
          .returning();
        const [foreign] = await db
          .insert(tables.planningTasks)
          .values({
            weddingId: foreignWeddingId,
            title: "Foreign",
            dueDate: day,
          })
          .returning();
        const [milestone] = await db
          .insert(tables.planningMilestones)
          .values({ weddingId, title: "Milestone", plannedDate: day })
          .returning();
        const op = () =>
          updateOperation(db, actor.partner, weddingId, milestone!.id);
        await expect(
          updatePlanningRecord(db, await op(), milestone!.id, {
            kind: "milestone_task_link",
            taskId: foreign!.id,
            linked: true,
            expectedVersion: 1,
          }),
        ).rejects.toMatchObject({ reason: "invalid" });
        await updatePlanningRecord(db, await op(), milestone!.id, {
          kind: "milestone_task_link",
          taskId: task!.id,
          linked: true,
          expectedVersion: 1,
        });
        const redundant = await updatePlanningRecord(
          db,
          await op(),
          milestone!.id,
          {
            kind: "milestone_task_link",
            taskId: task!.id,
            linked: true,
            expectedVersion: 2,
          },
        );
        expect(redundant.version).toBe(2);
        await updatePlanningRecord(db, await op(), milestone!.id, {
          kind: "milestone_task_link",
          taskId: privateTask!.id,
          linked: false,
          expectedVersion: 2,
        });
        expect(
          await db
            .select()
            .from(tables.auditEvents)
            .where(
              eq(
                tables.auditEvents.eventType,
                "planning.milestone_task_link_changed",
              ),
            ),
        ).toHaveLength(1);
        const ids = [milestone!.id, privateTask!.id, task!.id];
        const order = {
          kind: "order_day" as const,
          day,
          recordIds: ids,
          expectedVersion: 0,
        };
        await expect(
          updatePlanningRecord(db, await op(), milestone!.id, {
            ...order,
            recordIds: [milestone!.id, foreign!.id, task!.id],
          }),
        ).rejects.toMatchObject({ reason: "conflict" });
        await updatePlanningRecord(db, await op(), milestone!.id, order);
        await expect(
          updatePlanningRecord(db, await op(), milestone!.id, order),
        ).rejects.toMatchObject({ reason: "conflict" });
        const timeline = await readPlanningTimeline(
          db,
          { actorId: actor.partner, weddingId },
          new Date("2028-02-28T23:30:00Z"),
        );
        expect(timeline.today).toBe(day);
        expect(timeline.items.map((i) => i.id)).toEqual(ids);
        expect(timeline.items[0]?.linkedTasks).toEqual([
          { id: task!.id, title: "Mine" },
        ]);
        const moveDate = async (date: string, version: number) =>
          updatePlanningRecord(db, await op(), milestone!.id, {
            kind: "milestone",
            expectedVersion: version,
            title: "Milestone",
            description: null,
            plannedDate: date,
            phaseId: null,
            status: "not_started",
            lifecycle: "active",
          });
        await moveDate("2028-03-01", 2);
        await moveDate(day, 3);
        expect(
          (
            await readPlanningTimeline(db, {
              actorId: actor.partner,
              weddingId,
            })
          ).items.map((i) => i.id),
        ).toEqual([privateTask!.id, task!.id, milestone!.id]);
        const scoped = await readPlanningTimeline(db, {
          actorId: actor.helper,
          weddingId,
        });
        expect(scoped.items.map((i) => i.id)).toEqual([task!.id]);
        expect(scoped.dayVersions).toEqual({});
        expect(scoped.trashedMilestones).toEqual([]);
        await expect(
          readPlanningTimeline(db, { actorId: actor.outsider, weddingId }),
        ).rejects.toMatchObject({ reason: "access_denied" });
      },
    );
  });
  it("pages and filters the full authorized timeline in SQL with a stable tie breaker", async () => {
    await withIsolatedTestSchema(
      config,
      `timeline-pages-${randomUUID()}`,
      async ({ client }) => {
        const db = createTestDatabase(client),
          { actor, weddingId, helperMembershipId } = await seed(db);
        const tasks = await db
          .insert(tables.planningTasks)
          .values(
            Array.from({ length: 80 }, (_, i) => ({
              weddingId,
              title: "Task " + String(i).padStart(3, "0"),
              description: "X".repeat(10000),
              dueDate: "2028-10-10",
              ownerMembershipId: i === 79 ? helperMembershipId : null,
            })),
          )
          .returning();
        const [phase] = await db
          .insert(tables.taskPhases)
          .values({ weddingId, name: "Off-page phase" })
          .returning();
        await db
          .update(tables.planningTasks)
          .set({ phaseId: phase!.id })
          .where(eq(tables.planningTasks.id, tasks[79]!.id));
        const input = { actorId: actor.partner, weddingId };
        const first = await readPlanningTimeline(db, input);
        expect(first.items).toHaveLength(25);
        expect(JSON.stringify(first).length).toBeLessThan(275000);
        const second = await readPlanningTimeline(db, {
          ...input,
          after: first.next!,
        });
        expect(first.items.at(-1)?.neighbors?.following).toBe(
          second.items[0]?.id,
        );
        expect(second.items[0]?.neighbors?.previous).toBe(
          first.items.at(-1)?.id,
        );
        const choices = await readPlanningTimeline(db, {
          ...input,
          filters: { section: "task_phases", search: "off-page" },
        });
        expect(choices.options).toEqual([
          { id: phase!.id, name: "Off-page phase" },
        ]);
        const ownerChoices = await readPlanningTimeline(db, {
          ...input,
          filters: { section: "owners", search: "helper" },
        });
        expect(ownerChoices.options.map((o) => o.id)).toEqual([
          helperMembershipId,
        ]);
        const [privatePhase] = await db
          .insert(tables.taskPhases)
          .values({ weddingId, name: "Internal only" })
          .returning();
        await db
          .update(tables.planningTasks)
          .set({ phaseId: privatePhase!.id })
          .where(eq(tables.planningTasks.id, tasks[0]!.id));
        expect(
          (
            await readPlanningTimeline(db, {
              actorId: actor.helper,
              weddingId,
              filters: { section: "task_phases" },
            })
          ).options,
        ).toEqual([{ id: phase!.id, name: "Off-page phase" }]);
        expect(second.items).toHaveLength(25);
        expect(
          new Set([...first.items, ...second.items].map((i) => i.id)).size,
        ).toBe(50);
        expect(
          (
            await readPlanningTimeline(db, {
              ...input,
              filters: {
                search: "Task 079",
                owner: helperMembershipId,
                from: "2028-10-10",
                to: "2028-10-10",
              },
            })
          ).items.map((i) => i.id),
        ).toEqual([tasks[79]!.id]);
        expect(
          (
            await readPlanningTimeline(db, {
              ...input,
              actorId: actor.helper,
              filters: { search: "Task 02" },
            })
          ).items,
        ).toEqual([]);
      },
    );
  });
  it("moves an item in either direction across a same-day page boundary", async () => {
    await withIsolatedTestSchema(
      config,
      `timeline-boundary-${randomUUID()}`,
      async ({ client }) => {
        const db = createTestDatabase(client),
          { actor, weddingId } = await seed(db);
        const input = { actorId: actor.partner, weddingId },
          day = "2028-10-10";
        await db.insert(tables.planningTasks).values(
          Array.from({ length: 26 }, () => ({
            weddingId,
            title: "Shared title",
            dueDate: day,
          })),
        );
        async function boundary() {
          const first = await readPlanningTimeline(db, input);
          const second = await readPlanningTimeline(db, {
            ...input,
            after: first.next!,
          });
          const left = first.items.at(-1)!,
            right = second.items[0]!;
          expect(left.neighbors?.following).toBe(right.id);
          expect(right.neighbors?.previous).toBe(left.id);
          return {
            left: left.id,
            right: right.id,
            version: first.dayVersions[day] ?? 0,
          };
        }
        const initial = await boundary();
        const op = await updateOperation(
          db,
          actor.partner,
          weddingId,
          initial.left,
        );
        await updatePlanningRecord(db, op, initial.left, {
          kind: "move_day_item",
          day,
          expectedVersion: initial.version,
          neighborId: initial.right,
          place: "after",
        });
        const swapped = await boundary();
        expect([swapped.left, swapped.right]).toEqual([
          initial.right,
          initial.left,
        ]);
        await updatePlanningRecord(
          db,
          await updateOperation(db, actor.partner, weddingId, swapped.right),
          swapped.right,
          {
            kind: "move_day_item",
            day,
            expectedVersion: swapped.version,
            neighborId: swapped.left,
            place: "before",
          },
        );
        const restored = await boundary();
        expect([restored.left, restored.right]).toEqual([
          initial.left,
          initial.right,
        ]);
      },
    );
  });
  it.each(["apply-first", "trash-first"])(
    "serializes confirmed phase trash with first-date starter assignment (%s)",
    async (order) => {
      await withIsolatedTestSchema(
        config,
        `phase-confirm-${randomUUID()}`,
        async ({ client, schemaName }) => {
          const db = createTestDatabase(client),
            { actor, weddingId } = await seed(db);
          const [phase] = await db
            .insert(tables.milestonePhases)
            .values({ weddingId, name: "Venue" })
            .returning();
          await createPlanningRecord(
            db,
            await createOperation(db, actor.partner, weddingId),
            { kind: "apply_starter_plan" },
          );
          await db
            .update(tables.weddings)
            .set({ weddingDate: "2028-03-01" })
            .where(eq(tables.weddings.id, weddingId));
          const other = new Client({
            connectionString: config.connectionString,
            options: `-c search_path=${schemaName},public`,
          });
          await other.connect();
          try {
            const second = createTestDatabase(other);
            // Keep the first committed operation's row locks until the other
            // connection has actually blocked on its phase mutation/read.
            const apply = async (target: TestDatabase) =>
              createPlanningRecord(
                target,
                await createOperation(target, actor.partner, weddingId),
                { kind: "apply_starter_plan" },
              );
            const trash = async (target: TestDatabase) =>
              updatePlanningRecord(
                target,
                await updateOperation(
                  target,
                  actor.partner,
                  weddingId,
                  phase!.id,
                ),
                phase!.id,
                {
                  kind: "milestone_phase",
                  expectedVersion: 1,
                  name: "Venue",
                  position: 0,
                  hidden: false,
                  lifecycle: "trashed",
                  confirmedAssignmentCount: 0,
                },
              );
            const otherPid = (await other.query("select pg_backend_pid() pid"))
              .rows[0].pid;
            const first = order === "apply-first" ? apply : trash,
              waiting = order === "apply-first" ? trash : apply;
            let pending: Promise<unknown> | undefined;
            await db.transaction(async (transaction) => {
              await first(transaction);
              pending = waiting(second).then(
                () => null,
                (error: unknown) => error,
              );
              for (let i = 0; i < 200; i++) {
                const wait = await client.query(
                  "SELECT cardinality(pg_blocking_pids($1)) n",
                  [otherPid],
                );
                if (wait.rows[0].n > 0) return;
                await new Promise((resolve) => setTimeout(resolve, 5));
              }
              throw new Error("expected phase contention");
            });
            const error = await pending;
            if (order === "apply-first")
              expect(error).toMatchObject({ reason: "conflict" });
            else expect(error).toBeNull();
            const [result] = await db
              .select()
              .from(tables.planningMilestones)
              .where(eq(tables.planningMilestones.title, "Venue confirmed"));
            expect(result!.phaseId).toBe(
              order === "apply-first" ? phase!.id : null,
            );
          } finally {
            await other.end();
          }
        },
      );
    },
  );
  it.each(["edit-first", "trash-first"])(
    "keeps a consistent phase/milestone lock order for an ordinary title edit (%s)",
    async (order) => {
      await withIsolatedTestSchema(
        config,
        `phase-edit-${randomUUID()}`,
        async ({ client, schemaName }) => {
          const db = createTestDatabase(client),
            { actor, weddingId } = await seed(db);
          const [phase] = await db
            .insert(tables.milestonePhases)
            .values({ weddingId, name: "Venue" })
            .returning();
          const [milestone] = await db
            .insert(tables.planningMilestones)
            .values({
              weddingId,
              phaseId: phase!.id,
              title: "Initial",
              plannedDate: "2028-04-04",
            })
            .returning();
          const other = new Client({
            connectionString: config.connectionString,
            options: `-c search_path=${schemaName},public`,
          });
          await other.connect();
          try {
            const second = createTestDatabase(other),
              pid = (await other.query("select pg_backend_pid() pid")).rows[0]
                .pid;
            const edit = async (target: TestDatabase) =>
              updatePlanningRecord(
                target,
                await updateOperation(
                  target,
                  actor.partner,
                  weddingId,
                  milestone!.id,
                ),
                milestone!.id,
                {
                  kind: "milestone",
                  expectedVersion: 1,
                  title: "Edited",
                  description: null,
                  plannedDate: "2028-04-04",
                  phaseId: phase!.id,
                  status: "not_started",
                  lifecycle: "active",
                },
              );
            const trash = async (target: TestDatabase) =>
              updatePlanningRecord(
                target,
                await updateOperation(
                  target,
                  actor.partner,
                  weddingId,
                  phase!.id,
                ),
                phase!.id,
                {
                  kind: "milestone_phase",
                  expectedVersion: 1,
                  name: "Venue",
                  position: 0,
                  hidden: false,
                  lifecycle: "trashed",
                  confirmedAssignmentCount: 1,
                },
              );
            let pending: Promise<unknown> | undefined;
            await db.transaction(async (tx) => {
              if (order === "edit-first") await edit(tx);
              else
                await client.query(
                  "SELECT id FROM milestone_phases WHERE id=$1 FOR UPDATE",
                  [phase!.id],
                );
              pending = (
                order === "edit-first" ? trash(second) : edit(second)
              ).then(
                () => null,
                (error: unknown) => error,
              );
              for (let i = 0; i < 200; i++) {
                const result = await client.query(
                  "SELECT cardinality(pg_blocking_pids($1)) n",
                  [pid],
                );
                if (result.rows[0].n > 0) break;
                if (i === 199) throw new Error("expected phase contention");
                await new Promise((resolve) => setTimeout(resolve, 5));
              }
              if (order === "trash-first") await trash(tx);
            });
            if (order === "trash-first")
              expect(await pending).toMatchObject({ reason: "conflict" });
            else expect(await pending).toBeNull();
            const [row] = await db
              .select()
              .from(tables.planningMilestones)
              .where(eq(tables.planningMilestones.id, milestone!.id));
            expect(row).toMatchObject({
              phaseId: null,
              title: order === "trash-first" ? "Initial" : "Edited",
            });
          } finally {
            await other.end();
          }
        },
      );
    },
  );
  it("rejects stale assignment counts and hands a confirmed trash generation to lifecycle once", async () => {
    await withIsolatedTestSchema(
      config,
      `deletion-${randomUUID()}`,
      async ({ client }) => {
        const db = createTestDatabase(client),
          { actor, weddingId } = await seed(db);
        const [phase] = await db
          .insert(tables.milestonePhases)
          .values({ weddingId, name: "Phase" })
          .returning();
        const [milestone] = await db
          .insert(tables.planningMilestones)
          .values({
            weddingId,
            title: "Milestone",
            plannedDate: "2028-01-01",
            phaseId: phase!.id,
          })
          .returning();
        const id = phase!.id,
          op = () => updateOperation(db, actor.partner, weddingId, id);
        const trash = {
          kind: "milestone_phase" as const,
          expectedVersion: 1,
          name: "Phase",
          position: 0,
          hidden: false,
          lifecycle: "trashed" as const,
        };
        const now = new Date("2027-01-01T00:00:00Z");
        await expect(
          updatePlanningRecord(
            db,
            await op(),
            id,
            { ...trash, confirmedAssignmentCount: 0 },
            now,
          ),
        ).rejects.toMatchObject({ reason: "conflict" });
        expect(
          (await db.select().from(tables.planningMilestones))[0]?.phaseId,
        ).toBe(id);
        await updatePlanningRecord(
          db,
          await op(),
          id,
          { ...trash, confirmedAssignmentCount: 1 },
          now,
        );
        const request = {
          kind: "request_permanent_deletion" as const,
          target: "milestone_phase" as const,
          confirmed: true as const,
          expectedVersion: 2,
        };
        await expect(
          updatePlanningRecord(
            db,
            await op(),
            id,
            { ...request, target: "milestone" },
            now,
          ),
        ).rejects.toMatchObject({ reason: "conflict" });
        await updatePlanningRecord(db, await op(), id, request, now);
        await updatePlanningRecord(db, await op(), id, request, now);
        expect(
          await db
            .select()
            .from(tables.outboxEvents)
            .where(
              eq(
                tables.outboxEvents.eventType,
                "planning.permanent_deletion_requested",
              ),
            ),
        ).toHaveLength(1);
        expect((await db.select().from(tables.planningMilestones))[0]?.id).toBe(
          milestone!.id,
        );
        await expect(
          updatePlanningRecord(
            db,
            await op(),
            id,
            request,
            new Date("2027-01-31T00:00:00Z"),
          ),
        ).rejects.toMatchObject({ reason: "conflict" });
        await updatePlanningRecord(
          db,
          await op(),
          id,
          { ...trash, expectedVersion: 2, lifecycle: "active" },
          now,
        );
        await expect(
          updatePlanningRecord(db, await op(), id, request, now),
        ).rejects.toMatchObject({ reason: "conflict" });
      },
    );
  });
});
