import { createHash } from "node:crypto";
import { sql, and, count, eq, isNull, gt, or, lte } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  decisionCategoryCommandSchema,
  suggestedDecisionCategories,
  type DecisionCategoryCommand,
} from "@vowora/contracts";
import type {
  AuthorizedServerOperation,
  WeddingMembership,
} from "@vowora/domain";
import { decisions as d, decisionCategories as categories } from "./schema.js";
import { withAuthorizedTenantTransaction } from "./tenant.js";
import type { WeddingDatabase } from "./weddings.js";
import {
  writer,
  permits,
  recordsFor,
  DecisionError,
  type DecisionCall,
} from "./decision-access.js";
import { projection, saveChange } from "./decision-changes.js";
import { emitPlanningEvent } from "./planning-events.js";
import { createUuidV7 } from "./uuid.js";

function defaults(weddingId: string) {
  return suggestedDecisionCategories.map((id, position) => ({
    weddingId,
    id,
    position,
    hidden: false,
    name: null,
    expiresAt: null,
    version: 1,
  }));
}
const category = (weddingId: string, id: string) =>
  and(eq(categories.weddingId, weddingId), eq(categories.id, id));

export async function assignment<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  weddingId: string,
  id: string,
) {
  const suggestion = defaults(weddingId).find((c) => c.id === id);
  if (suggestion)
    await db.insert(categories).values(suggestion).onConflictDoNothing();
  const [item] = await db
    .select()
    .from(categories)
    .where(category(weddingId, id));
  if (!item || item.hidden || item.expiresAt)
    throw new DecisionError("invalid");
}

export async function catalog<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
  now: Date,
) {
  const { weddingId } = member;
  const editable = permits(member, "edit", "decisions", "new_record");
  let rows = await db
    .select()
    .from(categories)
    .where(
      and(
        eq(categories.weddingId, weddingId),
        or(
          isNull(categories.expiresAt),
          editable ? gt(categories.expiresAt, now) : undefined,
        ),
      ),
    );
  // Uncustomized suggestions don't require a write on a read-only request.
  for (const item of defaults(weddingId))
    if (!rows.some((c) => c.id === item.id)) rows.push(item);
  rows.sort(
    (a, b) =>
      (a.position ?? Infinity) - (b.position ?? Infinity) ||
      a.id.localeCompare(b.id),
  );
  const usage = await db
    .select({ id: d.categoryId, total: count() })
    .from(d)
    .where(recordsFor(member, "view"))
    .groupBy(d.categoryId);
  const counts = new Map(usage.map((r) => [r.id, r.total]));
  if (!editable && !permits(member, "view"))
    rows = rows.filter((row) => counts.has(row.id));
  const version = createHash("sha256")
    .update(JSON.stringify([weddingId, rows.map((r) => [r.id, r.version])]))
    .digest("hex");
  return {
    version,
    canManageSuggested: editable && member.role === "partner",
    items: rows.map(({ id, name, hidden, expiresAt }) => ({
      id,
      name,
      hidden,
      expiresAt: expiresAt?.toISOString() ?? null,
      assigned: counts.get(id) ?? 0,
    })),
  };
}

async function remove<HKT extends PgQueryResultHKT>(
  call: DecisionCall<HKT>,
  id: string,
  now: Date,
  expired: boolean,
) {
  const weddingId = call.authorization.activeWeddingId!;
  await call.session
    .update(d)
    .set({ restorableCategoryId: null })
    .where(and(eq(d.weddingId, weddingId), eq(d.restorableCategoryId, id)));
  await call.session.delete(categories).where(category(weddingId, id));
  await emitPlanningEvent(
    call,
    "decision_category.deleted",
    "decision_category",
    id,
    { expired },
    now,
  );
}

// Expired rows are immediately unavailable even before the next cleanup.
// The trash event also carries the deadline for the eventual job runner.
export async function purgeExpired<HKT extends PgQueryResultHKT>(
  call: DecisionCall<HKT>,
  now: Date,
) {
  const expired = await call.session
    .select({ id: categories.id })
    .from(categories)
    .where(
      and(
        eq(categories.weddingId, call.authorization.activeWeddingId!),
        lte(categories.expiresAt, now),
      ),
    );
  for (const { id } of expired) await remove(call, id, now, true);
}

export async function manageDecisionCategories<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  raw: DecisionCategoryCommand,
) {
  const { expectedVersion, change } = decisionCategoryCommandSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    const member = await writer(call, { kind: "catalog" });
    const { weddingId } = member;
    const now = new Date();
    const tx = call.session;
    await purgeExpired(call, now);
    const current = await catalog(tx, member, now);
    if (current.version !== expectedVersion)
      throw new DecisionError("conflict");
    await tx
      .insert(categories)
      .values(defaults(weddingId))
      .onConflictDoNothing();
    const update = async (
      id: string,
      values: Partial<
        Pick<
          typeof categories.$inferInsert,
          "name" | "position" | "hidden" | "expiresAt"
        >
      >,
    ) => {
      await tx
        .update(categories)
        .set({ ...values, version: sql`${categories.version}+1` })
        .where(category(weddingId, id));
    };
    if (change.action === "order") {
      if (!current.canManageSuggested) throw new DecisionError("denied");
      if (change.ids.every((id, i) => current.items[i]?.id === id))
        return current;
      for (const [position, id] of change.ids.entries())
        await update(id, { position });
      await emitPlanningEvent(
        call,
        "decision_category.reordered",
        "decision_catalog",
        weddingId,
        { order: change.ids },
        now,
      );
    } else if (change.action === "create") {
      const id = createUuidV7();
      await tx.insert(categories).values({ id, weddingId, name: change.name });
      // Advance the catalog revision on a permanent row. Otherwise deleting
      // or expiring the new category could revive the pre-create version.
      // No suggested category fields visible to users change.
      await update(suggestedDecisionCategories[0], {});
      await emitPlanningEvent(
        call,
        "decision_category.created",
        "decision_category",
        id,
        {},
        now,
      );
    } else {
      const { id } = change;
      const item = current.items.find((c) => c.id === id);
      if (
        !item ||
        !!item.expiresAt !==
          (change.action === "restore" || change.action === "delete")
      )
        throw new DecisionError("invalid");
      const suggested = suggestedDecisionCategories.some((key) => key === id);
      if (suggested && !current.canManageSuggested)
        throw new DecisionError("denied");
      if ("confirmName" in change && change.confirmName !== item.name)
        throw new DecisionError("conflict");
      if (change.action === "delete") await remove(call, id, now, false);
      else if (change.action === "rename" || change.action === "hide") {
        if (change.action === "rename") {
          if (item.name === change.name) return current;
          await update(id, { name: change.name });
        } else {
          if (item.hidden === change.hidden) return current;
          await update(id, { hidden: change.hidden });
        }
        const event =
          change.action === "rename"
            ? "renamed"
            : change.hidden
              ? "hidden"
              : "restored";
        await emitPlanningEvent(
          call,
          "decision_category." + event,
          "decision_catalog",
          weddingId,
          { categoryId: id },
          now,
        );
      } else {
        const trash = change.action === "trash";
        if (trash && change.confirmCount !== item.assigned)
          throw new DecisionError("conflict");
        const expiresAt = trash
          ? new Date(now.getTime() + 30 * 86400000)
          : null;
        await update(id, { expiresAt });
        const affected = await tx
          .select({
            ...projection,
            editable: sql<boolean>`${recordsFor(member, "edit")}`,
          })
          .from(d)
          .where(
            and(
              eq(d.weddingId, weddingId),
              trash
                ? eq(d.categoryId, id)
                : and(eq(d.restorableCategoryId, id), isNull(d.categoryId)),
            ),
          );
        for (const { editable, ...row } of affected) {
          if (!editable) throw new DecisionError("denied");
          const { id: decisionId, version, ...fields } = row;
          await saveChange(
            call,
            { id: decisionId, version, ...fields },
            { ...fields, categoryId: trash ? null : id },
            trash ? id : null,
          );
        }
        await emitPlanningEvent(
          call,
          trash ? "decision_category.trashed" : "decision_category.restored",
          "decision_category",
          id,
          {
            affected: affected.length,
            expiresAt: expiresAt?.toISOString() ?? null,
          },
          now,
        );
      }
    }
    return catalog(tx, member, now);
  });
}
