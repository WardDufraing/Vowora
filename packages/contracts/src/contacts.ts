import { z } from "zod";

export const suggestedContactTypes = [
  "vendor",
  "venue",
  "planner",
  "guest",
  "helper",
  "emergency_contact",
] as const;

const text = (max: number) => z.string().trim().min(1).max(max);
const label = text(64);
const method = { label, preferred: z.boolean() };
const phone = z.strictObject({
  ...method,
  kind: z.literal("phone"),
  value: text(64)
    .regex(/^[+\d ().-]+$/)
    .refine((value) => /\d/.test(value)),
});
const email = z.strictObject({
  ...method,
  kind: z.literal("email"),
  value: z.string().trim().max(254).pipe(z.email()),
});

export const contactFieldsSchema = z.strictObject({
  name: text(200),
  role: text(200).nullable(),
  company: text(200).nullable(),
  address: text(1000).nullable(),
  notes: text(4000).nullable(),
  methods: z
    .array(z.discriminatedUnion("kind", [phone, email]))
    .max(40)
    .refine(
      (methods) => methods.filter((entry) => entry.preferred).length <= 1,
    ),
  types: z
    .array(label)
    .max(32)
    .refine(
      (types) =>
        new Set(types.map((type) => type.toLowerCase())).size === types.length,
    ),
  visibility: z.enum(["shared", "private"]),
});

const appointedMembershipIds = z
  .array(z.uuidv7().toLowerCase())
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length)
  .describe(
    "Wedding membership IDs appointed by the contact owner. Omit on update to preserve appointments; send an empty array to revoke all.",
  );
const emergencySelection = z
  .boolean()
  .describe(
    "Explicit selection for emergency contacts in the offline schedule and printable run sheet. Omit on update to preserve the selection.",
  );
export const createContactSchema = contactFieldsSchema.extend({
  requestId: z.uuid(),
  emergencySelected: emergencySelection.optional(),
  appointedMembershipIds: appointedMembershipIds.optional(),
});
export const updateContactSchema = contactFieldsSchema.extend({
  emergencySelected: emergencySelection.optional(),
  appointedMembershipIds: appointedMembershipIds.optional(),
  expectedVersion: z.int().positive(),
});
export const archiveContactSchema = z.strictObject({
  expectedVersion: z.int().positive(),
});
export const contactViewSchema = contactFieldsSchema.extend({
  emergencySelected: emergencySelection,
  id: z.uuidv7(),
  version: z.int().positive(),
  archived: z.boolean(),
  isOwner: z.boolean(),
  editable: z.boolean(),
  nextAppointmentOffset: z.int().nonnegative().nullable().optional(),
  appointmentOptions: z
    .array(z.strictObject({ id: z.uuidv7(), name: z.string() }))
    .optional(),
  appointedMembershipIds: appointedMembershipIds
    .optional()
    .describe("Owner-only detail or mutation result."),
});
export const contactQuerySchema = z.strictObject({
  search: text(200).optional(),
  type: label.optional(),
  duplicateOf: z.uuidv7().optional(),
  cursor: z.string().min(40).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ContactView = z.infer<typeof contactViewSchema>;
export type ContactFields = z.infer<typeof contactFieldsSchema>;
export type CreateContact = z.infer<typeof createContactSchema>;
export type UpdateContact = z.infer<typeof updateContactSchema>;
export type ContactQuery = z.infer<typeof contactQuerySchema>;

const linkVersion = z.int().positive();
export const vendorContactChangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("link"),
    role: label.nullable(),
    expectedVersion: linkVersion,
  }),
  z.strictObject({
    kind: z.literal("role"),
    role: label.nullable(),
    expectedVersion: linkVersion,
  }),
  z.strictObject({ kind: z.literal("unlink"), expectedVersion: linkVersion }),
  z.strictObject({
    kind: z.literal("designation"),
    designation: z.enum(["primary", "wedding_day"]),
    selected: z.boolean(),
    expectedVersion: linkVersion,
  }),
]);
export type VendorContactChange = z.infer<typeof vendorContactChangeSchema>;

export const vendorContactsSchema = z.strictObject({
  version: linkVersion.optional(),
  contacts: z.array(
    z.strictObject({
      id: z.uuidv7(),
      name: text(200),
      version: linkVersion,
      role: label.nullable(),
      isPrimary: z.boolean(),
      isWeddingDay: z.boolean(),
    }),
  ),
  reviewContactIds: z
    .strictObject({
      primary: z.uuidv7().optional(),
      weddingDay: z.uuidv7().optional(),
    })
    .optional(),
  needsReview: z
    .strictObject({ primary: z.boolean(), weddingDay: z.boolean() })
    .optional(),
});
