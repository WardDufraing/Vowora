import {
  decisionAttentionSchema,
  decisionBoardSchema,
  decisionDetailSchema,
  decisionSharesSchema,
  decisionShareCommandSchema,
  createDecisionSchema,
  updateDecisionSchema,
  decisionSchema,
  decisionPageSchema,
  decisionHistorySchema,
  decisionCategoryCommandSchema,
  decisionCatalogSchema,
} from "./decisions.js";
export * from "./decisions.js";
import {
  guestCollectionSchema,
  guestFilterSchema,
  guestExportSchema,
  guestGroupSchema,
  createGuestGroupSchema,
  updateGuestGroupSchema,
} from "./guests.js";
export * from "./guests.js";
export * from "./guest-labels.js";
import {
  guestCatalogSchema,
  guestLabelCommandSchema,
  guestLabelResultSchema,
} from "./guest-labels.js";
import { z } from "zod";
import {
  archiveContactSchema,
  createContactSchema,
  updateContactSchema,
  contactViewSchema,
  contactQuerySchema,
  vendorContactChangeSchema,
  vendorContactsSchema,
} from "./contacts.js";

export const correlationIdSchema = z.uuid().describe("Request correlation ID");

export const responseMetadataSchema = z
  .object({ correlationId: correlationIdSchema })
  .strict();

export const apiRootResponseSchema = z
  .object({
    data: z
      .object({
        name: z.literal("Vowora API"),
        version: z.literal("v1"),
        status: z.literal("ok"),
        links: z
          .object({
            auth: z.literal("/api/v1/auth/get-session"),
            health: z.literal("/api/v1/health"),
            openapi: z.literal("/api/v1/openapi.json"),
          })
          .strict(),
      })
      .strict(),
    meta: responseMetadataSchema,
  })
  .strict()
  .describe("API v1 root response");

export const healthResponseSchema = z
  .object({
    data: z
      .object({
        service: z.literal("vowora-api"),
        version: z.literal("v1"),
        status: z.literal("ok"),
      })
      .strict(),
    meta: responseMetadataSchema,
  })
  .strict()
  .describe("API v1 liveness response");

export const problemDetailsSchema = z
  .object({
    type: z.url(),
    title: z.string().min(1),
    status: z.int().min(400).max(599),
    detail: z.string().min(1),
    instance: z.string().startsWith("/"),
    code: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    correlationId: correlationIdSchema,
  })
  .strict()
  .describe("RFC 9457 Problem Details response");

export const passwordRecoveryAcknowledgementSchema = z
  .object({
    status: z.literal(true),
    message: z.string().min(1),
  })
  .strict()
  .describe("Enumeration-safe password recovery acknowledgement");

export const passwordResetResponseSchema = z
  .object({ status: z.literal(true) })
  .strict()
  .describe("Successful password reset response");

export const accountSessionSchema = z
  .object({
    id: z.uuidv7(),
    current: z.boolean(),
    device: z.string().min(1).max(100),
    createdAt: z.iso.datetime(),
    lastActiveAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })
  .strict()
  .describe("Privacy-minimized account session");

export const accountSessionsResponseSchema = z
  .object({
    data: z.array(accountSessionSchema),
    meta: responseMetadataSchema,
  })
  .strict()
  .describe("Active account sessions response");

const supportedTimeZoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value }).format();
      return true;
    } catch {
      return false;
    }
  }, "Unsupported IANA time zone");

export const createWeddingRequestSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(120),
    weddingDate: z.iso.date().nullable(),
    timeZone: supportedTimeZoneSchema,
  })
  .describe("Couple self-service wedding workspace creation request");

export const updateWeddingSettingsRequestSchema = z
  .strictObject({
    expectedVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(120),
    weddingDate: z.iso.date().nullable(),
    timeZone: supportedTimeZoneSchema,
  })
  .describe("Optimistic wedding workspace settings update");

export const weddingSchema = z
  .strictObject({
    id: z.uuidv7(),
    name: z.string().min(1).max(120),
    weddingDate: z.iso.date().nullable(),
    timeZone: supportedTimeZoneSchema,
    settingsVersion: z.number().int().positive(),
  })
  .describe("Wedding workspace settings");

export const weddingResponseSchema = z
  .strictObject({
    data: weddingSchema,
    meta: responseMetadataSchema.extend({ replayed: z.boolean().optional() }),
  })
  .describe("Wedding workspace response");

export const createPartnerInvitationRequestSchema = z
  .strictObject({
    email: z.email().max(320),
    locale: z.enum(["en", "nl", "fr", "de"]),
  })
  .describe("Issue a single-use second-partner invitation");

export const weddingInvitationSchema = z.strictObject({
  id: z.uuidv7(),
  weddingId: z.uuidv7(),
  invitedEmail: z.email(),
  role: z.literal("partner"),
  status: z.enum(["pending", "accepted", "revoked", "replaced"]),
  expiresAt: z.iso.datetime(),
  reminderAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});

export const partnerInvitationResponseSchema = z.strictObject({
  data: weddingInvitationSchema.extend({
    acceptancePath: z.string().startsWith("/invitations/"),
  }),
  meta: responseMetadataSchema,
});

export const partnerInvitationsResponseSchema = z.strictObject({
  data: z.array(weddingInvitationSchema),
  meta: responseMetadataSchema,
});

export const acceptPartnerInvitationRequestSchema = z.strictObject({
  accept: z.literal(true),
});

export const acceptPartnerInvitationResponseSchema = z.strictObject({
  data: z.strictObject({ weddingId: z.uuidv7() }),
  meta: responseMetadataSchema.extend({ replayed: z.boolean() }),
});

export const organizationMemberSchema = z.strictObject({
  id: z.uuidv7(),
  actorId: z.uuidv7(),
  name: z.string().min(1).max(100),
  email: z.email().max(320),
  role: z.enum(["owner", "manager", "employee"]),
  status: z.enum(["active", "revoked"]),
});
export const createOrganizationRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
});
export const organizationSchema = z.strictObject({
  id: z.uuidv7(),
  name: z.string().min(1).max(120),
});
export const organizationResponseSchema = z.strictObject({
  data: organizationSchema,
  meta: responseMetadataSchema.extend({ replayed: z.boolean() }),
});
export const createOrganizationInvitationRequestSchema = z.strictObject({
  email: z.email().max(320),
  role: z.enum(["manager", "employee"]),
  locale: z.enum(["en", "nl", "fr", "de"]),
  reissueInvitationId: z.uuidv7().optional(),
});
export const organizationInvitationSchema = z.strictObject({
  id: z.uuidv7(),
  organizationId: z.uuidv7(),
  invitedEmail: z.email().max(320),
  role: z.enum(["manager", "employee"]),
  status: z.enum(["pending", "accepted", "revoked", "replaced"]),
  expiresAt: z.iso.datetime(),
  reminderAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});
export const organizationInvitationResponseSchema = z.strictObject({
  data: organizationInvitationSchema.extend({
    acceptancePath: z.string().startsWith("/organization-invitations/"),
  }),
  meta: responseMetadataSchema.extend({ replayed: z.boolean() }),
});
export const organizationInvitationsResponseSchema = z.strictObject({
  data: z.array(organizationInvitationSchema),
  meta: responseMetadataSchema,
});

export const createOrganizationPrivateNoteRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(20_000),
  weddingId: z.uuidv7().optional(),
});
export const updateOrganizationPrivateNoteRequestSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(160).optional(),
    body: z.string().trim().min(1).max(20_000).optional(),
    archive: z.literal(true).optional(),
  })
  .refine(
    (value) =>
      value.title !== undefined ||
      value.body !== undefined ||
      value.archive === true,
    { message: "At least one note change is required" },
  );
export const organizationPrivateNoteSchema = z.strictObject({
  id: z.uuidv7(),
  weddingId: z.uuidv7().nullable(),
  title: z.string().min(1).max(160),
  body: z.string().min(1).max(20_000),
  status: z.enum(["active", "archived"]),
  archivedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  editable: z.boolean(),
});
export const organizationPrivateNotesResponseSchema = z.strictObject({
  data: z.array(organizationPrivateNoteSchema),
  meta: responseMetadataSchema,
});
export const organizationPrivateNoteResponseSchema = z.strictObject({
  data: organizationPrivateNoteSchema,
  meta: responseMetadataSchema,
});
export const organizationWeddingExitRequestSchema = z.strictObject({
  mode: z.enum(["guided", "immediate"]),
  requestId: z.uuid(),
});
export const organizationWeddingExitSnapshotSchema = z.strictObject({
  accessId: z.uuidv7(),
  weddingId: z.uuidv7(),
  activeAssignmentCount: z.number().int().nonnegative(),
  leadAssigned: z.boolean(),
  pendingInvitationCount: z.number().int().nonnegative(),
  unresolvedResponsibilityCount: z.number().int().nonnegative().nullable(),
  sharedDataRetained: z.literal(true),
  privateNotesRetainedByOrganization: z.literal(true),
});
export const organizationWeddingExitPreviewResponseSchema = z.strictObject({
  data: organizationWeddingExitSnapshotSchema,
  meta: responseMetadataSchema,
});
export const organizationWeddingExitResponseSchema = z.strictObject({
  data: z.strictObject({
    id: z.uuidv7(),
    snapshot: organizationWeddingExitSnapshotSchema,
  }),
  meta: responseMetadataSchema.extend({ replayed: z.boolean() }),
});

export const planningTaskStatusSchema = z.enum([
  "not_started",
  "in_progress",
  "blocked",
  "complete",
]);
export const milestoneStatusSchema = z.enum([
  "not_started",
  "in_progress",
  "complete",
]);
const optionalTrimmedText = (maximum: number) =>
  z.string().trim().max(maximum).nullable();
const checklistMutationSchema = z.strictObject({
  id: z.uuidv7().nullable().default(null),
  label: z.string().trim().min(1).max(500),
  completed: z.boolean().default(false),
});
const checklistCreateSchema = checklistMutationSchema.extend({
  id: z.null().default(null),
});

export const createPlanningRecordRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("apply_starter_plan") }),
  z.strictObject({
    kind: z.literal("task_phase"),
    name: z.string().trim().min(1).max(80),
    position: z.number().int().nonnegative().default(0),
  }),
  z.strictObject({
    kind: z.literal("milestone_phase"),
    name: z.string().trim().min(1).max(80),
    position: z.number().int().nonnegative().default(0),
  }),
  z.strictObject({
    kind: z.literal("task"),
    title: z.string().trim().min(1).max(200),
    description: optionalTrimmedText(10_000).default(null),
    dueDate: z.iso.date().nullable().default(null),
    reminderDate: z.iso.date().nullable().default(null),
    phaseId: z.uuidv7().nullable().default(null),
    ownerMembershipId: z.uuidv7().nullable().default(null),
    collaboratorMembershipIds: z.array(z.uuidv7()).max(50).default([]),
    prerequisiteTaskIds: z.array(z.uuidv7()).max(50).default([]),
    checklist: z.array(checklistCreateSchema).max(100).default([]),
  }),
  z.strictObject({
    kind: z.literal("milestone"),
    title: z.string().trim().min(1).max(200),
    description: optionalTrimmedText(10_000).default(null),
    plannedDate: z.iso.date(),
    phaseId: z.uuidv7().nullable().default(null),
  }),
]);

export const planningCollectionQuerySchema = z.strictObject({
  taskCursor: z.string().min(40).max(2048).optional(),
  milestoneCursor: z.string().min(40).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const updatePlanningRecordRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("apply_suggested_date"),
    expectedVersion: z.number().int().positive(),
    expectedWeddingDate: z.iso.date(),
    suggestedDate: z.iso.date(),
  }),
  z.strictObject({
    kind: z.literal("milestone_task_link"),
    taskId: z.uuidv7(),
    linked: z.boolean(),
    expectedVersion: z.number().int().positive(),
  }),
  z.strictObject({
    kind: z.literal("move_day_item"),
    day: z.iso.date(),
    expectedVersion: z.number().int().nonnegative(),
    neighborId: z.uuidv7(),
    place: z.enum(["before", "after"]),
  }),
  z.strictObject({
    kind: z.literal("order_day"),
    day: z.iso.date(),
    expectedVersion: z.number().int().nonnegative(),
    recordIds: z.array(z.uuidv7()).min(2).max(10000),
  }),
  z.strictObject({
    kind: z.literal("request_permanent_deletion"),
    target: z.enum(["milestone", "milestone_phase"]),
    expectedVersion: z.number().int().positive(),
    confirmed: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal("task_phase"),
    expectedVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(80),
    position: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("milestone_phase"),
    expectedVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(80),
    position: z.number().int().nonnegative(),
    hidden: z.boolean(),
    confirmedAssignmentCount: z.number().int().nonnegative().optional(),
    lifecycle: z.enum(["active", "trashed"]),
  }),
  z.strictObject({
    kind: z.literal("task"),
    expectedVersion: z.number().int().positive(),
    title: z.string().trim().min(1).max(200),
    description: optionalTrimmedText(10_000),
    dueDate: z.iso.date().nullable(),
    reminderDate: z.iso.date().nullable().optional(),
    phaseId: z.uuidv7().nullable(),
    ownerMembershipId: z.uuidv7().nullable(),
    collaboratorMembershipIds: z.array(z.uuidv7()).max(50).optional(),
    prerequisiteTaskIds: z.array(z.uuidv7()).max(50).optional(),
    checklist: z.array(checklistMutationSchema).max(100).optional(),
    confirmIncompleteChecklist: z.boolean().default(false),
    status: planningTaskStatusSchema,
    blockedReason: z.string().trim().min(1).max(500).nullable(),
    lifecycle: z.enum(["active", "archived"]),
  }),
  z.strictObject({
    kind: z.literal("milestone"),
    expectedVersion: z.number().int().positive(),
    title: z.string().trim().min(1).max(200),
    description: optionalTrimmedText(10_000),
    plannedDate: z.iso.date(),
    phaseId: z.uuidv7().nullable(),
    status: milestoneStatusSchema,
    lifecycle: z.enum(["active", "trashed"]),
  }),
]);

export const taskPhaseSchema = z.strictObject({
  id: z.uuidv7(),
  name: z.string().min(1).max(80),
  position: z.number().int().nonnegative(),
  version: z.number().int().positive(),
});
export const milestonePhaseSchema = taskPhaseSchema.extend({
  kind: z.enum(["suggested", "custom"]),
  hidden: z.boolean(),
  lifecycle: z.enum(["active", "trashed"]),
});
export const planningTaskSchema = z.strictObject({
  id: z.uuidv7(),
  title: z.string().min(1).max(200),
  description: z.string().max(10_000).nullable(),
  dueDate: z.iso.date().nullable(),
  reminderDate: z.iso.date().nullable(),
  overdue: z.boolean(),
  phaseId: z.uuidv7().nullable(),
  owner: z
    .strictObject({
      membershipId: z.uuidv7(),
      name: z.string().min(1).max(100),
    })
    .nullable(),
  status: planningTaskStatusSchema,
  blockedReason: z.string().min(1).max(500).nullable(),
  lifecycle: z.enum(["active", "archived"]),
  completedAt: z.iso.datetime().nullable(),
  checklist: z.array(
    z.strictObject({
      id: z.uuidv7(),
      label: z.string().min(1).max(500),
      completed: z.boolean(),
      position: z.number().int().nonnegative(),
    }),
  ),
  checklistProgress: z.strictObject({
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  collaborators: z.array(
    z.strictObject({
      membershipId: z.uuidv7(),
      name: z.string().min(1).max(100),
    }),
  ),
  prerequisites: z.array(
    z.strictObject({
      taskId: z.uuidv7(),
      title: z.string().min(1).max(200),
      status: planningTaskStatusSchema,
      overdue: z.boolean(),
      unresolved: z.boolean(),
    }),
  ),
  activity: z.array(
    z.strictObject({
      eventType: z.string().min(1).max(160),
      occurredAt: z.iso.datetime(),
      actorId: z.uuidv7(),
      metadata: z.record(z.string(), z.unknown()),
    }),
  ),
  version: z.number().int().positive(),
  editable: z.boolean(),
});
export const planningMilestoneSchema = z.strictObject({
  id: z.uuidv7(),
  title: z.string().min(1).max(200),
  description: z.string().max(10_000).nullable(),
  plannedDate: z.iso.date(),
  phaseId: z.uuidv7().nullable(),
  status: milestoneStatusSchema,
  lifecycle: z.enum(["active", "trashed"]),
  version: z.number().int().positive(),
  editable: z.boolean(),
});
export const planningWorkspaceResponseSchema = z.strictObject({
  data: z.strictObject({
    taskPhases: z.array(taskPhaseSchema),
    milestonePhases: z.array(milestonePhaseSchema),
    tasks: z.array(planningTaskSchema),
    milestones: z.array(planningMilestoneSchema),
    assignableMembers: z.array(
      z.strictObject({
        membershipId: z.uuidv7(),
        name: z.string().min(1).max(100),
      }),
    ),
    canEdit: z.boolean(),
    page: z.strictObject({
      nextTaskCursor: z.string().min(40).max(2048).nullable(),
      nextMilestoneCursor: z.string().min(40).max(2048).nullable(),
    }),
  }),
  meta: responseMetadataSchema,
});
export const planningRecordResponseSchema = z.strictObject({
  data: z.union([
    z.strictObject({
      recordType: z.literal("starter_plan"),
      id: z.uuidv7(),
      created: z.number().int().nonnegative(),
    }),
    z.strictObject({
      recordType: z.literal("suggested_date"),
      id: z.uuidv7(),
      version: z.number().int().positive(),
    }),
    z.strictObject({
      recordType: z.literal("day_order"),
      id: z.uuidv7(),
      version: z.number().int().positive(),
    }),
    z.strictObject({
      recordType: z.literal("deletion_request"),
      id: z.uuidv7(),
      version: z.number().int().positive(),
    }),
    taskPhaseSchema.extend({ recordType: z.literal("task_phase") }),
    milestonePhaseSchema.extend({ recordType: z.literal("milestone_phase") }),
    planningTaskSchema.extend({ recordType: z.literal("task") }),
    planningMilestoneSchema.extend({ recordType: z.literal("milestone") }),
  ]),
  meta: responseMetadataSchema,
});

export const permissionCeilingEntrySchema = z.strictObject({
  area: z.enum([
    "settings",
    "tasks",
    "schedule",
    "guests",
    "contacts",
    "vendors",
    "budget",
    "documents",
    "notes",
    "decisions",
    "inspiration",
  ]),
  actions: z
    .array(z.enum(["view", "edit", "download_export"]))
    .min(1)
    .max(3),
});
export const createWeddingOrganizationInvitationRequestSchema = z.strictObject({
  organizationId: z.uuidv7(),
  permissionCeiling: z.array(permissionCeilingEntrySchema).max(11),
  reissueInvitationId: z.uuidv7().optional(),
});
export const weddingOrganizationInvitationSchema = z.strictObject({
  id: z.uuidv7(),
  weddingId: z.uuidv7(),
  organizationId: z.uuidv7(),
  organizationName: z.string().min(1),
  status: z.enum(["pending", "accepted", "rejected", "revoked", "replaced"]),
  permissionCeiling: z.array(permissionCeilingEntrySchema),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});
export const weddingOrganizationInvitationsResponseSchema = z.strictObject({
  data: z.array(weddingOrganizationInvitationSchema),
  meta: responseMetadataSchema,
});
export const weddingOrganizationInvitationResponseSchema = z.strictObject({
  data: weddingOrganizationInvitationSchema,
  meta: responseMetadataSchema.extend({ replayed: z.boolean().optional() }),
});
export const respondWeddingOrganizationInvitationRequestSchema = z.strictObject(
  { decision: z.enum(["accept", "reject"]) },
);
export const respondWeddingOrganizationInvitationResponseSchema =
  z.strictObject({
    data: z.strictObject({
      accepted: z.boolean(),
      access: z
        .strictObject({
          id: z.uuidv7(),
          weddingId: z.uuidv7(),
          organizationId: z.uuidv7(),
          status: z.literal("active"),
          permissionCeiling: z.array(permissionCeilingEntrySchema),
          grantedAt: z.iso.datetime(),
        })
        .optional(),
    }),
    meta: responseMetadataSchema,
  });
export const assignWeddingOrganizationStaffRequestSchema = z.strictObject({
  organizationMembershipId: z.uuidv7(),
  permissions: z.array(permissionCeilingEntrySchema).max(11),
  isLead: z.boolean().optional(),
});
export const weddingOrganizationStaffAssignmentSchema = z.strictObject({
  id: z.uuidv7(),
  accessId: z.uuidv7(),
  organizationMembershipId: z.uuidv7(),
  status: z.enum(["active", "revoked"]),
  isLead: z.boolean(),
  permissions: z.array(permissionCeilingEntrySchema),
});
export const weddingOrganizationStaffAssignmentResponseSchema = z.strictObject({
  data: weddingOrganizationStaffAssignmentSchema,
  meta: responseMetadataSchema,
});
export const weddingOrganizationAccessManagementSchema = z.strictObject({
  id: z.uuidv7(),
  weddingId: z.uuidv7(),
  weddingName: z.string().min(1),
  status: z.literal("active"),
  permissionCeiling: z.array(permissionCeilingEntrySchema),
  assignments: z.array(
    z.strictObject({
      id: z.uuidv7(),
      organizationMembershipId: z.uuidv7(),
      role: z.enum(["owner", "manager", "employee"]),
      status: z.literal("active"),
      isLead: z.boolean(),
      permissions: z.array(permissionCeilingEntrySchema),
      absenceStartsAt: z.iso.datetime().nullable(),
      absenceEndsAt: z.iso.datetime().nullable(),
    }),
  ),
});
export const weddingOrganizationAccessManagementResponseSchema = z.strictObject(
  {
    data: weddingOrganizationAccessManagementSchema,
    meta: responseMetadataSchema,
  },
);
export const weddingOrganizationLeadAccessSchema = z.strictObject({
  id: z.uuidv7(),
  weddingId: z.uuidv7(),
  weddingName: z.string().min(1),
  assignments: z.array(
    z.strictObject({
      id: z.uuidv7(),
      organizationMembershipId: z.uuidv7(),
      isLead: z.boolean(),
      absenceStartsAt: z.iso.datetime().nullable().optional(),
      absenceEndsAt: z.iso.datetime().nullable().optional(),
    }),
  ),
});
export const weddingOrganizationLeadAccessResponseSchema = z.strictObject({
  data: weddingOrganizationLeadAccessSchema,
  meta: responseMetadataSchema,
});
export const weddingOrganizationPartnerAccessResponseSchema = z.strictObject({
  data: z.strictObject({
    id: z.uuidv7(),
    organizationId: z.uuidv7(),
    organizationName: z.string().min(1),
    permissionCeiling: z.array(permissionCeilingEntrySchema),
    assignments: z.array(
      z.strictObject({
        id: z.uuidv7(),
        organizationMembershipId: z.uuidv7(),
        name: z.string().min(1),
        role: z.enum(["owner", "manager", "employee"]),
        isLead: z.boolean(),
        active: z.boolean(),
        blocked: z.boolean(),
      }),
    ),
  }),
  meta: responseMetadataSchema,
});
export const restrictWeddingOrganizationStaffRequestSchema = z.strictObject({
  organizationMembershipId: z.uuidv7(),
  blocked: z.boolean(),
});
export const updateLeadPlannerAbsenceRequestSchema = z
  .strictObject({
    startsAt: z.iso.datetime().nullable(),
    endsAt: z.iso.datetime().nullable(),
  })
  .refine((value) => (value.startsAt === null) === (value.endsAt === null), {
    path: ["endsAt"],
  });
export const acceptOrganizationInvitationRequestSchema = z.strictObject({
  accept: z.literal(true),
});
export const acceptOrganizationInvitationResponseSchema = z.strictObject({
  data: z.strictObject({
    organizationId: z.uuidv7(),
    role: z.enum(["owner", "manager", "employee"]),
  }),
  meta: responseMetadataSchema.extend({ replayed: z.boolean() }),
});
export const organizationMembersResponseSchema = z.strictObject({
  data: z.array(organizationMemberSchema),
  meta: responseMetadataSchema,
});

export type ApiRootResponse = z.infer<typeof apiRootResponseSchema>;
export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type ProblemDetails = z.infer<typeof problemDetailsSchema>;
export type AccountSession = z.infer<typeof accountSessionSchema>;
export type AccountSessionsResponse = z.infer<
  typeof accountSessionsResponseSchema
>;
export type CreateWeddingRequest = z.infer<typeof createWeddingRequestSchema>;
export type UpdateWeddingSettingsRequest = z.infer<
  typeof updateWeddingSettingsRequestSchema
>;
export type WeddingResponse = z.infer<typeof weddingResponseSchema>;
export type CreatePartnerInvitationRequest = z.infer<
  typeof createPartnerInvitationRequestSchema
>;
export type PartnerInvitationResponse = z.infer<
  typeof partnerInvitationResponseSchema
>;
export type AcceptPartnerInvitationRequest = z.infer<
  typeof acceptPartnerInvitationRequestSchema
>;
export type OrganizationMember = z.infer<typeof organizationMemberSchema>;
export type CreateOrganizationRequest = z.infer<
  typeof createOrganizationRequestSchema
>;
export type CreateOrganizationInvitationRequest = z.infer<
  typeof createOrganizationInvitationRequestSchema
>;
export type CreateOrganizationPrivateNoteRequest = z.infer<
  typeof createOrganizationPrivateNoteRequestSchema
>;
export type UpdateOrganizationPrivateNoteRequest = z.infer<
  typeof updateOrganizationPrivateNoteRequestSchema
>;
export type OrganizationWeddingExitRequest = z.infer<
  typeof organizationWeddingExitRequestSchema
>;
export type CreatePlanningRecordRequest = z.infer<
  typeof createPlanningRecordRequestSchema
>;
export type UpdatePlanningRecordRequest = z.infer<
  typeof updatePlanningRecordRequestSchema
>;
export type PlanningWorkspace = z.infer<
  typeof planningWorkspaceResponseSchema
>["data"];
export type PermissionCeilingEntry = z.infer<
  typeof permissionCeilingEntrySchema
>;
export type CreateWeddingOrganizationInvitationRequest = z.infer<
  typeof createWeddingOrganizationInvitationRequestSchema
>;
export type RespondWeddingOrganizationInvitationRequest = z.infer<
  typeof respondWeddingOrganizationInvitationRequestSchema
>;
export type AssignWeddingOrganizationStaffRequest = z.infer<
  typeof assignWeddingOrganizationStaffRequestSchema
>;
export type RestrictWeddingOrganizationStaffRequest = z.infer<
  typeof restrictWeddingOrganizationStaffRequestSchema
>;
export type UpdateLeadPlannerAbsenceRequest = z.infer<
  typeof updateLeadPlannerAbsenceRequestSchema
>;
export type OrganizationInvitation = z.infer<
  typeof organizationInvitationSchema
>;
export type AcceptOrganizationInvitationRequest = z.infer<
  typeof acceptOrganizationInvitationRequestSchema
>;

export const decisionBoardResponseSchema = z.strictObject({
  data: decisionBoardSchema,
  meta: responseMetadataSchema,
});
export const decisionAttentionResponseSchema = z.strictObject({
  data: decisionAttentionSchema,
  meta: responseMetadataSchema,
});
export const decisionDetailResponseSchema = z.strictObject({
  data: decisionDetailSchema,
  meta: responseMetadataSchema,
});
export const decisionSharesResponseSchema = z.strictObject({
  data: decisionSharesSchema,
  meta: responseMetadataSchema,
});
export const decisionCreatedResponseSchema = z.strictObject({
  data: z.union([decisionSchema, z.strictObject({ id: z.uuidv7() })]),
  meta: responseMetadataSchema,
});
export const decisionResponseSchema = z.strictObject({
  data: decisionSchema,
  meta: responseMetadataSchema,
});
export const decisionPageResponseSchema = z.strictObject({
  data: decisionPageSchema,
  meta: responseMetadataSchema,
});
export const decisionHistoryResponseSchema = z.strictObject({
  data: decisionHistorySchema,
  meta: responseMetadataSchema,
});
export const decisionCatalogResponseSchema = z.strictObject({
  data: decisionCatalogSchema,
  meta: responseMetadataSchema,
});
export const guestLabelResponseSchema = z.strictObject({
  data: guestLabelResultSchema,
  meta: responseMetadataSchema,
});
export const guestGroupResponseSchema = z.strictObject({
  data: guestGroupSchema.extend({
    catalog: guestCatalogSchema
      .pick({ version: true, labels: true })
      .optional(),
  }),
  meta: responseMetadataSchema,
});
export const guestExportPreviewResponseSchema = z.strictObject({
  data: z.strictObject({ matchingGroups: z.int().nonnegative() }),
  meta: responseMetadataSchema,
});
export const guestCollectionResponseSchema = z.strictObject({
  data: guestCollectionSchema,
  meta: responseMetadataSchema,
});
export const contactResponseSchema = z.strictObject({
  data: contactViewSchema,
  meta: responseMetadataSchema,
});
export const contactCollectionResponseSchema = z.strictObject({
  data: z.strictObject({
    items: z.array(contactViewSchema),
    nextCursor: z.string().nullable(),
  }),
  meta: responseMetadataSchema,
});

const problemResponse = (description: string) => ({
  description,
  content: {
    "application/problem+json": {
      schema: { $ref: "#/components/schemas/ProblemDetails" },
    },
  },
});

const decisionPaths = ["weddingId", "decisionId"].map((name) => ({
  name,
  in: "path",
  required: true,
  schema: { type: "string", format: "uuid" },
}));
const decisionPagination = [
  {
    name: "limit",
    in: "query",
    schema: { type: "integer", minimum: 1, maximum: 100, default: 25 },
  },
  {
    name: "cursor",
    in: "query",
    schema: { type: "string", minLength: 1, maxLength: 2048 },
  },
];
function decisionOperation(
  operationId: string,
  response: string,
  description: string,
  input?: string,
) {
  const content = (name: string) => ({
    "application/json": { schema: { $ref: "#/components/schemas/" + name } },
  });
  return {
    operationId,
    description,
    ...(input
      ? { requestBody: { required: true, content: content(input) } }
      : {}),
    responses: {
      "400": problemResponse("Invalid decision fields or cursor."),
      "401": problemResponse("Authentication required."),
      "403": problemResponse("Decisions unavailable."),
      "409": problemResponse("Decision, category or confirmation changed."),
      "503": problemResponse("Decisions temporarily unavailable."),
      [operationId === "createDecision" ? "201" : "200"]: {
        description: "Decision result.",
        content: content(response),
      },
    },
  };
}
const guestErrors = {
  "400": problemResponse("Invalid guest group or pagination."),
  "401": problemResponse("Authentication required."),
  "403": problemResponse("Guests unavailable."),
  "503": problemResponse("Guests temporarily unavailable."),
};
function guestWrite(
  operationId: string,
  request: string,
  status: "200" | "201",
  response = "GuestGroupResponse",
) {
  return {
    operationId,
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/" + request },
        },
      },
    },
    responses: {
      ...guestErrors,
      "409": problemResponse("Guest group changed or request reused."),
      [status]: {
        description: "Guest operation result.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/" + response },
          },
        },
      },
    },
  };
}

const planningUpdateConflictResponse = {
  description:
    "The planning record changed or incomplete checklist completion needs confirmation.",
  content: {
    "application/problem+json": {
      schema: { $ref: "#/components/schemas/ProblemDetails" },
      examples: {
        optimisticConcurrency: {
          summary: "The record changed before this update.",
          value: {
            type: "https://vowora.app/problems/planning-conflict",
            title: "Planning record changed",
            status: 409,
            detail: "Reload the latest record before saving again.",
            instance:
              "/api/v1/weddings/019a1f5e-70a0-7000-8000-000000000001/planning/019a1f5e-70a0-7000-8000-000000000002",
            code: "PLANNING_CONFLICT",
            correlationId: "6f4f8aa8-9cb8-46d7-92f7-d70156ab40d2",
          },
        },
        incompleteChecklist: {
          summary: "Checklist completion needs explicit confirmation.",
          value: {
            type: "https://vowora.app/problems/planning-confirmation-required",
            title: "Confirmation required",
            status: 409,
            detail:
              "Confirm completion while checklist items remain unfinished.",
            instance:
              "/api/v1/weddings/019a1f5e-70a0-7000-8000-000000000001/planning/019a1f5e-70a0-7000-8000-000000000002",
            code: "PLANNING_CONFIRMATION_REQUIRED",
            correlationId: "6f4f8aa8-9cb8-46d7-92f7-d70156ab40d2",
          },
        },
      },
    },
  },
};

const methodNotAllowedOperation = (operationId: string) => ({
  operationId,
  responses: {
    "405": { $ref: "#/components/responses/MethodNotAllowed" },
  },
});

const notFoundOperation = (operationId: string) => ({
  operationId,
  responses: {
    "404": { $ref: "#/components/responses/ResourceNotFound" },
  },
});

const authenticationFailure = {
  $ref: "#/components/responses/AuthenticationFailed",
} as const;
const authenticationServiceFailure = {
  $ref: "#/components/responses/AuthenticationServiceFailure",
} as const;
const authenticationRateLimited = {
  $ref: "#/components/responses/AuthenticationRateLimited",
} as const;
const sessionServiceFailure = {
  $ref: "#/components/responses/SessionServiceFailure",
} as const;

const authChallengeParameter = {
  name: "x-vowora-challenge-token",
  in: "header",
  required: false,
  description:
    "Single-use challenge token supplied only after an additional-verification response.",
  schema: { type: "string", minLength: 1, maxLength: 4096 },
} as const;

const emailPasswordRequest = (includeName: boolean) => ({
  required: true,
  content: {
    "application/json": {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ...(includeName
            ? { name: { type: "string", minLength: 1, maxLength: 100 } }
            : {}),
          email: { type: "string", format: "email", maxLength: 320 },
          password: { type: "string", minLength: 12, maxLength: 128 },
          callbackURL: { type: "string", format: "uri", maxLength: 2048 },
        },
        required: [
          ...(includeName ? ["name"] : []),
          "email",
          "password",
          "callbackURL",
        ],
      },
    },
  },
});

export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Vowora API",
    version: "1.0.0",
    description: "Versioned public contract for the Vowora application API.",
  },
  paths: {
    "/api/v1": {
      get: {
        operationId: "getApiRoot",
        responses: {
          "200": {
            description: "API discovery response",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ApiRootResponse" },
              },
            },
          },
        },
      },
      post: methodNotAllowedOperation("rejectApiRootPost"),
      put: methodNotAllowedOperation("rejectApiRootPut"),
      patch: methodNotAllowedOperation("rejectApiRootPatch"),
      delete: methodNotAllowedOperation("rejectApiRootDelete"),
    },
    "/api/v1/health": {
      get: {
        operationId: "getHealth",
        responses: {
          "200": {
            description: "Application liveness response",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/HealthResponse" },
              },
            },
          },
        },
      },
      post: methodNotAllowedOperation("rejectHealthPost"),
      put: methodNotAllowedOperation("rejectHealthPut"),
      patch: methodNotAllowedOperation("rejectHealthPatch"),
      delete: methodNotAllowedOperation("rejectHealthDelete"),
    },
    "/api/v1/openapi.json": {
      get: {
        operationId: "getOpenApiDocument",
        responses: {
          "200": {
            description: "OpenAPI 3.1 document for the versioned API",
            content: {
              "application/json": {
                schema: { type: "object" },
              },
            },
          },
        },
      },
      post: methodNotAllowedOperation("rejectOpenApiDocumentPost"),
      put: methodNotAllowedOperation("rejectOpenApiDocumentPut"),
      patch: methodNotAllowedOperation("rejectOpenApiDocumentPatch"),
      delete: methodNotAllowedOperation("rejectOpenApiDocumentDelete"),
    },
    "/api/v1/auth/sign-up/email": {
      post: {
        operationId: "signUpWithEmail",
        parameters: [authChallengeParameter],
        requestBody: emailPasswordRequest(true),
        responses: {
          "200": {
            description:
              "Account accepted; verification is required before sign-in.",
            content: { "application/json": { schema: { type: "object" } } },
          },
          "400": authenticationFailure,
          "403": authenticationFailure,
          "429": authenticationRateLimited,
          "500": authenticationServiceFailure,
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/auth/sign-out": {
      post: {
        operationId: "signOut",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                additionalProperties: false,
                properties: {},
              },
            },
          },
        },
        responses: {
          "200": {
            description:
              "Current session revoked and the host-only session cookie cleared. A request with no session is acknowledged without creating one.",
            headers: {
              "Set-Cookie": {
                description:
                  "Expires the host-only, HTTP-only session cookie. No Domain attribute is set.",
                schema: { type: "string" },
              },
            },
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  properties: { success: { type: "boolean" } },
                  required: ["success"],
                },
              },
            },
          },
          "400": authenticationFailure,
          "403": authenticationFailure,
          "500": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/auth/sign-in/email": {
      post: {
        operationId: "signInWithEmail",
        parameters: [authChallengeParameter],
        requestBody: emailPasswordRequest(false),
        responses: {
          "200": {
            description: "Verified account session created.",
            headers: {
              "Set-Cookie": {
                description: "Secure, HTTP-only, host-only web session cookie.",
                schema: { type: "string" },
              },
            },
            content: { "application/json": { schema: { type: "object" } } },
          },
          "400": authenticationFailure,
          "401": authenticationFailure,
          "403": authenticationFailure,
          "429": authenticationRateLimited,
          "500": authenticationServiceFailure,
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/auth/send-verification-email": {
      post: {
        operationId: "sendVerificationEmail",
        parameters: [authChallengeParameter],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  email: { type: "string", format: "email", maxLength: 320 },
                  callbackURL: {
                    type: "string",
                    format: "uri",
                    maxLength: 2048,
                  },
                },
                required: ["email", "callbackURL"],
              },
            },
          },
        },
        responses: {
          "200": {
            description:
              "Enumeration-safe acknowledgement regardless of account existence.",
            content: { "application/json": { schema: { type: "object" } } },
          },
          "400": authenticationFailure,
          "403": authenticationFailure,
          "429": authenticationRateLimited,
          "500": authenticationServiceFailure,
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/auth/verify-email": {
      get: {
        operationId: "verifyEmail",
        parameters: [
          {
            name: "token",
            in: "query",
            required: true,
            schema: { type: "string" },
          },
          {
            name: "callbackURL",
            in: "query",
            required: false,
            schema: { type: "string", format: "uri" },
          },
        ],
        responses: {
          "302": { description: "Email verified and redirected to the app." },
          "400": authenticationFailure,
          "403": authenticationFailure,
          "500": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/auth/get-session": {
      get: {
        operationId: "getAuthenticationSession",
        responses: {
          "200": {
            description: "Current session, or null when anonymous.",
            content: {
              "application/json": {
                schema: { oneOf: [{ type: "object" }, { type: "null" }] },
              },
            },
          },
          "500": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/auth/request-password-reset": {
      post: {
        operationId: "requestPasswordReset",
        parameters: [authChallengeParameter],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  email: { type: "string", format: "email", maxLength: 320 },
                  redirectTo: {
                    type: "string",
                    format: "uri",
                    maxLength: 2048,
                  },
                },
                required: ["email", "redirectTo"],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Enumeration-safe recovery acknowledgement.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/PasswordRecoveryAcknowledgement",
                },
              },
            },
          },
          "400": authenticationFailure,
          "403": authenticationFailure,
          "429": authenticationRateLimited,
          "500": authenticationServiceFailure,
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/auth/reset-password": {
      post: {
        operationId: "resetPassword",
        parameters: [authChallengeParameter],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  token: { type: "string", minLength: 1, maxLength: 4096 },
                  newPassword: {
                    type: "string",
                    minLength: 12,
                    maxLength: 128,
                  },
                },
                required: ["token", "newPassword"],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Password reset and existing sessions revoked.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/PasswordResetResponse" },
              },
            },
          },
          "400": authenticationFailure,
          "403": authenticationFailure,
          "429": authenticationRateLimited,
          "500": authenticationServiceFailure,
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/auth/reset-password/{token}": {
      parameters: [
        {
          name: "token",
          in: "path",
          required: true,
          schema: { type: "string", minLength: 1, maxLength: 4096 },
        },
      ],
      get: {
        operationId: "openPasswordResetLink",
        parameters: [
          {
            name: "callbackURL",
            in: "query",
            required: true,
            schema: { type: "string", format: "uri", maxLength: 2048 },
          },
        ],
        responses: {
          "302": {
            description:
              "Redirect to the same-origin reset page with a valid token or safe error code.",
            headers: {
              Location: {
                description: "Same-origin password reset page.",
                schema: { type: "string", format: "uri" },
              },
            },
          },
          "400": authenticationFailure,
          "403": authenticationFailure,
          "500": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/account/sessions": {
      get: {
        operationId: "listAccountSessions",
        responses: {
          "200": {
            description: "Privacy-minimized active session list.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/AccountSessionsResponse",
                },
              },
            },
          },
          "401": authenticationFailure,
          "403": authenticationFailure,
          "500": sessionServiceFailure,
        },
      },
      delete: {
        operationId: "revokeOtherAccountSessions",
        responses: {
          "204": { description: "Other sessions revoked." },
          "401": authenticationFailure,
          "403": authenticationFailure,
          "429": authenticationRateLimited,
          "500": sessionServiceFailure,
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/account/sessions/{sessionId}": {
      parameters: [
        {
          name: "sessionId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      delete: {
        operationId: "revokeAccountSession",
        responses: {
          "204": { description: "Session revoked." },
          "401": authenticationFailure,
          "403": authenticationFailure,
          "404": { $ref: "#/components/responses/ResourceNotFound" },
          "429": authenticationRateLimited,
          "500": sessionServiceFailure,
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/weddings": {
      post: {
        operationId: "createWeddingWorkspace",
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateWeddingRequest" },
            },
          },
        },
        responses: {
          "201": {
            description: "Wedding workspace created or safely replayed.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/WeddingResponse" },
              },
            },
          },
          "400": problemResponse("The creation request is invalid."),
          "401": authenticationFailure,
          "409": problemResponse("The idempotency key conflicts."),
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/weddings/{weddingId}": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      patch: {
        operationId: "updateWeddingWorkspaceSettings",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/UpdateWeddingSettingsRequest",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Updated wedding workspace settings.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/WeddingResponse" },
              },
            },
          },
          "400": problemResponse("The settings request is invalid."),
          "401": authenticationFailure,
          "403": problemResponse("The settings request is not permitted."),
          "409": problemResponse("The settings changed before the update."),
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/weddings/{weddingId}/invitations": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      post: {
        operationId: "createPartnerInvitation",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/CreatePartnerInvitationRequest",
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Partner invitation created.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/PartnerInvitationResponse",
                },
              },
            },
          },
          "400": problemResponse("The invitation request is invalid."),
          "401": authenticationFailure,
          "403": problemResponse("The invitation request is not permitted."),
          "409": problemResponse("A partner or invitation already exists."),
          "503": authenticationServiceFailure,
        },
      },
      get: {
        operationId: "listPartnerInvitations",
        responses: {
          "200": {
            description: "Pending partner invitations.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/PartnerInvitationsResponse",
                },
              },
            },
          },
          "401": authenticationFailure,
          "403": problemResponse("Invitation management is not permitted."),
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/weddings/{weddingId}/invitations/{invitationId}": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        {
          name: "invitationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      delete: {
        operationId: "revokePartnerInvitation",
        responses: {
          "204": { description: "Pending invitation revoked." },
          "401": authenticationFailure,
          "403": problemResponse("The revocation is not permitted."),
          "404": problemResponse("The invitation is unavailable."),
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/invitations/{token}/accept": {
      parameters: [
        {
          name: "token",
          in: "path",
          required: true,
          schema: { type: "string", minLength: 32, maxLength: 256 },
        },
      ],
      post: {
        operationId: "acceptPartnerInvitation",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/AcceptPartnerInvitationRequest",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Invitation accepted or safely replayed.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/AcceptPartnerInvitationResponse",
                },
              },
            },
          },
          "400": problemResponse("Explicit acceptance is required."),
          "401": authenticationFailure,
          "403": problemResponse("Email verification is required."),
          "404": problemResponse("The invitation is unavailable."),
          "409": problemResponse("The wedding already has both partners."),
          "410": problemResponse("The invitation expired."),
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/invitations/pending/{invitationId}/accept": {
      parameters: [
        {
          name: "invitationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      post: {
        operationId: "acceptPartnerInvitationByVerifiedEmail",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/AcceptPartnerInvitationRequest",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Email invitation accepted or safely replayed.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/AcceptPartnerInvitationResponse",
                },
              },
            },
          },
          "400": problemResponse("Explicit acceptance is required."),
          "401": authenticationFailure,
          "403": problemResponse("Email verification is required."),
          "404": problemResponse("The invitation is unavailable."),
          "409": problemResponse("The wedding already has both partners."),
          "410": problemResponse("The invitation expired."),
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/organizations": {
      post: {
        operationId: "createOrganization",
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/CreateOrganizationRequest",
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Planner organization created.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/OrganizationResponse" },
              },
            },
          },
          "400": problemResponse("The request is invalid."),
          "401": authenticationFailure,
          "403": problemResponse("A verified email is required."),
          "409": problemResponse("The idempotency key conflicts."),
          "503": authenticationServiceFailure,
        },
      },
    },
    "/api/v1/weddings/{weddingId}/planner-organizations/invitations": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "listWeddingOrganizationInvitations",
        responses: {
          "200": {
            description: "Planner organization invitations.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/WeddingOrganizationInvitationsResponse",
                },
              },
            },
          },
          "401": authenticationFailure,
          "403": problemResponse("Planner access is unavailable."),
        },
      },
      post: {
        operationId: "createWeddingOrganizationInvitation",
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/CreateWeddingOrganizationInvitationRequest",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Idempotent invitation replay.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/WeddingOrganizationInvitationResponse",
                },
              },
            },
          },
          "201": {
            description: "Invitation created.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/WeddingOrganizationInvitationResponse",
                },
              },
            },
          },
          "400": problemResponse("The request is invalid."),
          "401": authenticationFailure,
          "403": problemResponse("Planner access is unavailable."),
          "409": problemResponse(
            "The invitation conflicts with current state.",
          ),
        },
      },
    },
    "/api/v1/weddings/{weddingId}/planner-organizations/invitations/{invitationId}":
      {
        parameters: [
          {
            name: "weddingId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
          {
            name: "invitationId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        delete: {
          operationId: "revokeWeddingOrganizationInvitation",
          responses: {
            "204": { description: "Pending invitation revoked." },
            "401": authenticationFailure,
            "403": problemResponse("The request could not be completed."),
            "404": problemResponse("The invitation is unavailable."),
          },
        },
      },
    "/api/v1/weddings/{weddingId}/planner-organizations/access/{accessId}": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        {
          name: "accessId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "getWeddingOrganizationPartnerAccess",
        responses: {
          "200": {
            description: "Privacy-minimized active planner access.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/WeddingOrganizationPartnerAccessResponse",
                },
              },
            },
          },
          "401": authenticationFailure,
          "403": problemResponse("Planner access is unavailable."),
          "404": problemResponse("Planner access is unavailable."),
        },
      },
      delete: {
        operationId: "revokeWeddingOrganizationAccess",
        responses: {
          "204": { description: "Planner organization access revoked." },
          "401": authenticationFailure,
          "403": problemResponse("Planner access is unavailable."),
          "404": problemResponse("Planner access is unavailable."),
        },
      },
    },
    "/api/v1/weddings/{weddingId}/planner-organizations/access/{accessId}/restrictions":
      {
        parameters: [
          {
            name: "weddingId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
          {
            name: "accessId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        patch: {
          operationId: "setWeddingOrganizationStaffRestriction",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/RestrictWeddingOrganizationStaffRequest",
                },
              },
            },
          },
          responses: {
            "200": { description: "Couple staff restriction updated." },
            "400": problemResponse("The restriction is invalid."),
            "401": authenticationFailure,
            "403": problemResponse("Planner access is unavailable."),
            "404": problemResponse("The restriction is unavailable."),
          },
        },
      },
    "/api/v1/weddings/{weddingId}/planner-organizations/access/{accessId}/absence":
      {
        parameters: [
          {
            name: "weddingId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
          {
            name: "accessId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        patch: {
          operationId: "updateLeadPlannerAbsence",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/UpdateLeadPlannerAbsenceRequest",
                },
              },
            },
          },
          responses: {
            "200": { description: "Lead planner absence updated." },
            "400": problemResponse("The absence window is invalid."),
            "401": authenticationFailure,
            "403": problemResponse("Planner access is unavailable."),
          },
        },
      },
    "/api/v1/organizations/{organizationId}/private-notes": {
      parameters: [
        {
          name: "organizationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "listOrganizationPrivateNotes",
        responses: {
          "200": {
            description: "Organization-private notes.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/OrganizationPrivateNotesResponse",
                },
              },
            },
          },
          "401": authenticationFailure,
          "403": problemResponse("Organization access is unavailable."),
        },
      },
      post: {
        operationId: "createOrganizationPrivateNote",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/CreateOrganizationPrivateNoteRequest",
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Organization-private note created.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/OrganizationPrivateNoteResponse",
                },
              },
            },
          },
          "400": problemResponse("The note is invalid."),
          "401": authenticationFailure,
          "403": problemResponse("Organization access is unavailable."),
        },
      },
    },
    "/api/v1/organizations/{organizationId}/private-notes/{noteId}": {
      parameters: [
        {
          name: "organizationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        {
          name: "noteId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      patch: {
        operationId: "updateOrganizationPrivateNote",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/UpdateOrganizationPrivateNoteRequest",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Organization-private note updated or archived.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/OrganizationPrivateNoteResponse",
                },
              },
            },
          },
          "400": problemResponse("The note change is invalid."),
          "401": authenticationFailure,
          "403": problemResponse("The note is unavailable."),
          "409": problemResponse("The note is already archived."),
        },
      },
    },
    "/api/v1/organizations/{organizationId}/wedding-access/{accessId}/handover":
      {
        parameters: [
          {
            name: "organizationId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
          {
            name: "accessId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        get: {
          operationId: "previewOrganizationWeddingExit",
          parameters: [
            {
              name: "mode",
              in: "query",
              required: true,
              schema: { type: "string", enum: ["guided", "immediate"] },
            },
          ],
          responses: {
            "200": {
              description: "Current generated handover consequences.",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/OrganizationWeddingExitPreviewResponse",
                  },
                },
              },
            },
            "400": problemResponse("The exit mode is invalid."),
            "401": authenticationFailure,
            "403": problemResponse("Planner access is unavailable."),
          },
        },
        post: {
          operationId: "completeOrganizationWeddingExit",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/OrganizationWeddingExitRequest",
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Organization wedding access ended.",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/OrganizationWeddingExitResponse",
                  },
                },
              },
            },
            "400": problemResponse("The exit request is invalid."),
            "401": authenticationFailure,
            "403": problemResponse("Planner access is unavailable."),
            "409": problemResponse("The exit conflicts with current access."),
          },
        },
      },
    "/api/v1/organizations/{organizationId}/wedding-invitations": {
      parameters: [
        {
          name: "organizationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "listOrganizationWeddingInvitations",
        responses: {
          "200": { description: "Pending wedding invitations." },
          "401": authenticationFailure,
          "403": problemResponse("Invitations are unavailable."),
        },
      },
    },
    "/api/v1/organizations/{organizationId}/wedding-invitations/{invitationId}":
      {
        parameters: [
          {
            name: "organizationId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
          {
            name: "invitationId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        patch: {
          operationId: "respondWeddingOrganizationInvitation",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/RespondWeddingOrganizationInvitationRequest",
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Invitation accepted or rejected.",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/RespondWeddingOrganizationInvitationResponse",
                  },
                },
              },
            },
            "400": problemResponse("The response is invalid."),
            "401": authenticationFailure,
            "403": problemResponse("The response is not permitted."),
            "409": problemResponse("The invitation is unavailable."),
          },
        },
      },
    "/api/v1/organizations/{organizationId}/wedding-access/{accessId}/staff": {
      parameters: [
        {
          name: "organizationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        {
          name: "accessId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "getWeddingOrganizationStaffAssignments",
        responses: {
          "200": {
            description: "Active organization wedding access and assignments.",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    {
                      $ref: "#/components/schemas/WeddingOrganizationAccessManagementResponse",
                    },
                    {
                      $ref: "#/components/schemas/WeddingOrganizationLeadAccessResponse",
                    },
                  ],
                },
              },
            },
          },
          "401": authenticationFailure,
          "404": problemResponse("Planner access is unavailable."),
        },
      },
      post: {
        operationId: "assignWeddingOrganizationStaff",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/AssignWeddingOrganizationStaffRequest",
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Organization staff assigned to wedding.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/WeddingOrganizationStaffAssignmentResponse",
                },
              },
            },
          },
          "401": authenticationFailure,
          "403": problemResponse("The assignment is not permitted."),
          "409": problemResponse(
            "The assignment conflicts with current access.",
          ),
        },
      },
    },
    "/api/v1/organizations/{organizationId}/wedding-access/{accessId}/staff/{assignmentId}":
      {
        parameters: [
          {
            name: "organizationId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
          {
            name: "accessId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
          {
            name: "assignmentId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        delete: {
          operationId: "removeWeddingOrganizationStaff",
          responses: {
            "204": { description: "Organization staff removed from wedding." },
            "401": authenticationFailure,
            "403": problemResponse("The assignment is not permitted."),
            "404": problemResponse("The assignment is unavailable."),
          },
        },
      },
    "/api/v1/organizations/{organizationId}/staff": {
      parameters: [
        {
          name: "organizationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "listOrganizationStaff",
        responses: {
          "200": {
            description: "Organization staff.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/OrganizationMembersResponse",
                },
              },
            },
          },
          "401": authenticationFailure,
          "403": problemResponse("Organization access is unavailable."),
        },
      },
    },
    "/api/v1/organizations/{organizationId}/staff/{membershipId}": {
      parameters: [
        {
          name: "organizationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        {
          name: "membershipId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      delete: {
        operationId: "deactivateOrganizationStaff",
        responses: {
          "200": { description: "Staff member deactivated." },
          "401": authenticationFailure,
          "403": problemResponse("The staff change is not permitted."),
        },
      },
    },
    "/api/v1/organizations/{organizationId}/invitations": {
      parameters: [
        {
          name: "organizationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "listOrganizationInvitations",
        responses: {
          "200": {
            description: "Pending staff invitations.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/OrganizationInvitationsResponse",
                },
              },
            },
          },
          "401": authenticationFailure,
          "403": problemResponse("Invitation management is unavailable."),
        },
      },
      post: {
        operationId: "createOrganizationInvitation",
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/CreateOrganizationInvitationRequest",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Existing staff invitation returned for a retry.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/OrganizationInvitationResponse",
                },
              },
            },
          },
          "201": {
            description: "Staff invitation created.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/OrganizationInvitationResponse",
                },
              },
            },
          },
          "400": problemResponse("The request is invalid."),
          "401": authenticationFailure,
          "403": problemResponse("Invitation management is unavailable."),
          "409": problemResponse(
            "The invitation conflicts with current state.",
          ),
        },
      },
    },
    "/api/v1/organizations/{organizationId}/invitations/{invitationId}": {
      parameters: [
        {
          name: "organizationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        {
          name: "invitationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      delete: {
        operationId: "revokeOrganizationInvitation",
        responses: {
          "204": { description: "Pending invitation revoked." },
          "401": authenticationFailure,
          "403": problemResponse("The request could not be completed."),
          "404": problemResponse("The invitation is unavailable."),
        },
      },
    },
    "/api/v1/organization-invitations/{token}/accept": {
      parameters: [
        {
          name: "token",
          in: "path",
          required: true,
          schema: { type: "string", minLength: 32, maxLength: 256 },
        },
      ],
      post: {
        operationId: "acceptOrganizationInvitation",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/AcceptOrganizationInvitationRequest",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Invitation accepted or safely replayed.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/AcceptOrganizationInvitationResponse",
                },
              },
            },
          },
          "400": problemResponse("Explicit acceptance is required."),
          "401": authenticationFailure,
          "403": problemResponse("The invitation is unavailable."),
          "404": problemResponse("The invitation is unavailable."),
        },
      },
    },
    "/api/v1/organization-invitations/pending/{invitationId}/accept": {
      parameters: [
        {
          name: "invitationId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      post: {
        operationId: "acceptOrganizationInvitationByVerifiedEmail",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/AcceptOrganizationInvitationRequest",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Email invitation accepted or safely replayed.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/AcceptOrganizationInvitationResponse",
                },
              },
            },
          },
          "400": problemResponse("Explicit acceptance is required."),
          "401": authenticationFailure,
          "403": problemResponse("The invitation is unavailable."),
          "404": problemResponse("The invitation is unavailable."),
        },
      },
    },
    "/api/v1/weddings/{weddingId}/vendors/{vendorId}/contacts": {
      parameters: ["weddingId", "vendorId"].map((name) => ({
        name,
        in: "path",
        required: true,
        schema: { type: "string", format: "uuid" },
      })),
      get: {
        operationId: "readVendorContacts",
        description:
          "Resolve visible linked contact records and designations. Vendor editors also receive the relationship version and indicators for designations needing review.",
        responses: {
          "200": {
            description: "Visible vendor contacts.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/VendorContactsResponse" },
              },
            },
          },
          "400": problemResponse("Invalid identifiers."),
          "401": authenticationFailure,
          "403": problemResponse("Vendor unavailable."),
          "503": problemResponse("Contacts temporarily unavailable."),
        },
      },
    },
    "/api/v1/weddings/{weddingId}/vendors/{vendorId}/contacts/{contactId}": {
      parameters: ["weddingId", "vendorId", "contactId"].map((name) => ({
        name,
        in: "path",
        required: true,
        schema: { type: "string", format: "uuid" },
      })),
      patch: {
        operationId: "changeVendorContact",
        description:
          "Link, unlink, change a role or explicitly set a designation with vendor Edit and contact View.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/VendorContactChange" },
            },
          },
        },
        responses: {
          "200": {
            description: "Updated relationship version.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/VendorContactVersionResponse",
                },
              },
            },
          },
          "400": problemResponse("Invalid contact relationship."),
          "401": authenticationFailure,
          "403": problemResponse("Vendor or contact unavailable."),
          "409": problemResponse("Reload the vendor contacts."),
          "503": problemResponse("Contacts temporarily unavailable."),
        },
      },
    },
    "/api/v1/weddings/{weddingId}/decisions": {
      parameters: decisionPaths.slice(0, 1),
      get: {
        ...decisionOperation(
          "listDecisions",
          "DecisionPageResponse",
          "Open and Deferred by due date, then Decided and Cancelled. Includes current category names, counts and catalog version.",
        ),
        parameters: decisionPagination,
      },
      post: decisionOperation(
        "createDecision",
        "DecisionCreatedResponse",
        "Create a couple-owned decision. Scoped creators receive only the ID. Guest group links require current Guests View.",
        "CreateDecision",
      ),
    },
    "/api/v1/weddings/{weddingId}/decisions/attention": {
      parameters: decisionPaths.slice(0, 1),
      get: decisionOperation(
        "decisionAttention",
        "DecisionAttentionResponse",
        "All visible Open and Deferred decisions, ordered by due or follow-up date.",
      ),
    },
    "/api/v1/weddings/{weddingId}/decisions/board": {
      parameters: decisionPaths.slice(0, 1),
      get: {
        ...decisionOperation(
          "decisionBoard",
          "DecisionBoardResponse",
          "Chronological decision page with the current permission to link a guest group when creating a decision.",
        ),
        parameters: decisionPagination,
      },
    },
    "/api/v1/weddings/{weddingId}/decisions/categories": {
      parameters: decisionPaths.slice(0, 1),
      post: decisionOperation(
        "manageDecisionCategories",
        "DecisionCatalogResponse",
        "Confirm the current category name and number of affected decisions before moving a custom category to trash.",
        "DecisionCategoryCommand",
      ),
    },
    "/api/v1/weddings/{weddingId}/decisions/{decisionId}": {
      parameters: decisionPaths,
      get: decisionOperation(
        "readDecision",
        "DecisionResponse",
        "Read the current decision.",
      ),
      patch: decisionOperation(
        "updateDecision",
        "DecisionResponse",
        "For Deferred, dueDate replaces the original date with the optional follow-up date. Reopen Decided to Open before another transition. A Decided outcome is a current option or custom value.",
        "UpdateDecision",
      ),
      delete: {
        ...decisionOperation(
          "cancelDecision",
          "DecisionResponse",
          "Cancel a decision and its pending reminder, preserving the record and history. Supply the quoted current version.",
        ),
        parameters: [
          {
            name: "If-Match",
            in: "header",
            required: true,
            schema: { type: "string", pattern: '^"[1-9][0-9]*"$' },
          },
        ],
      },
    },
    "/api/v1/weddings/{weddingId}/decisions/{decisionId}/detail": {
      parameters: decisionPaths,
      get: {
        ...decisionOperation(
          "decisionDetail",
          "DecisionDetailResponse",
          "Decision with paginated history, category labels, permitted links and manager-only sharing controls in one snapshot.",
        ),
        parameters: decisionPagination,
      },
    },
    "/api/v1/weddings/{weddingId}/decisions/{decisionId}/shares": {
      parameters: decisionPaths,
      get: decisionOperation(
        "readDecisionShares",
        "DecisionSharesResponse",
        "Show members and effective record permissions to authorized decision-makers.",
      ),
      post: decisionOperation(
        "changeDecisionShare",
        "DecisionSharesResponse",
        "Share or unshare within area permissions. Alongside the required share version, send expectedAccess and expectedResult together to bind both sides of a confirmation.",
        "DecisionShareCommand",
      ),
    },
    "/api/v1/weddings/{weddingId}/decisions/{decisionId}/history": {
      parameters: decisionPaths,
      get: {
        ...decisionOperation(
          "readDecisionHistory",
          "DecisionHistoryResponse",
          "Changes visible to current decision viewers, newest first.",
        ),
        parameters: decisionPagination,
      },
    },
    "/api/v1/weddings/{weddingId}/guests": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "listGuestGroups",
        parameters: [
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 100, default: 25 },
          },
          {
            name: "cursor",
            in: "query",
            schema: { type: "string", minLength: 1, maxLength: 2048 },
          },
        ],
        responses: {
          ...guestErrors,
          "200": {
            description:
              "Guest groups in alphabetical order with totals across all pages.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/GuestCollectionResponse",
                },
              },
            },
          },
        },
      },
      post: guestWrite("createGuestGroup", "CreateGuestGroup", "201"),
    },
    "/api/v1/weddings/{weddingId}/guests/filter": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 100, default: 25 },
        },
        {
          name: "cursor",
          in: "query",
          schema: { type: "string", minLength: 1, maxLength: 2048 },
        },
      ],
      post: guestWrite(
        "filterGuestGroups",
        "GuestLabelFilter",
        "200",
        "GuestCollectionResponse",
      ),
    },
    "/api/v1/weddings/{weddingId}/guests/export-preview": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      post: {
        ...guestWrite(
          "previewGuestExport",
          "GuestExport",
          "200",
          "GuestExportPreviewResponse",
        ),
        description:
          "Requires Guests View and Download/Export. Counts all matching groups without generating a file or granting future access.",
      },
    },
    "/api/v1/weddings/{weddingId}/guests/labels": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      post: guestWrite(
        "manageGuestLabels",
        "GuestLabelCommand",
        "200",
        "GuestLabelResponse",
      ),
    },
    "/api/v1/weddings/{weddingId}/guests/{groupId}": {
      parameters: ["weddingId", "groupId"].map((name) => ({
        name,
        in: "path",
        required: true,
        schema: { type: "string", format: "uuid" },
      })),
      get: {
        operationId: "readGuestGroup",
        responses: {
          ...guestErrors,
          "200": {
            description: "Current guest group for reviewing conflicts.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/GuestGroupResponse" },
              },
            },
          },
        },
      },
      patch: guestWrite("updateGuestGroup", "UpdateGuestGroup", "200"),
    },
    "/api/v1/weddings/{weddingId}/contacts": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "listWeddingContacts",
        description: "First page of active visible contacts.",

        responses: {
          "200": {
            description: "First page of active visible contacts.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/ContactCollectionResponse",
                },
              },
            },
          },
          "400": problemResponse("Invalid contact input."),
          "401": authenticationFailure,
          "403": problemResponse("The requested contacts are unavailable."),
          "503": problemResponse("Contacts are temporarily unavailable."),
        },
      },
      post: {
        operationId: "createWeddingContact",
        description: "Create a manual contact.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateContact" },
            },
          },
        },
        responses: {
          "201": {
            description: "Create a manual contact.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ContactResponse" },
              },
            },
          },
          "400": problemResponse("Invalid contact input."),
          "401": authenticationFailure,
          "403": problemResponse("The requested contacts are unavailable."),
          "409": problemResponse(
            "Request conflicts with current contact state.",
          ),
          "503": problemResponse("Contacts are temporarily unavailable."),
        },
      },
    },
    "/api/v1/weddings/{weddingId}/contacts/search": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      post: {
        operationId: "searchWeddingContacts",
        description:
          "Search or filter visible contacts, including likely duplicates of a visible source. Send search terms and pagination in the JSON body.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ContactQuery" },
            },
          },
        },
        responses: {
          "200": {
            description:
              "Search or filter visible contacts, including likely duplicates of a visible source. Send search terms and pagination in the JSON body.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/ContactCollectionResponse",
                },
              },
            },
          },
          "400": problemResponse("Invalid contact input."),
          "401": authenticationFailure,
          "403": problemResponse("The requested contacts are unavailable."),
          "503": problemResponse("Contacts are temporarily unavailable."),
        },
      },
    },
    "/api/v1/weddings/{weddingId}/contacts/{contactId}": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        {
          name: "contactId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "readWeddingContact",
        description: "Read an active visible contact.",
        parameters: [
          {
            name: "editing",
            in: "query",
            description:
              "Include appointment choices for the editable record owner.",
            schema: { type: "boolean", default: false },
          },
          {
            name: "offset",
            in: "query",
            description:
              "Next appointment-choice offset returned by an editor read.",
            schema: {
              type: "integer",
              minimum: 0,
              maximum: 2147483647,
              default: 0,
            },
          },
        ],

        responses: {
          "200": {
            description: "Read an active visible contact.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ContactResponse" },
              },
            },
          },
          "400": problemResponse("Invalid contact input."),
          "401": authenticationFailure,
          "403": problemResponse("The requested contacts are unavailable."),
          "503": problemResponse("Contacts are temporarily unavailable."),
        },
      },
      put: {
        operationId: "updateWeddingContact",
        description: "Replace editable fields at the expected version.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/UpdateContact" },
            },
          },
        },
        responses: {
          "200": {
            description: "Replace editable fields at the expected version.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ContactResponse" },
              },
            },
          },
          "400": problemResponse("Invalid contact input."),
          "401": authenticationFailure,
          "403": problemResponse("The requested contacts are unavailable."),
          "409": problemResponse(
            "Request conflicts with current contact state.",
          ),
          "503": problemResponse("Contacts are temporarily unavailable."),
        },
      },
      delete: {
        operationId: "archiveWeddingContact",
        description: "Archive a contact while preserving its identity.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ArchiveContact" },
            },
          },
        },
        responses: {
          "200": {
            description: "Archive a contact while preserving its identity.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ContactResponse" },
              },
            },
          },
          "400": problemResponse("Invalid contact input."),
          "401": authenticationFailure,
          "403": problemResponse("The requested contacts are unavailable."),
          "409": problemResponse(
            "Request conflicts with current contact state.",
          ),
          "503": problemResponse("Contacts are temporarily unavailable."),
        },
      },
    },
    "/api/v1/weddings/{weddingId}/planning": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      get: {
        operationId: "listWeddingPlanningRecords",
        parameters: [
          {
            name: "taskCursor",
            in: "query",
            description:
              "Opaque signed cursor from the prior task page; bound to the actor, wedding, permission scope, sort and limit.",
            schema: { type: "string", minLength: 40, maxLength: 2048 },
          },
          {
            name: "milestoneCursor",
            in: "query",
            description:
              "Opaque signed cursor from the prior milestone page; bound to the actor, wedding, permission scope, sort and limit.",
            schema: { type: "string", minLength: 40, maxLength: 2048 },
          },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
          },
        ],
        responses: {
          "200": {
            description: "Permission-filtered task, milestone and phase data.",
            content: {
              "application/json": {
                schema: {
                  $ref: "#/components/schemas/PlanningWorkspaceResponse",
                },
              },
            },
          },
          "401": authenticationFailure,
          "403": problemResponse("The planning workspace is unavailable."),
        },
      },
      post: {
        operationId: "createWeddingPlanningRecord",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/CreatePlanningRecordRequest",
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Planning record created.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/PlanningRecordResponse" },
              },
            },
          },
          "400": problemResponse("The planning record is invalid."),
          "401": authenticationFailure,
          "403": problemResponse("The planning record cannot be created."),
          "409": problemResponse(
            "The planning record conflicts with current state.",
          ),
        },
      },
    },
    "/api/v1/weddings/{weddingId}/planning/{recordId}": {
      parameters: [
        {
          name: "weddingId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        {
          name: "recordId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      patch: {
        operationId: "updateWeddingPlanningRecord",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/UpdatePlanningRecordRequest",
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Planning record updated.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/PlanningRecordResponse" },
              },
            },
          },
          "400": problemResponse("The planning change is invalid."),
          "401": authenticationFailure,
          "403": problemResponse("The planning record is unavailable."),
          "409": planningUpdateConflictResponse,
        },
      },
    },
    "/api/v1/{path}": {
      parameters: [
        {
          name: "path",
          in: "path",
          required: true,
          description:
            "Joined unmatched path below the versioned API root; the runtime catch-all can contain multiple segments.",
          schema: { type: "string" },
        },
      ],
      get: notFoundOperation("getUnknownApiResource"),
      head: notFoundOperation("headUnknownApiResource"),
      post: notFoundOperation("postUnknownApiResource"),
      put: notFoundOperation("putUnknownApiResource"),
      patch: notFoundOperation("patchUnknownApiResource"),
      delete: notFoundOperation("deleteUnknownApiResource"),
      options: notFoundOperation("optionsUnknownApiResource"),
    },
  },
  components: {
    responses: {
      ResourceNotFound: problemResponse(
        "The requested versioned API resource does not exist.",
      ),
      MethodNotAllowed: {
        ...problemResponse("The resource does not support this HTTP method."),
        headers: {
          Allow: {
            description: "Methods supported by the resource.",
            schema: { type: "string", example: "GET, HEAD, OPTIONS" },
          },
        },
      },
      AuthenticationFailed: problemResponse(
        "The authentication request could not be completed.",
      ),
      AuthenticationRateLimited: {
        ...problemResponse("Too many authentication attempts were made."),
        headers: {
          "Retry-After": {
            description: "Seconds before another attempt should be made.",
            schema: { type: "integer", minimum: 1, maximum: 900 },
          },
        },
      },
      AuthenticationServiceFailure: problemResponse(
        "The authentication service is temporarily unavailable.",
      ),
      SessionServiceFailure: problemResponse(
        "The session request could not be completed.",
      ),
    },
    schemas: {
      ApiRootResponse: z.toJSONSchema(apiRootResponseSchema, {
        target: "draft-2020-12",
      }),
      HealthResponse: z.toJSONSchema(healthResponseSchema, {
        target: "draft-2020-12",
      }),
      ProblemDetails: z.toJSONSchema(problemDetailsSchema, {
        target: "draft-2020-12",
      }),
      PasswordRecoveryAcknowledgement: z.toJSONSchema(
        passwordRecoveryAcknowledgementSchema,
        { target: "draft-2020-12" },
      ),
      PasswordResetResponse: z.toJSONSchema(passwordResetResponseSchema, {
        target: "draft-2020-12",
      }),
      AccountSessionsResponse: z.toJSONSchema(accountSessionsResponseSchema, {
        target: "draft-2020-12",
      }),
      CreateWeddingRequest: z.toJSONSchema(createWeddingRequestSchema, {
        target: "draft-2020-12",
      }),
      UpdateWeddingSettingsRequest: z.toJSONSchema(
        updateWeddingSettingsRequestSchema,
        { target: "draft-2020-12" },
      ),
      WeddingResponse: z.toJSONSchema(weddingResponseSchema, {
        target: "draft-2020-12",
      }),
      CreatePartnerInvitationRequest: z.toJSONSchema(
        createPartnerInvitationRequestSchema,
        { target: "draft-2020-12" },
      ),
      PartnerInvitationResponse: z.toJSONSchema(
        partnerInvitationResponseSchema,
        { target: "draft-2020-12" },
      ),
      PartnerInvitationsResponse: z.toJSONSchema(
        partnerInvitationsResponseSchema,
        { target: "draft-2020-12" },
      ),
      AcceptPartnerInvitationRequest: z.toJSONSchema(
        acceptPartnerInvitationRequestSchema,
        { target: "draft-2020-12" },
      ),
      AcceptPartnerInvitationResponse: z.toJSONSchema(
        acceptPartnerInvitationResponseSchema,
        { target: "draft-2020-12" },
      ),
      CreateOrganizationRequest: z.toJSONSchema(
        createOrganizationRequestSchema,
        { target: "draft-2020-12" },
      ),
      OrganizationResponse: z.toJSONSchema(organizationResponseSchema, {
        target: "draft-2020-12",
      }),
      OrganizationMembersResponse: z.toJSONSchema(
        organizationMembersResponseSchema,
        { target: "draft-2020-12" },
      ),
      CreateOrganizationInvitationRequest: z.toJSONSchema(
        createOrganizationInvitationRequestSchema,
        { target: "draft-2020-12" },
      ),
      OrganizationInvitationResponse: z.toJSONSchema(
        organizationInvitationResponseSchema,
        { target: "draft-2020-12" },
      ),
      OrganizationInvitationsResponse: z.toJSONSchema(
        organizationInvitationsResponseSchema,
        { target: "draft-2020-12" },
      ),
      CreateOrganizationPrivateNoteRequest: z.toJSONSchema(
        createOrganizationPrivateNoteRequestSchema,
        { target: "draft-2020-12" },
      ),
      UpdateOrganizationPrivateNoteRequest: z.toJSONSchema(
        updateOrganizationPrivateNoteRequestSchema,
        { target: "draft-2020-12" },
      ),
      OrganizationPrivateNoteResponse: z.toJSONSchema(
        organizationPrivateNoteResponseSchema,
        { target: "draft-2020-12" },
      ),
      OrganizationPrivateNotesResponse: z.toJSONSchema(
        organizationPrivateNotesResponseSchema,
        { target: "draft-2020-12" },
      ),
      OrganizationWeddingExitRequest: z.toJSONSchema(
        organizationWeddingExitRequestSchema,
        { target: "draft-2020-12" },
      ),
      OrganizationWeddingExitPreviewResponse: z.toJSONSchema(
        organizationWeddingExitPreviewResponseSchema,
        { target: "draft-2020-12" },
      ),
      OrganizationWeddingExitResponse: z.toJSONSchema(
        organizationWeddingExitResponseSchema,
        { target: "draft-2020-12" },
      ),
      VendorContactChange: z.toJSONSchema(vendorContactChangeSchema, {
        io: "input",
      }),
      VendorContactsResponse: z.toJSONSchema(
        z.strictObject({
          data: vendorContactsSchema,
          meta: responseMetadataSchema,
        }),
      ),
      VendorContactVersionResponse: z.toJSONSchema(
        z.strictObject({
          data: z.strictObject({ version: z.int().positive() }),
          meta: responseMetadataSchema,
        }),
      ),
      DecisionCreatedResponse: z.toJSONSchema(decisionCreatedResponseSchema),
      DecisionSharesResponse: z.toJSONSchema(decisionSharesResponseSchema),
      DecisionShareCommand: z.toJSONSchema(decisionShareCommandSchema, {
        io: "input",
      }),
      CreateDecision: z.toJSONSchema(createDecisionSchema, { io: "input" }),
      UpdateDecision: z.toJSONSchema(updateDecisionSchema, { io: "input" }),
      DecisionCategoryCommand: z.toJSONSchema(decisionCategoryCommandSchema, {
        io: "input",
      }),
      DecisionResponse: z.toJSONSchema(decisionResponseSchema),
      DecisionAttentionResponse: z.toJSONSchema(
        decisionAttentionResponseSchema,
      ),
      DecisionBoardResponse: z.toJSONSchema(decisionBoardResponseSchema),
      DecisionDetailResponse: z.toJSONSchema(decisionDetailResponseSchema),
      DecisionPageResponse: z.toJSONSchema(decisionPageResponseSchema),
      DecisionCatalogResponse: z.toJSONSchema(decisionCatalogResponseSchema),
      DecisionHistoryResponse: z.toJSONSchema(decisionHistoryResponseSchema),
      GuestLabelCommand: z.toJSONSchema(guestLabelCommandSchema, {
        io: "input",
      }),
      GuestExport: z.toJSONSchema(guestExportSchema, { io: "input" }),
      GuestExportPreviewResponse: z.toJSONSchema(
        guestExportPreviewResponseSchema,
      ),
      GuestLabelFilter: z.toJSONSchema(guestFilterSchema, { io: "input" }),
      GuestLabelResponse: z.toJSONSchema(guestLabelResponseSchema),
      CreateGuestGroup: {
        ...z.toJSONSchema(createGuestGroupSchema, { io: "input" }),
        dependentRequired: { details: ["catalogVersion"] },
      },
      UpdateGuestGroup: {
        ...z.toJSONSchema(updateGuestGroupSchema, { io: "input" }),
        dependentRequired: { details: ["catalogVersion"] },
      },
      GuestGroupResponse: z.toJSONSchema(guestGroupResponseSchema),
      GuestCollectionResponse: z.toJSONSchema(guestCollectionResponseSchema),
      CreateContact: z.toJSONSchema(createContactSchema, {
        target: "draft-2020-12",
        io: "input",
      }),
      UpdateContact: z.toJSONSchema(updateContactSchema, {
        target: "draft-2020-12",
        io: "input",
      }),
      ArchiveContact: z.toJSONSchema(archiveContactSchema, {
        target: "draft-2020-12",
        io: "input",
      }),
      ContactQuery: z.toJSONSchema(contactQuerySchema, {
        target: "draft-2020-12",
        io: "input",
      }),
      ContactResponse: z.toJSONSchema(contactResponseSchema, {
        target: "draft-2020-12",
        io: "input",
      }),
      ContactCollectionResponse: z.toJSONSchema(
        contactCollectionResponseSchema,
        { target: "draft-2020-12", io: "input" },
      ),
      CreatePlanningRecordRequest: z.toJSONSchema(
        createPlanningRecordRequestSchema,
        { target: "draft-2020-12" },
      ),
      UpdatePlanningRecordRequest: z.toJSONSchema(
        updatePlanningRecordRequestSchema,
        { target: "draft-2020-12" },
      ),
      PlanningWorkspaceResponse: z.toJSONSchema(
        planningWorkspaceResponseSchema,
        { target: "draft-2020-12" },
      ),
      PlanningRecordResponse: z.toJSONSchema(planningRecordResponseSchema, {
        target: "draft-2020-12",
      }),
      CreateWeddingOrganizationInvitationRequest: z.toJSONSchema(
        createWeddingOrganizationInvitationRequestSchema,
        { target: "draft-2020-12" },
      ),
      WeddingOrganizationInvitationResponse: z.toJSONSchema(
        weddingOrganizationInvitationResponseSchema,
        { target: "draft-2020-12" },
      ),
      WeddingOrganizationInvitationsResponse: z.toJSONSchema(
        weddingOrganizationInvitationsResponseSchema,
        { target: "draft-2020-12" },
      ),
      RespondWeddingOrganizationInvitationRequest: z.toJSONSchema(
        respondWeddingOrganizationInvitationRequestSchema,
        { target: "draft-2020-12" },
      ),
      RespondWeddingOrganizationInvitationResponse: z.toJSONSchema(
        respondWeddingOrganizationInvitationResponseSchema,
        { target: "draft-2020-12" },
      ),
      AssignWeddingOrganizationStaffRequest: z.toJSONSchema(
        assignWeddingOrganizationStaffRequestSchema,
        { target: "draft-2020-12" },
      ),
      WeddingOrganizationStaffAssignmentResponse: z.toJSONSchema(
        weddingOrganizationStaffAssignmentResponseSchema,
        { target: "draft-2020-12" },
      ),
      WeddingOrganizationAccessManagementResponse: z.toJSONSchema(
        weddingOrganizationAccessManagementResponseSchema,
        { target: "draft-2020-12" },
      ),
      WeddingOrganizationLeadAccessResponse: z.toJSONSchema(
        weddingOrganizationLeadAccessResponseSchema,
        { target: "draft-2020-12" },
      ),
      WeddingOrganizationPartnerAccessResponse: z.toJSONSchema(
        weddingOrganizationPartnerAccessResponseSchema,
        { target: "draft-2020-12" },
      ),
      RestrictWeddingOrganizationStaffRequest: z.toJSONSchema(
        restrictWeddingOrganizationStaffRequestSchema,
        { target: "draft-2020-12" },
      ),
      UpdateLeadPlannerAbsenceRequest: z.toJSONSchema(
        updateLeadPlannerAbsenceRequestSchema,
        { target: "draft-2020-12" },
      ),
      AcceptOrganizationInvitationRequest: z.toJSONSchema(
        acceptOrganizationInvitationRequestSchema,
        { target: "draft-2020-12" },
      ),
      AcceptOrganizationInvitationResponse: z.toJSONSchema(
        acceptOrganizationInvitationResponseSchema,
        { target: "draft-2020-12" },
      ),
    },
  },
} as const;

export * from "./contacts.js";
