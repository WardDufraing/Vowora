import { z } from "zod";

export const guestLabelTypes = ["attendance", "dietary", "general"] as const;
const labelType = z.enum(guestLabelTypes);
const defaults = z.enum([
  "ceremony",
  "reception",
  "dinner",
  "dance",
  "vegan",
  "vegetarian",
]);
const labelId = z.union([defaults, z.uuidv7()]);
const ids = z
  .array(labelId)
  .refine((values) => new Set(values).size === values.length);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const name = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\0]+$/);
const label = z.strictObject({
  id: labelId,
  type: labelType,
  name: name.nullable(), // Default names are localized at display time.
  color,
  hidden: z.boolean(),
});
export type GuestLabel = z.infer<typeof label>;
export const guestLabelColors = {
  attendance: "#99602f",
  dietary: "#337665",
  general: "#78589b",
};
export function defaultGuestLabels(): GuestLabel[] {
  return defaults.options.map((id, index) => {
    const type = index < 4 ? "attendance" : "dietary";
    return {
      id,
      type,
      color: guestLabelColors[type],
      hidden: false,
      name: null,
    };
  });
}
export const guestCatalogSchema = z.strictObject({
  labels: z.array(label),
  version: z.int32().nonnegative(),
  plannerManagement: z.boolean(),
  canManageParts: z.boolean(),
  canGrant: z.boolean(),
  assigned: ids,
});
export type GuestCatalog = z.infer<typeof guestCatalogSchema>;

const person = z.strictObject({
  id: z.uuid(),
  age: z.enum(["adult", "child"]),
  number: z.int32().positive(),
  name: name.nullable(),
  labels: ids,
});
export const guestDetailsSchema = z
  .strictObject({
    labels: ids,
    people: z.array(person),
    dietary: z.array(
      z.strictObject({ id: labelId, count: z.int().nonnegative() }),
    ),
  })
  .refine(
    ({ people, dietary }) =>
      new Set(people.map((p) => p.id)).size === people.length &&
      new Set(people.map((p) => p.age + p.number)).size === people.length &&
      new Set(dietary.map((d) => d.id)).size === dietary.length,
  )
  // Zero means no assignment. Keep it out of the filter index and preview.
  .overwrite((details) => ({
    ...details,
    dietary: details.dietary.filter((d) => d.count !== 0),
  }));
export type GuestDetails = z.infer<typeof guestDetailsSchema>;
export type GuestPerson = z.infer<typeof person>;
export function emptyGuestDetails(): GuestDetails {
  return { labels: [], people: [], dietary: [] };
}
// Explicit people are included in, never inferred from, independent totals.
export function validDietaryCounts(
  details: GuestDetails,
  total: number,
  dietaryIds: string[],
) {
  const counts = new Map(details.dietary.map((d) => [d.id, d.count]));
  return (
    details.dietary.every((d) => d.count <= total) &&
    dietaryIds.every(
      (id) =>
        details.people.filter((p) => p.labels.includes(id)).length <=
        (counts.get(id) ?? 0),
    )
  );
}

// DEC-768. Preview the same assignment changes that the server applies
// after validating the replacements and the affected group versions.
export function removeGuestLabelAssignments(
  details: GuestDetails,
  id: string,
  replacements: string[],
): GuestDetails {
  const without = (ids: string[]) => ids.filter((v) => v !== id);
  return {
    labels: [...new Set([...without(details.labels), ...replacements])],
    dietary: details.dietary.filter((d) => d.id !== id),
    people: details.people.map((p) => ({ ...p, labels: without(p.labels) })),
  };
}

export function fullEvent(details: GuestDetails, labels: GuestLabel[]) {
  const active = labels.filter((l) => l.type === "attendance" && !l.hidden);
  return (
    active.length > 0 && active.every((l) => details.labels.includes(l.id))
  );
}

const target = { id: labelId };
export const guestLabelCommandSchema = z.strictObject({
  expectedVersion: z.int32().nonnegative(),
  change: z.discriminatedUnion("action", [
    z.strictObject({
      action: z.literal("create"),
      type: labelType,
      name,
      color: color.optional(),
    }),
    z.strictObject({ action: z.literal("rename"), ...target, name }),
    z.strictObject({ action: z.literal("color"), ...target, color }),
    z.strictObject({
      action: z.literal("hide"),
      ...target,
      hidden: z.boolean(),
    }),
    z.strictObject({ action: z.literal("order"), parts: ids }),
    z.strictObject({
      action: z.literal("grant"),
      enabled: z.boolean(),
      confirmed: z.literal(true),
    }),
    z.strictObject({ action: z.literal("preview"), ...target }),
    z.strictObject({
      action: z.literal("delete"),
      ...target,
      confirmed: z.literal(true),
      preview: z.string().regex(/^[0-9a-f]{64}$/),
      replacements: ids,
    }),
  ]),
});
export type GuestLabelCommand = z.infer<typeof guestLabelCommandSchema>;
export const guestLabelResultSchema = z.strictObject({
  version: z.int32().nonnegative(),
  removal: z
    .strictObject({
      preview: z.string(),
      groups: z.array(
        z.strictObject({
          name,
          adults: z.int32().nonnegative(),
          children: z.int32().nonnegative(),
          details: guestDetailsSchema,
        }),
      ),
    })
    .optional(),
});
export type GuestLabelResult = z.infer<typeof guestLabelResultSchema>;
export const guestLabelFilterSchema = z.strictObject({ labels: ids });
