import { z } from "zod";

export const timelineFiltersSchema = z
  .strictObject({
    kind: z.enum(["task", "milestone"]).optional(),
    status: z
      .enum(["not_started", "in_progress", "blocked", "complete"])
      .optional(),
    owner: z.union([z.uuidv7(), z.literal("none")]).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    search: z.string().trim().max(200).optional(),
    taskPhases: z.array(z.uuidv7()).max(50).optional(),
    milestonePhases: z
      .array(z.union([z.uuidv7(), z.literal("none")]))
      .max(50)
      .optional(),
    section: z
      .enum(["items", "phases", "trash", "owners", "task_phases"])
      .optional(),
    recordId: z.uuidv7().optional(),
    linkedTo: z.uuidv7().optional(),
  })
  .refine((f) => !f.from || !f.to || f.from <= f.to);
export type TimelineQuery = z.infer<typeof timelineFiltersSchema>;
