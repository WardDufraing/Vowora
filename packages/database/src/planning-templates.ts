import { and, eq, sql } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  milestonePhases,
  planningStarterEntries,
  planningTasks,
  planningMilestones,
  weddings,
} from "./schema.js";
import { emitPlanningEvent } from "./planning-events.js";
import type { TenantTransaction } from "./tenant.js";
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

// Version 1 was approved on 2026-11-30. Keys identify suggestions across
// weddings and remain stable when a couple edits the resulting records.
export const starterCatalog = [
  {
    key: "task-shortlist-venues",
    kind: "task",
    title: "Shortlist venues",
    offsetDays: -365,
  },
  {
    key: "task-draft-guest-list",
    kind: "task",
    title: "Draft the guest list",
    offsetDays: -180,
  },
  {
    key: "task-prepare-invitations",
    kind: "task",
    title: "Prepare invitations",
    offsetDays: -90,
  },
  {
    key: "milestone-venue-confirmed",
    kind: "milestone",
    title: "Venue confirmed",
    offsetDays: -270,
    topic: "Venue",
  },
  {
    key: "milestone-guest-list-confirmed",
    kind: "milestone",
    title: "Guest list confirmed",
    offsetDays: -120,
    topic: "Guest List",
  },
  {
    key: "milestone-final-arrangements",
    kind: "milestone",
    title: "Final arrangements reviewed",
    offsetDays: -14,
    topic: "Final Preparations",
  },
] as const satisfies readonly StarterEntry[];

export type PlanningLocale = "en" | "nl" | "fr" | "de";
type StarterLabel = (typeof starterCatalog)[number]["title"] | Topic;
const translations: Record<
  StarterLabel,
  Record<Exclude<PlanningLocale, "en">, string>
> = {
  "Shortlist venues": {
    nl: "Maak een shortlist van trouwlocaties",
    fr: "Présélectionner les lieux de réception",
    de: "Hochzeitslocations in die engere Wahl nehmen",
  },
  "Draft the guest list": {
    nl: "Stel de voorlopige gastenlijst op",
    fr: "Préparer la liste provisoire des invités",
    de: "Vorläufige Gästeliste erstellen",
  },
  "Prepare invitations": {
    nl: "Bereid de uitnodigingen voor",
    fr: "Préparer les invitations",
    de: "Einladungen vorbereiten",
  },
  "Venue confirmed": {
    nl: "Trouwlocatie bevestigd",
    fr: "Lieu de réception confirmé",
    de: "Hochzeitslocation bestätigt",
  },
  "Guest list confirmed": {
    nl: "Gastenlijst bevestigd",
    fr: "Liste des invités confirmée",
    de: "Gästeliste bestätigt",
  },
  "Final arrangements reviewed": {
    nl: "Laatste afspraken gecontroleerd",
    fr: "Derniers préparatifs vérifiés",
    de: "Letzte Vorbereitungen geprüft",
  },
  Venue: {
    nl: "Trouwlocatie",
    fr: "Lieu de réception",
    de: "Hochzeitslocation",
  },
  Vendors: { nl: "Leveranciers", fr: "Prestataires", de: "Dienstleister" },
  "Guest List": {
    nl: "Gastenlijst",
    fr: "Liste des invités",
    de: "Gästeliste",
  },
  Attire: { nl: "Kleding", fr: "Tenues", de: "Kleidung" },
  "Ceremony & Reception": {
    nl: "Ceremonie en receptie",
    fr: "Cérémonie et réception",
    de: "Trauung und Empfang",
  },
  Travel: { nl: "Reizen", fr: "Déplacements", de: "Reisen" },
  "Final Preparations": {
    nl: "Laatste voorbereidingen",
    fr: "Derniers préparatifs",
    de: "Letzte Vorbereitungen",
  },
};
const originalLabels = new Map<string, StarterLabel>([
  ...starterCatalog.map((entry) => [entry.key, entry.title] as const),
  ...suggestedPhases.map((name) => ["topic:" + name, name] as const),
]);

export function starterLabel(
  title: string,
  entryKey: string | undefined,
  locale: PlanningLocale,
): string {
  const original = entryKey && originalLabels.get(entryKey);
  return locale !== "en" && original && original === title
    ? translations[original][locale]
    : title;
}

export function suggestedPlanningDate(weddingDate: string, offsetDays: number) {
  const date = new Date(weddingDate + "T12:00:00.000Z");
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

/** Called only inside an authorized bootstrap, settings or planning transaction.
 * The wedding lock and the per-entry receipt keep concurrent retries atomic. */
export async function materializeStarterPlan<HKT extends PgQueryResultHKT>(
  call: TenantTransaction<WeddingDatabase<HKT>>,
  now: Date,
  entries: readonly StarterEntry[] = starterCatalog,
) {
  const { session, authorization } = call;
  const weddingId = authorization.activeWeddingId;
  if (!weddingId) throw new Error("Wedding unavailable");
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
            .for("share")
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
    if (entry.kind === "task")
      await emitPlanningEvent(
        call,
        "planning.task_created",
        "planning_task",
        id,
        {
          ownerMembershipId: null,
          dueDate: date,
          reminderDate: null,
          collaboratorMembershipIds: [],
          prerequisiteTaskIds: [],
          checklistItems: 0,
          version: 1,
        },
        now,
      );
    else
      await emitPlanningEvent(
        call,
        "planning.milestone_created",
        "planning_milestone",
        id,
        { plannedDate: date, version: 1 },
        now,
      );
    byKey.set(entry.key, id);
    created.push({ id, kind: entry.kind, date });
  }
  return created;
}
