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

export const createContactSchema = contactFieldsSchema.extend({
  requestId: z.uuid(),
});
export const updateContactSchema = contactFieldsSchema.extend({
  expectedVersion: z.int().positive(),
});
export const archiveContactSchema = z.strictObject({
  expectedVersion: z.int().positive(),
});
export const contactViewSchema = contactFieldsSchema.extend({
  id: z.uuidv7(),
  version: z.int().positive(),
  archived: z.boolean(),
});
export const contactQuerySchema = z.strictObject({
  search: text(200).optional(),
  type: label.optional(),
  duplicateOf: z.uuidv7().optional(),
  cursor: z.string().min(40).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ContactFields = z.infer<typeof contactFieldsSchema>;
export type CreateContact = z.infer<typeof createContactSchema>;
export type UpdateContact = z.infer<typeof updateContactSchema>;
export type ContactQuery = z.infer<typeof contactQuerySchema>;
