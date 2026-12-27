import { z } from "zod";
import { guestDetailsSchema, guestCatalogSchema } from "./guest-labels.js";

// Match PostgreSQL integer storage for each independent quantity. Their sum
// (and the wedding-wide totals) may exceed the single-column range.
const quantity = z.int32().nonnegative();
export const guestFieldsSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\0]+$/),
  adults: quantity,
  children: quantity,
  confirmed: z.boolean(),
});
export const createGuestGroupSchema = guestFieldsSchema.extend({
  details: guestDetailsSchema.optional(),
  requestId: z.uuid(),
});
export const updateGuestGroupSchema = guestFieldsSchema.extend({
  details: guestDetailsSchema.optional(),
  expectedVersion: z.int32().positive(),
});
export const guestGroupSchema = guestFieldsSchema.extend({
  details: guestDetailsSchema.optional(),
  id: z.uuidv7(),
  version: z.int32().positive(),
});
export const guestQuerySchema = z.strictObject({
  limit: z
    .string()
    .regex(/^(?:[1-9]\d?|100)$/)
    .default("25"),
  cursor: z.string().min(1).max(2048).optional(),
});
const headcount = z.strictObject({
  adults: z.int().nonnegative(),
  children: z.int().nonnegative(),
  total: z.int().nonnegative(),
});
export const guestCollectionSchema = z.strictObject({
  catalog: guestCatalogSchema,
  items: z.array(guestGroupSchema).max(100),
  nextCursor: z.string().nullable(),
  editable: z.boolean(),
  totals: z.strictObject({
    confirmed: headcount,
    unconfirmed: headcount,
    listed: headcount,
  }),
});
export type GuestFields = z.infer<typeof guestFieldsSchema>;
export type CreateGuestGroup = z.infer<typeof createGuestGroupSchema>;
export type UpdateGuestGroup = z.infer<typeof updateGuestGroupSchema>;
export type GuestGroup = z.infer<typeof guestGroupSchema>;
export type GuestCollection = z.infer<typeof guestCollectionSchema>;
