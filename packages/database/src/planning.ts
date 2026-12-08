import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";

import {
  evaluateWeddingRecordPermission,
  parseWeddingMembership,
  type AuthorizedServerOperation,
} from "@vowora/domain";

import { emitPlanningEvent as emit } from "./planning-events.js";
import {
  milestonePhases,
  auditEvents,
  timelineDayOrders,
  milestoneTaskLinks,
  planningDeletionRequests,
  planningStarterEntries,
  planningMilestones,
  planningTaskChecklistItems,
  planningTaskCollaborators,
  planningTaskDependencies,
  planningTasks,
  taskPhases,
  user,
  weddings,
  weddingMemberships,
} from "./schema.js";
import {
  assertAuthorizedRepositoryCall,
  type AuthorizedTenantTransaction,
  withAuthorizedTenantTransaction,
} from "./tenant.js";
import {
  materializeStarterPlan,
  starterCatalog,
  starterLabel,
  type PlanningLocale,
  suggestedPlanningDate,
} from "./planning-templates.js";
import {
  timelinePage,
  type TimelineFilters,
  type TimelinePosition,
} from "./timeline-page.js";
import { createUuidV7 } from "./uuid.js";
import {
  DatabaseWeddingAuthorizationState,
  type WeddingDatabase,
} from "./weddings.js";

export type PlanningDatabase<HKT extends PgQueryResultHKT = PgQueryResultHKT> =
  WeddingDatabase<HKT>;

export type PlanningTaskStatus =
  "not_started" | "in_progress" | "blocked" | "complete";
export type PlanningMilestoneStatus =
  "not_started" | "in_progress" | "complete";

export class PlanningUnavailableError extends Error {
  constructor(
    readonly reason:
      "access_denied" | "conflict" | "invalid" | "confirmation_required",
  ) {
    super("The planning operation is unavailable");
    this.name = "PlanningUnavailableError";
  }
}

function clean(value: string | null, maximum: number) {
  if (value === null) return null;
  const result = value.trim();
  if (result.length > maximum) throw new PlanningUnavailableError("invalid");
  return result || null;
}

function title(value: string, maximum: number) {
  const result = value.trim();
  if (!result || result.length > maximum)
    throw new PlanningUnavailableError("invalid");
  return result;
}

function taskView(
  row: typeof planningTasks.$inferSelect,
  owner: { id: string; name: string } | null,
  editable: boolean,
  details: TaskDetails = EMPTY_TASK_DETAILS,
  today = weddingLocalDate(new Date(), "UTC"),
) {
  return Object.freeze({
    id: row.id,
    title: row.title,
    description: row.description,
    dueDate: row.dueDate,
    reminderDate: row.reminderDate,
    overdue:
      row.lifecycle === "active" &&
      row.status !== "complete" &&
      row.dueDate !== null &&
      row.dueDate < today,
    phaseId: row.phaseId,
    owner: owner ? { membershipId: owner.id, name: owner.name } : null,
    status: row.status as PlanningTaskStatus,
    blockedReason: row.blockedReason,
    lifecycle: row.lifecycle as "active" | "archived",
    completedAt: row.completedAt?.toISOString() ?? null,
    checklist: details.checklist,
    checklistProgress: {
      completed: details.checklist.filter((item) => item.completed).length,
      total: details.checklist.length,
    },
    collaborators: details.collaborators,
    prerequisites: details.prerequisites.map((item) => ({
      taskId: item.taskId,
      title: item.title,
      status: item.status,
      overdue:
        item.status !== "complete" &&
        item.dueDate !== null &&
        item.dueDate < today,
      unresolved: item.status !== "complete",
      dueDate: undefined,
    })),
    activity: details.activity,
    version: row.version,
    editable,
  });
}

function hideInaccessibleActivityMetadata(details: TaskDetails) {
  return {
    ...details,
    activity: details.activity.map((event) => {
      const metadata = { ...event.metadata };
      delete metadata.prerequisiteTaskIds;
      return { ...event, metadata };
    }),
  } satisfies TaskDetails;
}

type TaskDetails = {
  checklist: Array<{
    id: string;
    label: string;
    completed: boolean;
    position: number;
  }>;
  collaborators: Array<{ membershipId: string; name: string }>;
  prerequisites: Array<{
    taskId: string;
    title: string;
    status: PlanningTaskStatus;
    dueDate: string | null;
    ownerMembershipId: string | null;
  }>;
  activity: Array<{
    eventType: string;
    occurredAt: string;
    actorId: string;
    metadata: Record<string, unknown>;
  }>;
};

const EMPTY_TASK_DETAILS: TaskDetails = Object.freeze({
  checklist: [],
  collaborators: [],
  prerequisites: [],
  activity: [],
});

function weddingLocalDate(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

async function timeZoneForWedding<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  weddingId: string,
) {
  const [row] = await database
    .select({ timeZone: weddings.timeZone })
    .from(weddings)
    .where(eq(weddings.id, weddingId))
    .limit(1);
  if (!row) throw new PlanningUnavailableError("access_denied");
  return row.timeZone;
}

async function loadTaskDetails<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  weddingId: string,
  taskIds: string[],
) {
  const result = new Map<string, TaskDetails>();
  for (const taskId of taskIds)
    result.set(taskId, {
      checklist: [],
      collaborators: [],
      prerequisites: [],
      activity: [],
    });
  if (taskIds.length === 0) return result;
  const taskActivity = database
    .select({
      subjectId: auditEvents.subjectId,
      eventId: auditEvents.eventId,
      eventType: auditEvents.eventType,
      occurredAt: auditEvents.occurredAt,
      actorId: auditEvents.actorId,
      metadata: auditEvents.metadata,
    })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.weddingId, weddingId),
        eq(auditEvents.subjectType, "planning_task"),
        eq(auditEvents.subjectId, planningTasks.id),
      ),
    )
    .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.eventId))
    .limit(100)
    .as("task_activity");
  const [checklist, collaborators, dependencies, activity] = await Promise.all([
    database
      .select()
      .from(planningTaskChecklistItems)
      .where(
        and(
          eq(planningTaskChecklistItems.weddingId, weddingId),
          inArray(planningTaskChecklistItems.taskId, taskIds),
        ),
      )
      .orderBy(
        asc(planningTaskChecklistItems.taskId),
        asc(planningTaskChecklistItems.position),
      ),
    database
      .select({
        taskId: planningTaskCollaborators.taskId,
        membershipId: weddingMemberships.id,
        name: user.name,
      })
      .from(planningTaskCollaborators)
      .innerJoin(
        weddingMemberships,
        eq(weddingMemberships.id, planningTaskCollaborators.membershipId),
      )
      .innerJoin(user, eq(user.id, weddingMemberships.actorId))
      .where(
        and(
          eq(planningTaskCollaborators.weddingId, weddingId),
          inArray(planningTaskCollaborators.taskId, taskIds),
        ),
      )
      .orderBy(asc(planningTaskCollaborators.taskId), asc(user.name)),
    database
      .select({
        taskId: planningTaskDependencies.taskId,
        prerequisiteTaskId: planningTaskDependencies.prerequisiteTaskId,
      })
      .from(planningTaskDependencies)
      .where(
        and(
          eq(planningTaskDependencies.weddingId, weddingId),
          inArray(planningTaskDependencies.taskId, taskIds),
        ),
      ),
    database
      .select({
        subjectId: taskActivity.subjectId,
        eventType: taskActivity.eventType,
        occurredAt: taskActivity.occurredAt,
        actorId: taskActivity.actorId,
        metadata: taskActivity.metadata,
      })
      .from(planningTasks)
      .innerJoinLateral(taskActivity, sql`true`)
      .where(
        and(
          eq(planningTasks.weddingId, weddingId),
          inArray(planningTasks.id, taskIds),
        ),
      )
      .orderBy(
        asc(taskActivity.subjectId),
        desc(taskActivity.occurredAt),
        desc(taskActivity.eventId),
      ),
  ]);
  const prerequisiteIds = [
    ...new Set(dependencies.map((item) => item.prerequisiteTaskId)),
  ];
  const prerequisiteRows = prerequisiteIds.length
    ? await database
        .select({
          id: planningTasks.id,
          title: planningTasks.title,
          status: planningTasks.status,
          dueDate: planningTasks.dueDate,
          ownerMembershipId: planningTasks.ownerMembershipId,
        })
        .from(planningTasks)
        .where(
          and(
            eq(planningTasks.weddingId, weddingId),
            inArray(planningTasks.id, prerequisiteIds),
          ),
        )
    : [];
  const prerequisiteById = new Map(
    prerequisiteRows.map((item) => [item.id, item]),
  );
  for (const item of checklist)
    result.get(item.taskId)?.checklist.push({
      id: item.id,
      label: item.label,
      completed: item.completed,
      position: item.position,
    });
  for (const item of collaborators)
    result.get(item.taskId)?.collaborators.push({
      membershipId: item.membershipId,
      name: item.name,
    });
  for (const item of dependencies) {
    const prerequisite = prerequisiteById.get(item.prerequisiteTaskId);
    if (prerequisite)
      result.get(item.taskId)?.prerequisites.push({
        taskId: prerequisite.id,
        title: prerequisite.title,
        status: prerequisite.status as PlanningTaskStatus,
        dueDate: prerequisite.dueDate,
        ownerMembershipId: prerequisite.ownerMembershipId,
      });
  }
  for (const item of activity) {
    const details = result.get(item.subjectId);
    if (details && details.activity.length < 100)
      details.activity.push({
        eventType: item.eventType,
        occurredAt: item.occurredAt.toISOString(),
        actorId: item.actorId,
        metadata: item.metadata as Record<string, unknown>,
      });
  }
  return result;
}

function milestoneView(
  row: typeof planningMilestones.$inferSelect,
  editable: boolean,
) {
  return Object.freeze({
    id: row.id,
    title: row.title,
    description: row.description,
    plannedDate: row.plannedDate,
    phaseId: row.phaseId,
    status: row.status as PlanningMilestoneStatus,
    lifecycle: row.lifecycle as "active" | "trashed",
    version: row.version,
    editable,
  });
}

async function ownerFor<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  ownerMembershipId: string | null,
) {
  if (!ownerMembershipId) return null;
  const [row] = await database
    .select({ id: weddingMemberships.id, name: user.name })
    .from(weddingMemberships)
    .innerJoin(user, eq(user.id, weddingMemberships.actorId))
    .where(eq(weddingMemberships.id, ownerMembershipId))
    .limit(1);
  return row ?? null;
}

function permission(
  membership: ReturnType<typeof parseWeddingMembership>,
  actorId: string,
  weddingId: string,
  action: "view" | "edit",
  relationship: "workspace" | "assigned" | "new_record",
) {
  return evaluateWeddingRecordPermission(membership, {
    actorId,
    weddingId,
    area: "tasks",
    action,
    relationship,
    visibility: "wedding_shared",
  }).allowed;
}

/** Collection reads are filtered per record because scoped helpers may view
 * assigned tasks without receiving workspace-wide task visibility. */
export async function listPlanningWorkspace<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  input: {
    actorId: string;
    weddingId: string;
    taskCursor?: string;
    milestoneCursor?: string;
    limit?: number;
    expectedPermissionScopeVersion?: string;
  },
  now = new Date(),
) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const state = new DatabaseWeddingAuthorizationState(database);
  const loaded = await state.loadWeddingMembership(input);
  if (!loaded) throw new PlanningUnavailableError("access_denied");
  if (
    input.expectedPermissionScopeVersion !== undefined &&
    loaded.permissionScopeVersion !== input.expectedPermissionScopeVersion
  )
    throw new PlanningUnavailableError("access_denied");
  let membership;
  try {
    membership = parseWeddingMembership(loaded.membership);
  } catch {
    throw new PlanningUnavailableError("access_denied");
  }
  const canViewWorkspace = permission(
    membership,
    input.actorId,
    input.weddingId,
    "view",
    "workspace",
  );
  const canEditWorkspace = permission(
    membership,
    input.actorId,
    input.weddingId,
    "edit",
    "workspace",
  );
  const [{ id: membershipIdForActor } = { id: "" }] = await database
    .select({ id: weddingMemberships.id })
    .from(weddingMemberships)
    .where(
      and(
        eq(weddingMemberships.weddingId, input.weddingId),
        eq(weddingMemberships.actorId, input.actorId),
      ),
    )
    .limit(1);
  const taskScope = canViewWorkspace
    ? eq(planningTasks.weddingId, input.weddingId)
    : and(
        eq(planningTasks.weddingId, input.weddingId),
        eq(planningTasks.ownerMembershipId, membershipIdForActor),
      );
  const rows = await database
    .select({
      task: planningTasks,
      ownerId: weddingMemberships.id,
      ownerName: user.name,
    })
    .from(planningTasks)
    .leftJoin(
      weddingMemberships,
      eq(weddingMemberships.id, planningTasks.ownerMembershipId),
    )
    .leftJoin(user, eq(user.id, weddingMemberships.actorId))
    .where(
      input.taskCursor
        ? and(taskScope, gt(planningTasks.id, input.taskCursor))
        : taskScope,
    )
    .orderBy(asc(planningTasks.id))
    .limit(limit + 1);
  const visibleRows = rows.slice(0, limit).filter(({ ownerId }) => {
    const assigned = ownerId !== null && ownerId === membershipIdForActor;
    const relationship = assigned ? "assigned" : "workspace";
    return permission(
      membership,
      input.actorId,
      input.weddingId,
      "view",
      relationship,
    );
  });
  const detailsByTask = await loadTaskDetails(
    database,
    input.weddingId,
    visibleRows.map(({ task }) => task.id),
  );
  const [{ timeZone = "UTC" } = {}] = await database
    .select({ timeZone: weddings.timeZone })
    .from(weddings)
    .where(eq(weddings.id, input.weddingId))
    .limit(1);
  const today = weddingLocalDate(now, timeZone);
  const tasks = visibleRows.map(({ task, ownerId, ownerName }) => {
    const assigned = ownerId !== null && ownerId === membershipIdForActor;
    const relationship = assigned ? "assigned" : "workspace";
    const loadedDetails = detailsByTask.get(task.id) ?? EMPTY_TASK_DETAILS;
    const details = canViewWorkspace
      ? loadedDetails
      : hideInaccessibleActivityMetadata({
          ...loadedDetails,
          prerequisites: loadedDetails.prerequisites.filter(
            (item) => item.ownerMembershipId === membershipIdForActor,
          ),
        });
    return taskView(
      task,
      ownerId && ownerName ? { id: ownerId, name: ownerName } : null,
      permission(
        membership,
        input.actorId,
        input.weddingId,
        "edit",
        relationship,
      ),
      details,
      today,
    );
  });

  const milestoneRows = canViewWorkspace
    ? await database
        .select()
        .from(planningMilestones)
        .where(
          input.milestoneCursor
            ? and(
                eq(planningMilestones.weddingId, input.weddingId),
                gt(planningMilestones.id, input.milestoneCursor),
              )
            : eq(planningMilestones.weddingId, input.weddingId),
        )
        .orderBy(asc(planningMilestones.id))
        .limit(limit + 1)
    : [];
  const taskPhaseRows = canViewWorkspace
    ? await database
        .select()
        .from(taskPhases)
        .where(eq(taskPhases.weddingId, input.weddingId))
        .orderBy(asc(taskPhases.position), asc(taskPhases.name))
        .limit(200)
    : [];
  const milestonePhaseRows = canViewWorkspace
    ? await database
        .select()
        .from(milestonePhases)
        .where(eq(milestonePhases.weddingId, input.weddingId))
        .orderBy(asc(milestonePhases.position), asc(milestonePhases.name))
        .limit(200)
    : [];
  const memberRows = canViewWorkspace
    ? await database
        .select({ membershipId: weddingMemberships.id, name: user.name })
        .from(weddingMemberships)
        .innerJoin(user, eq(user.id, weddingMemberships.actorId))
        .where(
          and(
            eq(weddingMemberships.weddingId, input.weddingId),
            eq(weddingMemberships.status, "active"),
          ),
        )
        .orderBy(asc(user.name))
        .limit(200)
    : [];
  return Object.freeze({
    taskPhases: taskPhaseRows.map((phase) => ({
      id: phase.id,
      name: phase.name,
      position: phase.position,
      version: phase.version,
    })),
    milestonePhases: milestonePhaseRows.map((phase) => ({
      id: phase.id,
      name: phase.name,
      kind: phase.kind as "suggested" | "custom",
      hidden: phase.status === "hidden",
      lifecycle: phase.status === "trashed" ? "trashed" : "active",
      position: phase.position,
      version: phase.version,
    })),
    tasks,
    milestones: milestoneRows
      .slice(0, limit)
      .map((row) => milestoneView(row, canEditWorkspace)),
    assignableMembers: memberRows,
    canEdit: canEditWorkspace,
    page: {
      nextTaskCursor: rows.length > limit ? rows[limit - 1]!.task.id : null,
      nextMilestoneCursor:
        milestoneRows.length > limit ? milestoneRows[limit - 1]!.id : null,
    },
  });
}

export type CreatePlanningInput =
  | { kind: "apply_starter_plan" }
  | { kind: "task_phase"; name: string; position: number }
  | { kind: "milestone_phase"; name: string; position: number }
  | {
      kind: "task";
      title: string;
      description: string | null;
      dueDate: string | null;
      reminderDate?: string | null;
      phaseId: string | null;
      ownerMembershipId: string | null;
      collaboratorMembershipIds?: string[];
      prerequisiteTaskIds?: string[];
      checklist?: TaskChecklistMutation[];
    }
  | {
      kind: "milestone";
      title: string;
      description: string | null;
      plannedDate: string;
      phaseId: string | null;
    };

export type TaskChecklistMutation = {
  id: string | null;
  label: string;
  completed: boolean;
};

type TaskInteractionMutation = {
  reminderDate: string | null;
  collaboratorMembershipIds: string[];
  prerequisiteTaskIds: string[];
  checklist: TaskChecklistMutation[];
};

async function assertCreateScope<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  actorId: string,
  weddingId: string,
  input: CreatePlanningInput,
) {
  const loaded = await new DatabaseWeddingAuthorizationState(
    database,
  ).loadWeddingMembership({ actorId, weddingId });
  if (!loaded) throw new PlanningUnavailableError("access_denied");
  const membership = parseWeddingMembership(loaded.membership);
  if (permission(membership, actorId, weddingId, "edit", "workspace")) return;
  if (input.kind !== "task" || !input.ownerMembershipId || input.phaseId)
    throw new PlanningUnavailableError("access_denied");
  if (
    (input.collaboratorMembershipIds?.length ?? 0) > 0 ||
    (input.prerequisiteTaskIds?.length ?? 0) > 0
  )
    throw new PlanningUnavailableError("access_denied");
  const [ownMembership] = await database
    .select({ id: weddingMemberships.id })
    .from(weddingMemberships)
    .where(
      and(
        eq(weddingMemberships.id, input.ownerMembershipId),
        eq(weddingMemberships.weddingId, weddingId),
        eq(weddingMemberships.actorId, actorId),
        eq(weddingMemberships.status, "active"),
      ),
    )
    .limit(1);
  if (!ownMembership) throw new PlanningUnavailableError("access_denied");
}

async function assertTaskUpdateScope<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  actorId: string,
  weddingId: string,
  previous: typeof planningTasks.$inferSelect,
  previousDetails: TaskDetails,
  input: Extract<UpdatePlanningInput, { kind: "task" }>,
) {
  const loaded = await new DatabaseWeddingAuthorizationState(
    database,
  ).loadWeddingMembership({ actorId, weddingId });
  if (!loaded) throw new PlanningUnavailableError("access_denied");
  const membership = parseWeddingMembership(loaded.membership);
  if (permission(membership, actorId, weddingId, "edit", "workspace"))
    return { canViewWorkspace: true, membershipId: null } as const;
  const [ownMembership] = await database
    .select({ id: weddingMemberships.id })
    .from(weddingMemberships)
    .where(
      and(
        eq(weddingMemberships.weddingId, weddingId),
        eq(weddingMemberships.actorId, actorId),
        eq(weddingMemberships.status, "active"),
      ),
    )
    .limit(1);
  if (
    !ownMembership ||
    previous.ownerMembershipId !== ownMembership.id ||
    input.ownerMembershipId !== ownMembership.id ||
    input.phaseId !== previous.phaseId
  )
    throw new PlanningUnavailableError("access_denied");
  const sameIds = (left: string[], right: string[]) =>
    JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
  if (
    (input.collaboratorMembershipIds !== undefined &&
      !sameIds(
        input.collaboratorMembershipIds,
        previousDetails.collaborators.map((item) => item.membershipId),
      )) ||
    (input.prerequisiteTaskIds !== undefined &&
      !sameIds(
        input.prerequisiteTaskIds,
        previousDetails.prerequisites.map((item) => item.taskId),
      ))
  )
    throw new PlanningUnavailableError("access_denied");
  return { canViewWorkspace: false, membershipId: ownMembership.id } as const;
}

async function lockMilestonePhaseStatus<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  weddingId: string,
  phaseId: string,
) {
  const [phase] = await database
    .select({ id: milestonePhases.id, status: milestonePhases.status })
    .from(milestonePhases)
    .where(
      and(
        eq(milestonePhases.id, phaseId),
        eq(milestonePhases.weddingId, weddingId),
      ),
    )
    .for("share")
    .limit(1);
  return phase?.status;
}

async function assertPhase<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  weddingId: string,
  phaseId: string | null,
  kind: "task" | "milestone",
) {
  if (!phaseId) return;
  if (kind === "task") {
    const [phase] = await database
      .select({ id: taskPhases.id })
      .from(taskPhases)
      .where(
        and(eq(taskPhases.id, phaseId), eq(taskPhases.weddingId, weddingId)),
      )
      .limit(1);
    if (!phase) throw new PlanningUnavailableError("invalid");
    return;
  }
  if (
    (await lockMilestonePhaseStatus(database, weddingId, phaseId)) !== "active"
  )
    throw new PlanningUnavailableError("invalid");
}

async function assertOwner<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  weddingId: string,
  membershipId: string | null,
) {
  if (!membershipId) return;
  const [owner] = await database
    .select({ id: weddingMemberships.id })
    .from(weddingMemberships)
    .where(
      and(
        eq(weddingMemberships.id, membershipId),
        eq(weddingMemberships.weddingId, weddingId),
        eq(weddingMemberships.status, "active"),
      ),
    )
    .limit(1);
  if (!owner) throw new PlanningUnavailableError("invalid");
}

function uniqueIds(values: string[], maximum: number) {
  const unique = [...new Set(values)];
  if (unique.length !== values.length || unique.length > maximum)
    throw new PlanningUnavailableError("invalid");
  return unique;
}

async function reconcileTaskInteractions<HKT extends PgQueryResultHKT>(
  call: AuthorizedTenantTransaction<PlanningDatabase<HKT>>,
  weddingId: string,
  taskId: string,
  input: TaskInteractionMutation,
  now: Date,
) {
  const collaboratorIds = uniqueIds(input.collaboratorMembershipIds, 50);
  const prerequisiteIds = uniqueIds(input.prerequisiteTaskIds, 50);
  if (prerequisiteIds.includes(taskId) || input.checklist.length > 100)
    throw new PlanningUnavailableError("invalid");
  const checklistIds = input.checklist.flatMap((item) =>
    item.id === null ? [] : [item.id],
  );
  if (new Set(checklistIds).size !== checklistIds.length)
    throw new PlanningUnavailableError("invalid");
  const memberRows = collaboratorIds.length
    ? await call.session
        .select({ id: weddingMemberships.id })
        .from(weddingMemberships)
        .where(
          and(
            eq(weddingMemberships.weddingId, weddingId),
            eq(weddingMemberships.status, "active"),
            inArray(weddingMemberships.id, collaboratorIds),
          ),
        )
    : [];
  if (memberRows.length !== collaboratorIds.length)
    throw new PlanningUnavailableError("invalid");
  const [task] = await call.session
    .select({ ownerMembershipId: planningTasks.ownerMembershipId })
    .from(planningTasks)
    .where(
      and(eq(planningTasks.weddingId, weddingId), eq(planningTasks.id, taskId)),
    )
    .limit(1);
  if (!task || collaboratorIds.includes(task.ownerMembershipId ?? ""))
    throw new PlanningUnavailableError("invalid");
  const prerequisiteRows = prerequisiteIds.length
    ? await call.session
        .select({ id: planningTasks.id })
        .from(planningTasks)
        .where(
          and(
            eq(planningTasks.weddingId, weddingId),
            eq(planningTasks.lifecycle, "active"),
            inArray(planningTasks.id, prerequisiteIds),
          ),
        )
    : [];
  if (prerequisiteRows.length !== prerequisiteIds.length)
    throw new PlanningUnavailableError("invalid");

  // Serialize dependency graph rewrites for one wedding so two concurrent
  // transactions cannot each introduce one side of a cycle.
  await call.session.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${weddingId}, 808))`,
  );
  await call.session
    .delete(planningTaskDependencies)
    .where(
      and(
        eq(planningTaskDependencies.weddingId, weddingId),
        eq(planningTaskDependencies.taskId, taskId),
      ),
    );
  for (const prerequisiteTaskId of prerequisiteIds) {
    const queryResult = (await call.session.execute(sql`
      WITH RECURSIVE ancestors(id) AS (
        SELECT ${prerequisiteTaskId}::uuid
        UNION
        SELECT dependency.prerequisite_task_id
        FROM planning_task_dependencies AS dependency
        JOIN ancestors ON dependency.task_id = ancestors.id
        WHERE dependency.wedding_id = ${weddingId}::uuid
      )
      SELECT EXISTS(SELECT 1 FROM ancestors WHERE id = ${taskId}::uuid) AS cycle
    `)) as unknown as { rows?: Array<{ cycle: boolean }> };
    if (queryResult.rows?.[0]?.cycle)
      throw new PlanningUnavailableError("invalid");
    await call.session.insert(planningTaskDependencies).values({
      weddingId,
      taskId,
      prerequisiteTaskId,
    });
  }

  await call.session
    .delete(planningTaskCollaborators)
    .where(
      and(
        eq(planningTaskCollaborators.weddingId, weddingId),
        eq(planningTaskCollaborators.taskId, taskId),
      ),
    );
  if (collaboratorIds.length)
    await call.session.insert(planningTaskCollaborators).values(
      collaboratorIds.map((membershipId) => ({
        weddingId,
        taskId,
        membershipId,
      })),
    );

  const existingChecklist = await call.session
    .select({ id: planningTaskChecklistItems.id })
    .from(planningTaskChecklistItems)
    .where(
      and(
        eq(planningTaskChecklistItems.weddingId, weddingId),
        eq(planningTaskChecklistItems.taskId, taskId),
      ),
    );
  const existingIds = new Set(existingChecklist.map((item) => item.id));
  if (checklistIds.some((id) => !existingIds.has(id)))
    throw new PlanningUnavailableError("invalid");
  await call.session
    .delete(planningTaskChecklistItems)
    .where(
      and(
        eq(planningTaskChecklistItems.weddingId, weddingId),
        eq(planningTaskChecklistItems.taskId, taskId),
      ),
    );
  if (input.checklist.length)
    await call.session.insert(planningTaskChecklistItems).values(
      input.checklist.map((item, position) => ({
        id: item.id ?? createUuidV7(),
        weddingId,
        taskId,
        label: title(item.label, 500),
        completed: item.completed,
        position,
        updatedAt: now,
      })),
    );
}

export async function createPlanningRecord<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  operation: AuthorizedServerOperation,
  input: CreatePlanningInput,
  now = new Date(),
) {
  const weddingId = operation.authorization.activeWeddingId;
  if (!weddingId) throw new PlanningUnavailableError("access_denied");
  return withAuthorizedTenantTransaction(database, operation, async (call) => {
    assertAuthorizedRepositoryCall(call, {
      area: "tasks",
      action: "edit",
      resource: { kind: "new" },
      visibility: "wedding_shared",
    });
    await assertCreateScope(
      call.session,
      operation.authorization.actorId,
      weddingId,
      input,
    );
    if (input.kind === "apply_starter_plan") {
      const created = await materializeStarterPlan(call, now);
      if (created.length)
        await emit(
          call,
          "planning.starter_plan_applied",
          "wedding",
          weddingId,
          { templateVersion: 1, created },
          now,
        );
      return {
        recordType: "starter_plan" as const,
        id: weddingId,
        created: created.length,
      };
    }
    if (input.kind === "task_phase") {
      const [row] = await call.session
        .insert(taskPhases)
        .values({
          weddingId,
          name: title(input.name, 80),
          position: input.position,
        })
        .returning();
      await emit(
        call,
        "planning.task_phase_created",
        "task_phase",
        row!.id,
        { position: row!.position },
        now,
      );
      return {
        recordType: "task_phase" as const,
        id: row!.id,
        name: row!.name,
        position: row!.position,
        version: row!.version,
      };
    }
    if (input.kind === "milestone_phase") {
      const [row] = await call.session
        .insert(milestonePhases)
        .values({
          weddingId,
          name: title(input.name, 80),
          position: input.position,
          kind: "custom",
        })
        .returning();
      await emit(
        call,
        "planning.milestone_phase_created",
        "milestone_phase",
        row!.id,
        { position: row!.position },
        now,
      );
      return {
        recordType: "milestone_phase" as const,
        id: row!.id,
        name: row!.name,
        kind: "custom" as const,
        hidden: false,
        lifecycle: "active" as const,
        position: row!.position,
        version: row!.version,
      };
    }
    if (input.kind === "task") {
      const interactions: TaskInteractionMutation = {
        reminderDate: input.reminderDate ?? null,
        collaboratorMembershipIds: input.collaboratorMembershipIds ?? [],
        prerequisiteTaskIds: input.prerequisiteTaskIds ?? [],
        checklist: input.checklist ?? [],
      };
      await assertPhase(call.session, weddingId, input.phaseId, "task");
      await assertOwner(call.session, weddingId, input.ownerMembershipId);
      const [row] = await call.session
        .insert(planningTasks)
        .values({
          weddingId,
          title: title(input.title, 200),
          description: clean(input.description, 10_000),
          dueDate: input.dueDate,
          reminderDate: interactions.reminderDate,
          phaseId: input.phaseId,
          ownerMembershipId: input.ownerMembershipId,
        })
        .returning();
      await reconcileTaskInteractions(
        call,
        weddingId,
        row!.id,
        interactions,
        now,
      );
      await emit(
        call,
        "planning.task_created",
        "planning_task",
        row!.id,
        {
          ownerMembershipId: row!.ownerMembershipId,
          dueDate: row!.dueDate,
          reminderDate: row!.reminderDate,
          collaboratorMembershipIds: interactions.collaboratorMembershipIds,
          prerequisiteTaskIds: interactions.prerequisiteTaskIds,
          checklistItems: interactions.checklist.length,
          version: row!.version,
        },
        now,
      );
      if (row!.reminderDate)
        await emit(
          call,
          "planning.task_reminder_scheduled",
          "planning_task",
          row!.id,
          {
            previousReminderDate: null,
            reminderDate: row!.reminderDate,
            deliveryPending: true,
            version: row!.version,
          },
          now,
        );
      return {
        ...taskView(
          row!,
          await ownerFor(call.session, row!.ownerMembershipId),
          true,
          (await loadTaskDetails(call.session, weddingId, [row!.id])).get(
            row!.id,
          ),
          weddingLocalDate(
            now,
            await timeZoneForWedding(call.session, weddingId),
          ),
        ),
        recordType: "task" as const,
      };
    }
    await assertPhase(call.session, weddingId, input.phaseId, "milestone");
    const [row] = await call.session
      .insert(planningMilestones)
      .values({
        weddingId,
        title: title(input.title, 200),
        description: clean(input.description, 10_000),
        plannedDate: input.plannedDate,
        phaseId: input.phaseId,
      })
      .returning();
    await emit(
      call,
      "planning.milestone_created",
      "planning_milestone",
      row!.id,
      { plannedDate: row!.plannedDate, version: row!.version },
      now,
    );
    return { ...milestoneView(row!, true), recordType: "milestone" as const };
  }).catch((error: unknown) => {
    if (error instanceof PlanningUnavailableError) throw error;
    if ((error as { code?: string }).code === "23505")
      throw new PlanningUnavailableError("conflict");
    throw error;
  });
}

async function readDayOrder<HKT extends PgQueryResultHKT>(
  db: PlanningDatabase<HKT>,
  weddingId: string,
  day: string,
) {
  const result = await db.execute(sql`
    SELECT items.id FROM (
      SELECT id, created_at FROM planning_tasks WHERE wedding_id=${weddingId} AND lifecycle='active' AND due_date=${day}::date
      UNION ALL SELECT id, created_at FROM planning_milestones WHERE wedding_id=${weddingId} AND lifecycle='active' AND planned_date=${day}::date
    ) items LEFT JOIN timeline_day_orders o ON o.wedding_id=${weddingId} AND o.day=${day}::date
    ORDER BY array_position(o.record_ids,items.id) NULLS LAST, items.created_at, items.id`);
  return (result as unknown as { rows: { id: string }[] }).rows.map(
    (row) => row.id,
  );
}

async function updateDayMembership<HKT extends PgQueryResultHKT>(
  db: PlanningDatabase<HKT>,
  weddingId: string,
  id: string,
  oldDay: string | null,
  newDay: string | null,
) {
  if (oldDay === newDay) return;
  for (const day of [oldDay, newDay].filter((v): v is string => !!v).sort()) {
    await db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${weddingId + day},803))`,
    );
    if (day === oldDay) {
      await db
        .update(timelineDayOrders)
        .set({
          recordIds: sql`array_remove(${timelineDayOrders.recordIds},${id}::uuid)`,
          version: sql`${timelineDayOrders.version}+1`,
        })
        .where(
          and(
            eq(timelineDayOrders.weddingId, weddingId),
            eq(timelineDayOrders.day, day),
          ),
        );
    } else {
      const remaining = (await readDayOrder(db, weddingId, day)).filter(
        (record) => record !== id,
      );
      const recordIds = [...remaining, id];
      await db
        .insert(timelineDayOrders)
        .values({ day, weddingId, recordIds })
        .onConflictDoUpdate({
          target: [timelineDayOrders.weddingId, timelineDayOrders.day],
          set: { recordIds, version: sql`${timelineDayOrders.version}+1` },
        });
    }
  }
}

export type UpdatePlanningInput =
  | {
      kind: "move_day_item";
      day: string;
      expectedVersion: number;
      neighborId: string;
      place: "before" | "after";
    }
  | {
      kind: "apply_suggested_date";
      expectedVersion: number;
      expectedWeddingDate: string;
      suggestedDate: string;
    }
  | {
      kind: "milestone_task_link";
      taskId: string;
      linked: boolean;
      expectedVersion: number;
    }
  | {
      kind: "order_day";
      day: string;
      expectedVersion: number;
      recordIds: string[];
    }
  | {
      kind: "request_permanent_deletion";
      target: "milestone" | "milestone_phase";
      expectedVersion: number;
      confirmed: true;
    }
  | {
      kind: "task_phase";
      expectedVersion: number;
      name: string;
      position: number;
    }
  | {
      kind: "milestone_phase";
      expectedVersion: number;
      name: string;
      position: number;
      hidden: boolean;
      confirmedAssignmentCount?: number;
      lifecycle: "active" | "trashed";
    }
  | {
      kind: "task";
      expectedVersion: number;
      title: string;
      description: string | null;
      dueDate: string | null;
      reminderDate?: string | null;
      phaseId: string | null;
      ownerMembershipId: string | null;
      collaboratorMembershipIds?: string[];
      prerequisiteTaskIds?: string[];
      checklist?: TaskChecklistMutation[];
      confirmIncompleteChecklist?: boolean;
      status: PlanningTaskStatus;
      blockedReason: string | null;
      lifecycle: "active" | "archived";
    }
  | {
      kind: "milestone";
      expectedVersion: number;
      title: string;
      description: string | null;
      plannedDate: string;
      phaseId: string | null;
      status: PlanningMilestoneStatus;
      lifecycle: "active" | "trashed";
    };

export async function updatePlanningRecord<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  operation: AuthorizedServerOperation,
  recordId: string,
  input: UpdatePlanningInput,
  now = new Date(),
) {
  const weddingId = operation.authorization.activeWeddingId;
  if (!weddingId || operation.resourceId !== recordId)
    throw new PlanningUnavailableError("access_denied");
  return withAuthorizedTenantTransaction(database, operation, async (call) => {
    assertAuthorizedRepositoryCall(call, {
      area: "tasks",
      action: "edit",
      resource: { kind: "existing", id: recordId },
      visibility: "wedding_shared",
    });
    if (input.kind === "apply_suggested_date") {
      const loaded = await new DatabaseWeddingAuthorizationState(
        call.session,
      ).loadWeddingMembership({
        actorId: call.authorization.actorId,
        weddingId,
      });
      if (
        !loaded ||
        !permission(
          parseWeddingMembership(loaded.membership),
          call.authorization.actorId,
          weddingId,
          "edit",
          "workspace",
        )
      )
        throw new PlanningUnavailableError("access_denied");
      const [wedding] = await call.session
        .select({ date: weddings.weddingDate })
        .from(weddings)
        .where(eq(weddings.id, weddingId))
        .for("share");
      const [entry] = await call.session
        .select()
        .from(planningStarterEntries)
        .where(
          and(
            eq(planningStarterEntries.weddingId, weddingId),
            eq(planningStarterEntries.recordId, recordId),
          ),
        );
      if (
        !wedding?.date ||
        wedding.date !== input.expectedWeddingDate ||
        entry?.offsetDays == null
      )
        throw new PlanningUnavailableError("conflict");
      const date = suggestedPlanningDate(wedding.date, entry.offsetDays);
      if (date !== input.suggestedDate)
        throw new PlanningUnavailableError("conflict");
      const [beforeTask] = await call.session
        .select()
        .from(planningTasks)
        .where(
          and(
            eq(planningTasks.weddingId, weddingId),
            eq(planningTasks.id, recordId),
          ),
        )
        .for("update");
      const version = input.expectedVersion + 1;
      if (beforeTask) {
        if (
          beforeTask.version !== input.expectedVersion ||
          beforeTask.lifecycle !== "active" ||
          beforeTask.status === "complete" ||
          entry.customDate
        )
          throw new PlanningUnavailableError("conflict");
        const collaborators = await call.session
          .select({ id: planningTaskCollaborators.membershipId })
          .from(planningTaskCollaborators)
          .where(
            and(
              eq(planningTaskCollaborators.weddingId, weddingId),
              eq(planningTaskCollaborators.taskId, recordId),
            ),
          );
        await call.session
          .update(planningTasks)
          .set({ dueDate: date, version, updatedAt: now })
          .where(
            and(
              eq(planningTasks.weddingId, weddingId),
              eq(planningTasks.id, recordId),
            ),
          );
        await updateDayMembership(
          call.session,
          weddingId,
          recordId,
          beforeTask.dueDate,
          date,
        );
        if (beforeTask.dueDate !== date)
          await emit(
            call,
            "planning.task_due_date_changed",
            "planning_task",
            recordId,
            {
              previousDueDate: beforeTask.dueDate,
              dueDate: date,
              notifyOwnerMembershipId: beforeTask.ownerMembershipId,
              notifyCollaboratorMembershipIds: collaborators.map(
                (row) => row.id,
              ),
              version,
            },
            now,
          );
      } else {
        const [before] = await call.session
          .select()
          .from(planningMilestones)
          .where(
            and(
              eq(planningMilestones.weddingId, weddingId),
              eq(planningMilestones.id, recordId),
            ),
          )
          .for("update");
        if (
          !before ||
          before.version !== input.expectedVersion ||
          before.lifecycle !== "active"
        )
          throw new PlanningUnavailableError("conflict");
        await call.session
          .update(planningMilestones)
          .set({ plannedDate: date, version, updatedAt: now })
          .where(
            and(
              eq(planningMilestones.weddingId, weddingId),
              eq(planningMilestones.id, recordId),
            ),
          );
        await updateDayMembership(
          call.session,
          weddingId,
          recordId,
          before.plannedDate,
          date,
        );
        if (before.plannedDate !== date)
          await emit(
            call,
            "planning.milestone_date_changed",
            "planning_milestone",
            recordId,
            {
              previousPlannedDate: before.plannedDate,
              plannedDate: date,
              notifyPartnersAndLeadPlanner: true,
              version,
            },
            now,
          );
      }
      await call.session
        .update(planningStarterEntries)
        .set({ customDate: false, suggestedDate: date })
        .where(
          and(
            eq(planningStarterEntries.weddingId, weddingId),
            eq(planningStarterEntries.id, entry.id),
          ),
        );
      return {
        recordType: "suggested_date" as const,
        id: recordId,
        version: input.expectedVersion + 1,
      };
    }
    if (input.kind === "milestone_task_link") {
      const loaded = await new DatabaseWeddingAuthorizationState(
        call.session,
      ).loadWeddingMembership({
        actorId: call.authorization.actorId,
        weddingId,
      });
      if (
        !loaded ||
        !permission(
          parseWeddingMembership(loaded.membership),
          call.authorization.actorId,
          weddingId,
          "view",
          "workspace",
        )
      )
        throw new PlanningUnavailableError("access_denied");
      const [task] = await call.session
        .select({ id: planningTasks.id })
        .from(planningTasks)
        .where(
          and(
            eq(planningTasks.weddingId, weddingId),
            eq(planningTasks.id, input.taskId),
            eq(planningTasks.lifecycle, "active"),
          ),
        )
        .for("share");
      if (!task) throw new PlanningUnavailableError("invalid");
      const [before] = await call.session
        .select()
        .from(planningMilestones)
        .where(
          and(
            eq(planningMilestones.weddingId, weddingId),
            eq(planningMilestones.id, recordId),
          ),
        )
        .for("update");
      if (
        !before ||
        before.version !== input.expectedVersion ||
        before.lifecycle !== "active"
      )
        throw new PlanningUnavailableError("conflict");
      const affected = input.linked
        ? await call.session
            .insert(milestoneTaskLinks)
            .values({ weddingId, milestoneId: recordId, taskId: task.id })
            .onConflictDoNothing()
            .returning({ id: milestoneTaskLinks.taskId })
        : await call.session
            .delete(milestoneTaskLinks)
            .where(
              and(
                eq(milestoneTaskLinks.weddingId, weddingId),
                eq(milestoneTaskLinks.milestoneId, recordId),
                eq(milestoneTaskLinks.taskId, task.id),
              ),
            )
            .returning({ id: milestoneTaskLinks.taskId });
      if (!affected.length)
        return {
          ...milestoneView(before, true),
          recordType: "milestone" as const,
        };
      const [row] = await call.session
        .update(planningMilestones)
        .set({ version: before.version + 1, updatedAt: now })
        .where(
          and(
            eq(planningMilestones.id, recordId),
            eq(planningMilestones.weddingId, weddingId),
          ),
        )
        .returning();
      if (!row) throw new PlanningUnavailableError("conflict");
      await emit(
        call,
        "planning.milestone_task_link_changed",
        "planning_milestone",
        recordId,
        { taskId: task.id, linked: input.linked, version: row.version },
        now,
      );
      return { ...milestoneView(row, true), recordType: "milestone" as const };
    }
    if (input.kind === "order_day" || input.kind === "move_day_item") {
      const loaded = await new DatabaseWeddingAuthorizationState(
        call.session,
      ).loadWeddingMembership({
        actorId: call.authorization.actorId,
        weddingId,
      });
      if (
        !loaded ||
        !permission(
          parseWeddingMembership(loaded.membership),
          call.authorization.actorId,
          weddingId,
          "edit",
          "workspace",
        )
      )
        throw new PlanningUnavailableError("access_denied");
      await call.session.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${weddingId + input.day}, 803))`,
      );
      const [previous] = await call.session
        .select()
        .from(timelineDayOrders)
        .where(
          and(
            eq(timelineDayOrders.weddingId, weddingId),
            eq(timelineDayOrders.day, input.day),
          ),
        );
      if ((previous?.version ?? 0) !== input.expectedVersion)
        throw new PlanningUnavailableError("conflict");
      const ordered = await readDayOrder(call.session, weddingId, input.day);
      let ids: string[];
      if (input.kind === "order_day") {
        ids = uniqueIds(input.recordIds, 10000);
        const members = new Set(ordered);
        if (
          ids.length < 2 ||
          !ids.includes(recordId) ||
          ids.length !== ordered.length ||
          ids.some((id) => !members.has(id))
        )
          throw new PlanningUnavailableError("conflict");
      } else {
        if (
          !ordered.includes(recordId) ||
          !ordered.includes(input.neighborId) ||
          input.neighborId === recordId
        )
          throw new PlanningUnavailableError("conflict");
        ids = ordered.filter((id) => id !== recordId);
        ids.splice(
          ids.indexOf(input.neighborId) + (input.place === "after" ? 1 : 0),
          0,
          recordId,
        );
      }
      const version = input.expectedVersion + 1;
      await call.session
        .insert(timelineDayOrders)
        .values({ weddingId, day: input.day, recordIds: ids, version })
        .onConflictDoUpdate({
          target: [timelineDayOrders.weddingId, timelineDayOrders.day],
          set: { recordIds: ids, version },
        });
      return { recordType: "day_order" as const, id: recordId, version };
    }
    if (input.kind === "request_permanent_deletion") {
      if (input.confirmed !== true)
        throw new PlanningUnavailableError("invalid");
      const [row] =
        input.target === "milestone"
          ? await call.session
              .select({
                version: planningMilestones.version,
                lifecycle: planningMilestones.lifecycle,
                trashedAt: planningMilestones.trashedAt,
              })
              .from(planningMilestones)
              .where(
                and(
                  eq(planningMilestones.weddingId, weddingId),
                  eq(planningMilestones.id, recordId),
                ),
              )
              .for("update")
          : await call.session
              .select({
                version: milestonePhases.version,
                lifecycle: milestonePhases.status,
                trashedAt: milestonePhases.trashedAt,
              })
              .from(milestonePhases)
              .where(
                and(
                  eq(milestonePhases.weddingId, weddingId),
                  eq(milestonePhases.kind, "custom"),
                  eq(milestonePhases.id, recordId),
                ),
              )
              .for("update");
      if (
        !row ||
        row.lifecycle !== "trashed" ||
        row.version !== input.expectedVersion ||
        !row.trashedAt ||
        now.getTime() >= row.trashedAt.getTime() + 30 * 86400000
      )
        throw new PlanningUnavailableError("conflict");
      const eventType = "planning.permanent_deletion_requested";
      const subjectType =
        input.target === "milestone" ? "planning_milestone" : "milestone_phase";
      const [receipt] = await call.session
        .insert(planningDeletionRequests)
        .values({
          weddingId,
          target: input.target,
          recordId,
          recordVersion: row.version,
        })
        .onConflictDoNothing()
        .returning({ id: planningDeletionRequests.id });
      if (receipt)
        await emit(
          call,
          eventType,
          subjectType,
          recordId,
          {
            target: input.target,
            version: row.version,
            trashedAt: row.trashedAt.toISOString(),
          },
          now,
        );
      return {
        recordType: "deletion_request" as const,
        id: recordId,
        version: row.version,
      };
    }
    if (input.kind === "task_phase") {
      const [row] = await call.session
        .update(taskPhases)
        .set({
          name: title(input.name, 80),
          position: input.position,
          version: input.expectedVersion + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(taskPhases.id, recordId),
            eq(taskPhases.weddingId, weddingId),
            eq(taskPhases.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!row) throw new PlanningUnavailableError("conflict");
      await emit(
        call,
        "planning.task_phase_updated",
        "task_phase",
        row.id,
        { version: row.version },
        now,
      );
      return {
        recordType: "task_phase" as const,
        id: row.id,
        name: row.name,
        position: row.position,
        version: row.version,
      };
    }
    if (input.kind === "milestone_phase") {
      const [previous] = await call.session
        .select()
        .from(milestonePhases)
        .where(
          and(
            eq(milestonePhases.id, recordId),
            eq(milestonePhases.weddingId, weddingId),
          ),
        )
        .for("update")
        .limit(1);
      if (!previous || previous.version !== input.expectedVersion)
        throw new PlanningUnavailableError("conflict");
      if (
        (previous.kind === "suggested" && input.lifecycle !== "active") ||
        (previous.kind === "custom" && input.hidden)
      )
        throw new PlanningUnavailableError("invalid");
      const nextStatus =
        previous.kind === "suggested"
          ? input.hidden
            ? "hidden"
            : "active"
          : input.lifecycle;
      const [row] = await call.session
        .update(milestonePhases)
        .set({
          name: title(input.name, 80),
          position: input.position,
          status: nextStatus,
          trashedAt:
            nextStatus === "trashed" ? (previous.trashedAt ?? now) : null,
          version: input.expectedVersion + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(milestonePhases.id, recordId),
            eq(milestonePhases.weddingId, weddingId),
            eq(milestonePhases.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!row) throw new PlanningUnavailableError("conflict");
      let affectedMilestones = 0;
      if (previous.kind === "custom" && previous.status !== row.status) {
        if (row.status === "trashed") {
          const [{ count = 0 } = {}] = await call.session
            .select({ count: sql<number>`count(*)::integer` })
            .from(planningMilestones)
            .where(
              and(
                eq(planningMilestones.weddingId, weddingId),
                eq(planningMilestones.restorablePhaseId, row.id),
                isNull(planningMilestones.phaseId),
              ),
            );
          affectedMilestones = count;
        } else {
          const [{ count = 0 } = {}] = await call.session
            .select({ count: sql<number>`count(*)::integer` })
            .from(planningMilestones)
            .where(
              and(
                eq(planningMilestones.weddingId, weddingId),
                eq(planningMilestones.phaseId, row.id),
              ),
            );
          affectedMilestones = count;
        }
      }
      // Check the trigger's actual effect before commit. A stale preview rolls
      // back both the phase transition and every assignment it changed.
      if (
        previous.status !== "trashed" &&
        row.status === "trashed" &&
        input.confirmedAssignmentCount !== affectedMilestones
      )
        throw new PlanningUnavailableError("conflict");
      const events: Array<[string, Record<string, unknown>]> = [];
      if (previous.name !== row.name)
        events.push([
          "planning.milestone_phase_renamed",
          { previousName: previous.name, name: row.name, notify: false },
        ]);
      if (previous.position !== row.position)
        events.push([
          "planning.milestone_phase_reordered",
          {
            previousPosition: previous.position,
            position: row.position,
            notify: false,
          },
        ]);
      if (previous.status !== row.status) {
        if (previous.kind === "suggested")
          events.push([
            "planning.milestone_phase_visibility_changed",
            {
              previouslyHidden: previous.status === "hidden",
              hidden: row.status === "hidden",
              notify: false,
            },
          ]);
        else
          events.push([
            `planning.milestone_phase_${row.status === "trashed" ? "trashed" : "restored"}`,
            {
              lifecycle: row.status === "trashed" ? "trashed" : "active",
              affectedMilestones,
              notify: false,
            },
          ]);
      }
      if (events.length === 0)
        events.push(["planning.milestone_phase_updated", { notify: false }]);
      for (const [eventType, metadata] of events)
        await emit(
          call,
          eventType,
          "milestone_phase",
          row.id,
          { ...metadata, version: row.version },
          now,
        );
      return {
        recordType: "milestone_phase" as const,
        id: row.id,
        name: row.name,
        kind: row.kind as "suggested" | "custom",
        hidden: row.status === "hidden",
        lifecycle: row.status === "trashed" ? "trashed" : "active",
        position: row.position,
        version: row.version,
      };
    }
    if (input.kind === "task") {
      if (input.status !== "blocked" && input.blockedReason !== null)
        throw new PlanningUnavailableError("invalid");
      await assertPhase(call.session, weddingId, input.phaseId, "task");
      await assertOwner(call.session, weddingId, input.ownerMembershipId);
      if (input.prerequisiteTaskIds !== undefined)
        await call.session.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${weddingId}, 808))`,
        );
      const [previous] = await call.session
        .select()
        .from(planningTasks)
        .where(
          and(
            eq(planningTasks.id, recordId),
            eq(planningTasks.weddingId, weddingId),
          ),
        )
        .for("update")
        .limit(1);
      if (!previous || previous.version !== input.expectedVersion)
        throw new PlanningUnavailableError("conflict");
      const previousDetails =
        (await loadTaskDetails(call.session, weddingId, [recordId])).get(
          recordId,
        ) ?? EMPTY_TASK_DETAILS;
      const interactions: TaskInteractionMutation = {
        reminderDate:
          input.reminderDate === undefined
            ? previous.reminderDate
            : input.reminderDate,
        collaboratorMembershipIds:
          input.collaboratorMembershipIds ??
          previousDetails.collaborators.map((item) => item.membershipId),
        prerequisiteTaskIds:
          input.prerequisiteTaskIds ??
          previousDetails.prerequisites.map((item) => item.taskId),
        checklist:
          input.checklist ??
          previousDetails.checklist.map((item) => ({
            id: item.id,
            label: item.label,
            completed: item.completed,
          })),
      };
      const nextTitle = title(input.title, 200);
      const nextDescription = clean(input.description, 10_000);
      const previousInteractionShape = JSON.stringify({
        reminderDate: previous.reminderDate,
        collaboratorMembershipIds: previousDetails.collaborators
          .map((item) => item.membershipId)
          .sort(),
        prerequisiteTaskIds: previousDetails.prerequisites
          .map((item) => item.taskId)
          .sort(),
        checklist: previousDetails.checklist.map((item) => ({
          id: item.id,
          label: item.label,
          completed: item.completed,
        })),
      });
      const nextInteractionShape = JSON.stringify({
        reminderDate: interactions.reminderDate,
        collaboratorMembershipIds: [
          ...interactions.collaboratorMembershipIds,
        ].sort(),
        prerequisiteTaskIds: [...interactions.prerequisiteTaskIds].sort(),
        checklist: interactions.checklist,
      });
      const previousChildInteractionShape = JSON.stringify({
        collaboratorMembershipIds: previousDetails.collaborators
          .map((item) => item.membershipId)
          .sort(),
        prerequisiteTaskIds: previousDetails.prerequisites
          .map((item) => item.taskId)
          .sort(),
        checklist: previousDetails.checklist.map((item) => ({
          id: item.id,
          label: item.label,
          completed: item.completed,
        })),
      });
      const nextChildInteractionShape = JSON.stringify({
        collaboratorMembershipIds: [
          ...interactions.collaboratorMembershipIds,
        ].sort(),
        prerequisiteTaskIds: [...interactions.prerequisiteTaskIds].sort(),
        checklist: interactions.checklist,
      });
      if (
        previous.lifecycle !== input.lifecycle &&
        (nextTitle !== previous.title ||
          nextDescription !== previous.description ||
          input.dueDate !== previous.dueDate ||
          interactions.reminderDate !== previous.reminderDate ||
          input.phaseId !== previous.phaseId ||
          input.ownerMembershipId !== previous.ownerMembershipId ||
          input.status !== previous.status ||
          input.blockedReason !== previous.blockedReason ||
          previousInteractionShape !== nextInteractionShape)
      )
        throw new PlanningUnavailableError("invalid");
      if (previous.lifecycle === "archived" && input.lifecycle === "archived")
        throw new PlanningUnavailableError("invalid");
      if (
        previous.status !== "complete" &&
        input.status === "complete" &&
        interactions.checklist.some((item) => !item.completed) &&
        !input.confirmIncompleteChecklist
      )
        throw new PlanningUnavailableError("confirmation_required");
      const updateScope = await assertTaskUpdateScope(
        call.session,
        operation.authorization.actorId,
        weddingId,
        previous,
        previousDetails,
        input,
      );
      const [row] = await call.session
        .update(planningTasks)
        .set({
          title: nextTitle,
          description: nextDescription,
          dueDate: input.dueDate,
          reminderDate: interactions.reminderDate,
          phaseId: input.phaseId,
          ownerMembershipId: input.ownerMembershipId,
          status: input.status,
          blockedReason: input.blockedReason,
          lifecycle: input.lifecycle,
          archivedAt:
            input.lifecycle === "archived"
              ? (previous.archivedAt ?? now)
              : null,
          completedAt:
            input.status === "complete" ? (previous.completedAt ?? now) : null,
          version: input.expectedVersion + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(planningTasks.id, recordId),
            eq(planningTasks.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!row) throw new PlanningUnavailableError("conflict");
      if (
        previous.lifecycle === row.lifecycle &&
        previousChildInteractionShape !== nextChildInteractionShape
      )
        await reconcileTaskInteractions(
          call,
          weddingId,
          row.id,
          interactions,
          now,
        );
      const events: Array<[string, Record<string, unknown>]> = [];
      if (previous.status !== "complete" && row.status === "complete")
        events.push(["planning.task_completed", { notify: false }]);
      if (previous.status === "complete" && row.status !== "complete")
        events.push(["planning.task_reopened", { notify: false }]);
      if (previous.lifecycle !== row.lifecycle)
        events.push([
          `planning.task_${row.lifecycle === "archived" ? "archived" : "restored"}`,
          { previousLifecycle: previous.lifecycle, lifecycle: row.lifecycle },
        ]);
      if (previous.ownerMembershipId !== row.ownerMembershipId)
        events.push([
          "planning.task_assignment_changed",
          {
            previousOwnerMembershipId: previous.ownerMembershipId,
            ownerMembershipId: row.ownerMembershipId,
            notifyOwnerMembershipId: row.ownerMembershipId,
          },
        ]);
      await updateDayMembership(
        call.session,
        weddingId,
        recordId,
        previous.lifecycle === "active" ? previous.dueDate : null,
        row.lifecycle === "active" ? row.dueDate : null,
      );
      if (previous.dueDate !== row.dueDate)
        await call.session
          .update(planningStarterEntries)
          .set({ customDate: true })
          .where(
            and(
              eq(planningStarterEntries.weddingId, weddingId),
              eq(planningStarterEntries.recordId, row.id),
            ),
          );
      if (previous.dueDate !== row.dueDate)
        events.push([
          "planning.task_due_date_changed",
          {
            previousDueDate: previous.dueDate,
            dueDate: row.dueDate,
            notifyOwnerMembershipId: row.ownerMembershipId,
            notifyCollaboratorMembershipIds:
              interactions.collaboratorMembershipIds,
          },
        ]);
      if (previous.reminderDate !== row.reminderDate)
        events.push([
          row.reminderDate
            ? "planning.task_reminder_scheduled"
            : "planning.task_reminder_cancelled",
          {
            previousReminderDate: previous.reminderDate,
            reminderDate: row.reminderDate,
            deliveryPending: row.reminderDate !== null,
          },
        ]);
      if (previousInteractionShape !== nextInteractionShape) {
        if (
          JSON.stringify(previousDetails.checklist) !==
          JSON.stringify(
            interactions.checklist.map((item, position) => ({
              ...item,
              position,
            })),
          )
        )
          events.push([
            "planning.task_checklist_changed",
            {
              completed: interactions.checklist.filter((item) => item.completed)
                .length,
              total: interactions.checklist.length,
              notify: false,
            },
          ]);
        if (
          JSON.stringify(
            previousDetails.collaborators
              .map((item) => item.membershipId)
              .sort(),
          ) !==
          JSON.stringify([...interactions.collaboratorMembershipIds].sort())
        )
          events.push([
            "planning.task_collaborators_changed",
            {
              collaboratorMembershipIds: interactions.collaboratorMembershipIds,
            },
          ]);
        if (
          JSON.stringify(
            previousDetails.prerequisites.map((item) => item.taskId).sort(),
          ) !== JSON.stringify([...interactions.prerequisiteTaskIds].sort())
        )
          events.push([
            "planning.task_dependencies_changed",
            { prerequisiteTaskIds: interactions.prerequisiteTaskIds },
          ]);
      }
      if (events.length === 0)
        events.push([
          "planning.task_updated",
          { previousStatus: previous.status, status: row.status },
        ]);
      for (const [eventType, metadata] of events)
        await emit(
          call,
          eventType,
          "planning_task",
          row.id,
          { ...metadata, version: row.version },
          now,
        );
      const loadedDetails =
        (await loadTaskDetails(call.session, weddingId, [row.id])).get(
          row.id,
        ) ?? EMPTY_TASK_DETAILS;
      const visibleDetails = updateScope.canViewWorkspace
        ? loadedDetails
        : hideInaccessibleActivityMetadata({
            ...loadedDetails,
            prerequisites: loadedDetails.prerequisites.filter(
              (item) => item.ownerMembershipId === updateScope.membershipId,
            ),
          });
      return {
        ...taskView(
          row,
          await ownerFor(call.session, row.ownerMembershipId),
          true,
          visibleDetails,
          weddingLocalDate(
            now,
            await timeZoneForWedding(call.session, weddingId),
          ),
        ),
        recordType: "task" as const,
      };
    }
    // Phase trash/restore locks the phase before modifying its milestones.
    // Keep that order for edits, including edits that retain the assignment.
    const phaseStatus = input.phaseId
      ? await lockMilestonePhaseStatus(call.session, weddingId, input.phaseId)
      : null;
    const [previous] = await call.session
      .select()
      .from(planningMilestones)
      .where(
        and(
          eq(planningMilestones.id, recordId),
          eq(planningMilestones.weddingId, weddingId),
        ),
      )
      .for("update")
      .limit(1);
    if (!previous || previous.version !== input.expectedVersion)
      throw new PlanningUnavailableError("conflict");
    const nextTitle = title(input.title, 200);
    const nextDescription = clean(input.description, 10_000);
    if (
      (previous.lifecycle === "trashed" &&
        (input.lifecycle !== "active" ||
          nextTitle !== previous.title ||
          nextDescription !== previous.description ||
          input.plannedDate !== previous.plannedDate ||
          input.phaseId !== previous.phaseId ||
          input.status !== previous.status)) ||
      (previous.lifecycle === "active" &&
        input.lifecycle === "trashed" &&
        (nextTitle !== previous.title ||
          nextDescription !== previous.description ||
          input.plannedDate !== previous.plannedDate ||
          input.phaseId !== previous.phaseId ||
          input.status !== previous.status))
    )
      throw new PlanningUnavailableError("invalid");
    if (
      input.phaseId &&
      phaseStatus !== "active" &&
      !(phaseStatus === "hidden" && input.phaseId === previous.phaseId)
    )
      throw new PlanningUnavailableError("invalid");
    const [row] = await call.session
      .update(planningMilestones)
      .set({
        title: nextTitle,
        description: nextDescription,
        plannedDate: input.plannedDate,
        phaseId: input.phaseId,
        status: input.status,
        lifecycle: input.lifecycle,
        trashedAt:
          input.lifecycle === "trashed" ? (previous.trashedAt ?? now) : null,
        version: input.expectedVersion + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(planningMilestones.id, recordId),
          eq(planningMilestones.weddingId, weddingId),
          eq(planningMilestones.version, input.expectedVersion),
        ),
      )
      .returning();
    if (!row) throw new PlanningUnavailableError("conflict");
    const events: Array<[string, Record<string, unknown>]> = [];
    await updateDayMembership(
      call.session,
      weddingId,
      recordId,
      previous.lifecycle === "active" ? previous.plannedDate : null,
      row.lifecycle === "active" ? row.plannedDate : null,
    );
    if (previous.plannedDate !== row.plannedDate)
      await call.session
        .update(planningStarterEntries)
        .set({ customDate: true })
        .where(
          and(
            eq(planningStarterEntries.weddingId, weddingId),
            eq(planningStarterEntries.recordId, row.id),
          ),
        );
    if (previous.plannedDate !== row.plannedDate)
      events.push([
        "planning.milestone_date_changed",
        {
          previousPlannedDate: previous.plannedDate,
          plannedDate: row.plannedDate,
          notifyPartnersAndLeadPlanner: true,
        },
      ]);
    if (previous.status !== row.status)
      events.push([
        "planning.milestone_status_changed",
        { previousStatus: previous.status, status: row.status, notify: false },
      ]);
    if (previous.lifecycle !== row.lifecycle)
      events.push([
        `planning.milestone_${row.lifecycle === "trashed" ? "trashed" : "restored"}`,
        { previousLifecycle: previous.lifecycle, lifecycle: row.lifecycle },
      ]);
    if (events.length === 0) events.push(["planning.milestone_updated", {}]);
    for (const [eventType, metadata] of events)
      await emit(
        call,
        eventType,
        "planning_milestone",
        row.id,
        { ...metadata, version: row.version },
        now,
      );
    return { ...milestoneView(row, true), recordType: "milestone" as const };
  }).catch((error: unknown) => {
    if (error instanceof PlanningUnavailableError) throw error;
    if ((error as { code?: string }).code === "23505")
      throw new PlanningUnavailableError("conflict");
    throw error;
  });
}

export async function readPlanningTimeline<HKT extends PgQueryResultHKT>(
  database: PlanningDatabase<HKT>,
  input: {
    actorId: string;
    weddingId: string;
    locale?: PlanningLocale;
    filters?: TimelineFilters;
    after?: TimelinePosition;
    expectedScope?: string;
    expectedToday?: string;
  },
  now = new Date(),
) {
  const { actorId, weddingId, locale = "en" } = input;
  return database.transaction(
    async (session) => {
      const loaded = await new DatabaseWeddingAuthorizationState(
        session,
      ).loadWeddingMembership(input);
      if (
        !loaded ||
        (input.expectedScope &&
          input.expectedScope !== loaded.permissionScopeVersion)
      )
        throw new PlanningUnavailableError("access_denied");
      const membership = parseWeddingMembership(loaded.membership);
      const workspace = permission(
        membership,
        actorId,
        weddingId,
        "view",
        "workspace",
      );
      const assigned = permission(
        membership,
        actorId,
        weddingId,
        "view",
        "assigned",
      );
      if (!workspace && !assigned)
        throw new PlanningUnavailableError("access_denied");
      const canEdit = permission(
        membership,
        actorId,
        weddingId,
        "edit",
        "workspace",
      );
      const [wedding] = await session
        .select({ date: weddings.weddingDate, zone: weddings.timeZone })
        .from(weddings)
        .where(eq(weddings.id, weddingId));
      if (!wedding) throw new PlanningUnavailableError("access_denied");
      const today = weddingLocalDate(now, wedding.zone);
      if (input.expectedToday && input.expectedToday !== today)
        throw new PlanningUnavailableError("conflict");
      const filters = input.filters ?? {};
      const page = await timelinePage(session, {
        actorId,
        weddingId,
        workspace,
        canEdit,
        today,
        locale,
        filters,
        after: input.after,
      });
      const tasks = await session
        .select({
          id: planningTasks.id,
          title: planningTasks.title,
          description: planningTasks.description,
          date: planningTasks.dueDate,
          status: planningTasks.status,
          phaseId: planningTasks.phaseId,
          phase: taskPhases.name,
          ownerId: weddingMemberships.id,
          owner: user.name,
          version: planningTasks.version,
          createdAt: planningTasks.createdAt,
        })
        .from(planningTasks)
        .leftJoin(
          weddingMemberships,
          eq(weddingMemberships.id, planningTasks.ownerMembershipId),
        )
        .leftJoin(user, eq(user.id, weddingMemberships.actorId))
        .leftJoin(taskPhases, eq(taskPhases.id, planningTasks.phaseId))
        .where(
          and(
            inArray(planningTasks.id, page.ids),
            eq(planningTasks.weddingId, weddingId),
            eq(planningTasks.lifecycle, "active"),
            workspace ? undefined : eq(weddingMemberships.actorId, actorId),
          ),
        );
      const milestones = workspace
        ? await session
            .select({
              id: planningMilestones.id,
              title: planningMilestones.title,
              description: planningMilestones.description,
              date: planningMilestones.plannedDate,
              status: planningMilestones.status,
              phaseId: planningMilestones.phaseId,
              phase: milestonePhases.name,
              phaseKind: milestonePhases.kind,
              lifecycle: planningMilestones.lifecycle,
              version: planningMilestones.version,
              createdAt: planningMilestones.createdAt,
              trashedAt: planningMilestones.trashedAt,
            })
            .from(planningMilestones)
            .leftJoin(
              milestonePhases,
              eq(milestonePhases.id, planningMilestones.phaseId),
            )
            .where(
              and(
                eq(planningMilestones.weddingId, weddingId),
                inArray(planningMilestones.id, page.ids),
              ),
            )
        : [];
      const phases = workspace
        ? await session
            .select({
              id: milestonePhases.id,
              name: milestonePhases.name,
              kind: milestonePhases.kind,
              status: milestonePhases.status,
              trashedAt: milestonePhases.trashedAt,
              assignedCount: sql<number>`(SELECT count(*)::integer FROM planning_milestones pm WHERE pm.wedding_id=${weddingId} AND pm.phase_id=${milestonePhases.id})`,
              position: milestonePhases.position,
              version: milestonePhases.version,
            })
            .from(milestonePhases)
            .where(
              and(
                eq(milestonePhases.weddingId, weddingId),
                filters.section === "phases" || filters.section === "trash"
                  ? inArray(milestonePhases.id, page.ids)
                  : sql`${milestonePhases.status} <> 'trashed'`,
              ),
            )
            .orderBy(asc(milestonePhases.position), asc(milestonePhases.name))
            .limit(50)
        : [];
      // Assigned-only viewers need provenance for exactly the tasks returned
      // above (including localization), never the wedding-wide template set.
      const provenance =
        workspace || tasks.length
          ? await session
              .select()
              .from(planningStarterEntries)
              .where(
                and(
                  eq(planningStarterEntries.weddingId, weddingId),
                  workspace
                    ? undefined
                    : inArray(
                        planningStarterEntries.recordId,
                        tasks.map((task) => task.id),
                      ),
                ),
              )
          : [];
      const entriesById = new Map(
        provenance.map((entry) => [entry.recordId, entry]),
      );
      const titleFor = (id: string, title: string) =>
        starterLabel(title, entriesById.get(id)?.entryKey, locale);
      const suggestion = (id: string) => {
        const entry = entriesById.get(id);
        return entry?.offsetDays != null && wedding.date
          ? {
              date: suggestedPlanningDate(wedding.date, entry.offsetDays),
              custom: entry.customDate,
            }
          : null;
      };
      const milestoneIds = milestones
        .filter((m) => m.lifecycle === "active")
        .map((m) => m.id);
      const linkResult = milestoneIds.length
        ? await session.execute(sql`
        SELECT m.id AS "milestoneId", l.id AS "taskId", l.title, l.total FROM planning_milestones m
        CROSS JOIN LATERAL (
          SELECT t.id,t.title,count(*) over()::int total FROM milestone_task_links edge
          JOIN planning_tasks t ON edge.task_id=t.id AND t.wedding_id=edge.wedding_id AND t.lifecycle='active'
          WHERE edge.wedding_id=m.wedding_id AND edge.milestone_id=m.id
          ORDER BY t.title,t.id LIMIT 8
        ) l WHERE m.wedding_id=${weddingId} AND ${inArray(sql`m.id`, milestoneIds)}`)
        : null;
      const linkRows =
        (
          linkResult as unknown as {
            rows: {
              milestoneId: string;
              taskId: string;
              title: string;
              total: number;
            }[];
          } | null
        )?.rows ?? [];
      const links = new Map<string, Array<{ id: string; title: string }>>();
      const linkCounts = new Map<string, number>();
      for (const link of linkRows) {
        const records = links.get(link.milestoneId) ?? [];
        records.push({
          id: link.taskId,
          title: titleFor(link.taskId, link.title),
        });
        links.set(link.milestoneId, records);
        linkCounts.set(link.milestoneId, link.total);
      }
      const dates = [
        ...new Set(
          [
            ...tasks.map((t) => t.date),
            ...milestones.map((m) => m.date),
          ].filter((d): d is string => !!d),
        ),
      ];
      const dayOrders =
        canEdit && dates.length
          ? await session
              .select({
                day: timelineDayOrders.day,
                version: timelineDayOrders.version,
              })
              .from(timelineDayOrders)
              .where(
                and(
                  eq(timelineDayOrders.weddingId, weddingId),
                  inArray(timelineDayOrders.day, dates),
                ),
              )
          : [];
      const active = [
        ...tasks.map((row) => ({ ...row, kind: "task" as const })),
        ...milestones
          .filter((row) => row.lifecycle === "active")
          .map((row) => ({
            ...row,
            kind: "milestone" as const,
            owner: null,
            ownerId: null,
          })),
      ];
      const positions = new Map(page.ids.map((id, i) => [id, i]));
      active.sort((a, b) => positions.get(a.id)! - positions.get(b.id)!);
      const canRequest = (trashedAt: Date | null) =>
        !!trashedAt && now.getTime() < trashedAt.getTime() + 30 * 86400000;
      return {
        next: page.next,
        options: page.options,
        scope: loaded.permissionScopeVersion,
        today,
        canEdit,
        weddingDate: wedding.date,
        canApplyStarter:
          canEdit &&
          starterCatalog.some(
            (entry) =>
              (entry.kind === "task" || !!wedding.date) &&
              !provenance.some((row) => row.entryKey === entry.key),
          ),
        draftMilestones:
          workspace && !wedding.date
            ? starterCatalog
                .filter(
                  (entry) =>
                    entry.kind === "milestone" &&
                    !provenance.some((row) => row.entryKey === entry.key),
                )
                .map((entry) => starterLabel(entry.title, entry.key, locale))
            : [],
        items: active.map((row) => ({
          id: row.id,
          kind: row.kind,
          title: titleFor(row.id, row.title),
          description: row.description,
          date: row.date,
          status: row.status as PlanningTaskStatus,
          phaseId: row.phaseId,
          phase:
            row.kind === "milestone" &&
            row.phaseKind === "suggested" &&
            row.phaseId &&
            row.phase
              ? titleFor(row.phaseId, row.phase)
              : row.phase,
          owner: row.owner,
          ownerId: row.ownerId,
          suggestion: suggestion(row.id),
          neighbors:
            canEdit && row.date ? (page.neighbors.get(row.id) ?? null) : null,
          linkedTaskCount: linkCounts.get(row.id) ?? 0,
          linkedTasks: links.get(row.id) ?? [],
          version: row.version,
        })),
        dayVersions: canEdit
          ? Object.fromEntries(dayOrders.map((row) => [row.day, row.version]))
          : {},
        phases: phases
          .filter((row) => row.status !== "trashed" || canEdit)
          .map((row) => ({
            id: row.id,
            name:
              row.kind === "suggested" ? titleFor(row.id, row.name) : row.name,
            kind: row.kind,
            status: row.status,
            position: row.position,
            version: row.version,
            assignedCount: row.assignedCount,
            canRequest: canRequest(row.trashedAt),
          })),
        trashedMilestones: canEdit
          ? milestones
              .filter((row) => row.lifecycle === "trashed")
              .map((row) => ({
                id: row.id,
                title: titleFor(row.id, row.title),
                version: row.version,
                canRequest: canRequest(row.trashedAt),
              }))
          : [],
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
