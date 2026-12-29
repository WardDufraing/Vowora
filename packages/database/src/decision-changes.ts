import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Decision, DecisionFields } from "@vowora/contracts";
import { decisionHistory, decisions as d } from "./schema.js";
import { DecisionError, target, type DecisionCall } from "./decision-access.js";
import { emitPlanningEvent } from "./planning-events.js";

export const projection = {
  id: d.id,
  version: d.version,
  title: d.title,
  status: d.status,
  options: d.options,
  outcome: d.outcome,
  categoryId: d.categoryId,
  dueDate: d.dueDate,
  reminderDate: d.reminderDate,
  guestGroupId: d.guestGroupId,
};

export async function activity<HKT extends PgQueryResultHKT>(
  call: DecisionCall<HKT>,
  saved: Decision,
  previous: DecisionFields | null,
  actorHadView = true,
) {
  const { id, version, ...current } = saved;
  const changedFields = (
    Object.keys(current) as (keyof DecisionFields)[]
  ).filter((key) => !isDeepStrictEqual(previous?.[key], current[key]));
  const now = new Date();
  await call.session.insert(decisionHistory).values({
    weddingId: call.authorization.activeWeddingId!,
    actorId: call.authorization.actorId,
    actorHadView,
    decisionId: id,
    version,
    previous,
    current,
    occurredAt: now,
  });
  await emitPlanningEvent(
    call,
    previous ? "decision.updated" : "decision.created",
    "decision",
    id,
    { changedFields, version, status: current.status },
    now,
  );
  // Dispatchers must load the current date and recipients at delivery time.
  // Only version and record ID leave the authorized history boundary.
  if (
    changedFields.some((key) => key === "dueDate" || key === "reminderDate")
  ) {
    if (previous?.reminderDate)
      await emitPlanningEvent(
        call,
        "decision.reminder_cancelled",
        "decision",
        id,
        { version },
        now,
      );
    if (current.reminderDate)
      await emitPlanningEvent(
        call,
        "decision.reminder_scheduled",
        "decision",
        id,
        { version },
        now,
      );
  }
}

export async function saveChange<HKT extends PgQueryResultHKT>(
  call: DecisionCall<HKT>,
  before: Decision,
  fields: DecisionFields,
  restorableCategoryId?: string | null,
) {
  const { id, version, ...previous } = before;
  if (isDeepStrictEqual(previous, fields)) return before;
  const [saved] = await call.session
    .update(d)
    .set({
      ...fields,
      version: version + 1,
      ...(restorableCategoryId !== undefined ? { restorableCategoryId } : {}),
    })
    .where(
      and(
        target(call.authorization.activeWeddingId!, id),
        eq(d.version, version),
      ),
    )
    .returning(projection);
  if (!saved) throw new DecisionError("conflict");
  await activity(call, saved, previous);
  return saved;
}
