import { z } from "zod";

const label = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\0]+$/);
const day = z.iso
  .date()
  .refine((value) => !value.startsWith("0000"))
  .nullable();
const id = z.uuidv7().toLowerCase();
const version = z.int32().positive();
export const suggestedDecisionCategories = [
  "venue",
  "budget",
  "attire",
] as const;
const suggested = z.enum(suggestedDecisionCategories);
const categoryId = z.union([suggested, id]);

// The same calendar field becomes the follow-up date while Deferred (DEC-490).
const fields = z.strictObject({
  title: label,
  status: z.enum(["open", "deferred", "decided", "cancelled"]),
  dueDate: day,
  reminderDate: day,
  options: z
    .array(label)
    .max(100)
    .refine((items) => new Set(items).size === items.length),
  outcome: z
    .strictObject({
      kind: z.enum(["option", "custom"]),
      value: label,
      rationale: z
        .string()
        .trim()
        .min(1)
        .max(4000)
        .regex(/^[^\0]+$/)
        .nullable()
        .default(null),
    })
    .nullable(),
  categoryId: categoryId.nullable(),
  guestGroupId: id.nullable().optional(),
});
export type DecisionFields = z.infer<typeof fields>;
function validDecision(value: DecisionFields) {
  return (
    (value.status === "decided") === (value.outcome !== null) &&
    (value.outcome?.kind !== "option" ||
      value.options.includes(value.outcome.value)) &&
    (value.reminderDate === null ||
      value.status === "open" ||
      value.status === "deferred")
  );
}
export const decisionFieldsSchema = fields.refine(validDecision);
export const createDecisionSchema = fields
  .extend({
    requestId: z.uuid().toLowerCase(),
    status: fields.shape.status.default("open"),
    options: fields.shape.options.default([]),
    dueDate: day.default(null),
    reminderDate: day.default(null),
    outcome: fields.shape.outcome.default(null),
    categoryId: fields.shape.categoryId.default(null),
  })
  .refine(validDecision);
export const updateDecisionSchema = fields
  .partial()
  .extend({ expectedVersion: version })
  .refine((value) => Object.keys(value).length > 1);
export const decisionSchema = fields
  .extend({ id, version })
  .refine(validDecision);
export type Decision = z.infer<typeof decisionSchema>;
export type CreateDecision = z.input<typeof createDecisionSchema>;
export type UpdateDecision = z.input<typeof updateDecisionSchema>;
export const decisionQuerySchema = z.strictObject({
  limit: z
    .string()
    .regex(/^(?:[1-9]\d?|100)$/)
    .default("25"),
  cursor: z.string().min(1).max(2048).optional(),
});

const catalogVersion = z.string().regex(/^[0-9a-f]{64}$/);
export const decisionCategoryCommandSchema = z.strictObject({
  expectedVersion: catalogVersion,
  change: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("create"), name: label }),
    z.strictObject({
      action: z.literal("rename"),
      id: categoryId,
      name: label,
    }),
    z.strictObject({
      action: z.literal("hide"),
      id: suggested,
      hidden: z.boolean(),
    }),
    z.strictObject({
      action: z.literal("order"),
      ids: z
        .array(suggested)
        .length(suggestedDecisionCategories.length)
        .refine((ids) => new Set(ids).size === ids.length),
    }),
    z.strictObject({
      action: z.literal("trash"),
      id,
      confirmName: label,
      confirmCount: z.int().nonnegative(),
    }),
    z.strictObject({ action: z.literal("restore"), id }),
    z.strictObject({ action: z.literal("delete"), id, confirmName: label }),
  ]),
});
export type DecisionCategoryCommand = z.infer<
  typeof decisionCategoryCommandSchema
>;
export const decisionCatalogSchema = z.strictObject({
  version: catalogVersion,
  canManageSuggested: z.boolean(),
  items: z.array(
    z.strictObject({
      id: categoryId,
      name: label.nullable(),
      hidden: z.boolean(),
      expiresAt: z.iso.datetime().nullable(),
      assigned: z.int().nonnegative(),
    }),
  ),
});
export const decisionPageSchema = z.strictObject({
  editable: z.boolean(),
  creatable: z.boolean(),
  catalog: decisionCatalogSchema,
  items: z.array(decisionSchema.safeExtend({ editable: z.boolean() })).max(100),
  nextCursor: z.string().nullable(),
});
export const decisionBoardSchema = decisionPageSchema.extend({
  canLinkGuests: z.boolean(),
});
export const decisionHistorySchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        version,
        actorId: id,
        actorName: z.string(),
        accessRemoved: z.boolean(),
        accessExpired: z.boolean(),
        occurredAt: z.iso.datetime(),
        previous: decisionFieldsSchema.nullable(),
        current: decisionFieldsSchema,
      }),
    )
    .max(100),
  nextCursor: z.string().nullable(),
});

const decisionAccess = z.enum(["none", "view", "edit"]);
const shareChange = z.strictObject({
  actorId: id,
  shared: z.boolean(),
  expectedVersion: z.int32().nonnegative(),
});
// Keep pre-board v1 clients compatible. Confirmations always bind both levels.
export const decisionShareCommandSchema = z.union([
  shareChange,
  shareChange.extend({
    expectedAccess: decisionAccess,
    expectedResult: decisionAccess,
  }),
]);
export type DecisionShareCommand = z.infer<typeof decisionShareCommandSchema>;
const shareMember = z.strictObject({
  actorId: id,
  name: z.string(),
  version: z.int32().nonnegative(),
  shared: z.boolean(),
  access: decisionAccess,
});
export const decisionSharesSchema = z.strictObject({
  members: z.array(shareMember),
});

export const decisionAttentionSchema = z.array(
  z.strictObject({
    id,
    title: label,
    status: z.enum(["open", "deferred"]),
    dueDate: day,
    categoryId: categoryId.nullable(),
    categoryName: label.nullable(),
  }),
);
export const decisionDetailSchema = z.strictObject({
  item: decisionSchema,
  editable: z.boolean(),
  catalog: decisionCatalogSchema,
  shares: z
    .strictObject({
      members: z.array(shareMember.extend({ sharedAccess: decisionAccess })),
    })
    .nullable(),
  linkedGroups: z.array(z.strictObject({ id, name: label })),
  history: decisionHistorySchema,
});
export type DecisionAttention = z.infer<typeof decisionAttentionSchema>;
export type DecisionPage = z.infer<typeof decisionPageSchema>;
export type DecisionDetail = z.infer<typeof decisionDetailSchema>;
