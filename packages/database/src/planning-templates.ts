import { and, eq, sql } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  milestonePhases,
  planningStarterEntries,
  planningTasks,
  planningMilestones,
  weddings,
} from "./schema.js";
import { createUuidV7 } from "./uuid.js";
import type { WeddingDatabase } from "./weddings.js";

export const suggestedPhases = [
  "Venue",
  "Vendors",
  "Guest List",
  "Attire",
  "Ceremony & Reception",
  "Travel",
  "Final Preparations",
] as const;
type Topic = (typeof suggestedPhases)[number];
export type StarterEntry = {
  readonly key: string;
  readonly kind: "task" | "milestone";
  readonly title: string;
  readonly offsetDays: number;
  readonly topic?: Topic;
};

// DEC-193 leaves the names and lead times to product design. Keep the
// production catalog empty until the owner approves its versioned contents.
export const starterCatalog: readonly StarterEntry[] = [];

export function suggestedPlanningDate(weddingDate: string, offsetDays: number) {
  const date = new Date(weddingDate + "T12:00:00.000Z");
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

/** Called only inside an authorized bootstrap, settings or planning transaction.
 * The wedding lock and the per-entry receipt keep concurrent retries atomic. */
export async function materializeStarterPlan<HKT extends PgQueryResultHKT>(
  session: WeddingDatabase<HKT>,
  weddingId: string,
  entries: readonly StarterEntry[] = starterCatalog,
) {
  const [wedding] = await session
    .select({ date: weddings.weddingDate })
    .from(weddings)
    .where(eq(weddings.id, weddingId))
    .for("update");
  if (!wedding) throw new Error("Wedding unavailable");
  const receipts = await session
    .select()
    .from(planningStarterEntries)
    .where(eq(planningStarterEntries.weddingId, weddingId));
  const byKey = new Map(receipts.map((row) => [row.entryKey, row.recordId]));
  for (const [position, name] of suggestedPhases.entries()) {
    const key = "topic:" + name;
    if (byKey.has(key)) continue;
    const id = createUuidV7();
    const [inserted] = await session
      .insert(milestonePhases)
      .values({ id, weddingId, name, position, kind: "suggested" })
      .onConflictDoNothing()
      .returning({ id: milestonePhases.id });
    // An existing wedding may already have a custom phase with this name.
    // Keep its ownership and lifecycle intact.
    const phase =
      inserted ??
      (
        await session
          .select({ id: milestonePhases.id })
          .from(milestonePhases)
          .where(
            and(
              eq(milestonePhases.weddingId, weddingId),
              sql`lower(btrim(${milestonePhases.name})) = lower(${name})`,
              sql`${milestonePhases.status} <> 'trashed'`,
            ),
          )
          .limit(1)
      )[0];
    if (!phase) throw new Error("Phase unavailable");
    await session.insert(planningStarterEntries).values({
      weddingId,
      entryKey: key,
      recordId: phase.id,
      templateVersion: 1,
    });
    byKey.set(key, phase.id);
  }
  const created: Array<{
    id: string;
    kind: StarterEntry["kind"];
    date: string | null;
  }> = [];
  for (const entry of entries) {
    if (byKey.has(entry.key) || (entry.kind === "milestone" && !wedding.date))
      continue;
    const id = createUuidV7(),
      date = wedding.date
        ? suggestedPlanningDate(wedding.date, entry.offsetDays)
        : null;
    if (entry.kind === "task")
      await session
        .insert(planningTasks)
        .values({ id, weddingId, title: entry.title, dueDate: date });
    else {
      const candidate = entry.topic ? byKey.get("topic:" + entry.topic) : null;
      const [phase] = candidate
        ? await session
            .select({ id: milestonePhases.id })
            .from(milestonePhases)
            .where(
              and(
                eq(milestonePhases.weddingId, weddingId),
                eq(milestonePhases.id, candidate),
                eq(milestonePhases.status, "active"),
              ),
            )
        : [];
      await session.insert(planningMilestones).values({
        id,
        weddingId,
        title: entry.title,
        plannedDate: date!,
        phaseId: phase?.id ?? null,
      });
    }
    await session.insert(planningStarterEntries).values({
      weddingId,
      entryKey: entry.key,
      recordId: id,
      templateVersion: 1,
      offsetDays: entry.offsetDays,
      suggestedDate: date,
    });
    byKey.set(entry.key, id);
    created.push({ id, kind: entry.kind, date });
  }
  return created;
}
