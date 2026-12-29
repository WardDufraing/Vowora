import { createHash } from "node:crypto";
import { and, desc, eq, lt, sql, inArray } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  createDecisionSchema,
  updateDecisionSchema,
  decisionFieldsSchema,
  type CreateDecision,
  type UpdateDecision,
  type DecisionFields,
} from "@vowora/contracts";
import {
  parseWeddingMembership,
  type AuthorizedServerOperation,
  type WeddingMembership,
} from "@vowora/domain";
import {
  decisions as d,
  decisionCategories as categories,
  decisionHistory as history,
  guestGroups,
  user,
} from "./schema.js";
import {
  DatabaseWeddingAuthorizationState,
  type WeddingDatabase,
} from "./weddings.js";
import {
  withAuthorizedTenantTransaction,
  assertAuthorizedRepositoryCall,
} from "./tenant.js";
import {
  writer,
  reader,
  target,
  permits,
  DecisionError,
  recordsFor,
  relationship,
  snapshot,
} from "./decision-access.js";
import { assignment, catalog, purgeExpired } from "./decision-categories.js";
import { visibleShares } from "./decision-shares.js";
import { activity, projection, saveChange } from "./decision-changes.js";

type Page = {
  limit: number;
  page?: { scope: string; id: string; version: number };
};
function validatePage({ limit, page }: Page, scope: string) {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    (page && page.scope !== scope)
  )
    throw new DecisionError("invalid");
}

// No Guests permission is inferred from Decisions View. Omit even the
// existence of a link. A caller lacking View cannot clear it either.
function visible<T extends DecisionFields>(row: T, member: WeddingMembership) {
  const copy = { ...row };
  if (!permits(member, "view", "guests")) delete copy.guestGroupId;
  return copy;
}

async function checkLink<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
  id?: string | null,
) {
  if (id === undefined) return;
  if (!permits(member, "view", "guests")) throw new DecisionError("denied");
  if (id === null) return;
  const [guest] = await db
    .select({ id: guestGroups.id })
    .from(guestGroups)
    .where(
      and(eq(guestGroups.weddingId, member.weddingId), eq(guestGroups.id, id)),
    );
  if (!guest) throw new DecisionError("denied");
}

// Dashboard entries deliberately exclude notes, options, guest links and
// catalog metadata. Apply record scope before projecting any titles or dates.
export function decisionAttention<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  input: { actorId: string; weddingId: string },
) {
  return snapshot(db).transaction(async (tx) => {
    const { member } = await reader(tx, input.actorId, input.weddingId);
    if (
      !permits(member, "view") &&
      !permits(member, "view", "decisions", "explicitly_shared")
    )
      throw new DecisionError("denied");
    return tx
      .select({
        id: d.id,
        title: d.title,
        status: d.status,
        dueDate: d.dueDate,
        categoryId: d.categoryId,
        categoryName: categories.name,
      })
      .from(d)
      .leftJoin(
        categories,
        and(
          eq(categories.weddingId, d.weddingId),
          eq(categories.id, d.categoryId),
        ),
      )
      .where(
        and(
          recordsFor(member, "view"),
          inArray(d.status, ["open", "deferred"]),
        ),
      )
      .orderBy(d.dueDate, d.id);
  });
}

export async function listDecisions<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  input: Page & { actorId: string; weddingId: string },
) {
  const { actorId, weddingId, limit, page } = input;
  return db.transaction(
    async (tx) => {
      const { member, scope } = await reader(tx, actorId, weddingId);
      validatePage(input, scope);
      // Unresolved first, dated before undated. UUIDv7 breaks ties in
      // creation order and also orders the resolved group (DEC-502/503).
      const resolved = sql<boolean>`${d.status} in ('decided','cancelled')`;
      const day = sql<string>`case when ${resolved} then 'infinity'::date else coalesce(${d.dueDate},'infinity'::date) end`;
      let after;
      if (page) {
        const [anchor] = await tx
          .select({ resolved, day: sql<string>`(${day})::text` })
          .from(d)
          .where(
            and(
              recordsFor(member, "view"),
              target(weddingId, page.id),
              eq(d.version, page.version),
            ),
          );
        if (!anchor) throw new DecisionError("invalid");
        after = sql`(${resolved},${day},${d.id}) > (${anchor.resolved}::boolean,${anchor.day}::date,${page.id}::uuid)`;
      }
      const rows = await tx
        .select({
          ...projection,
          editable: sql<boolean>`${recordsFor(member, "edit")}`,
        })
        .from(d)
        .where(and(recordsFor(member, "view"), after))
        .orderBy(resolved, day, d.id)
        .limit(limit + 1);
      const items = rows.slice(0, limit).map((row) => visible(row, member));
      const last = items.at(-1);
      const editable = permits(member, "edit", "decisions", "new_record");
      return {
        items,
        editable,
        creatable: editable,
        canLinkGuests: editable && permits(member, "view", "guests"),
        catalog: await catalog(tx, member, new Date()),
        next:
          last && rows.length > limit
            ? { scope, id: last.id, version: last.version }
            : null,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export function readDecision<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  id: string,
) {
  return withAuthorizedTenantTransaction(
    snapshot(db),
    operation,
    async (call) => {
      assertAuthorizedRepositoryCall(call, {
        area: "decisions",
        action: "view",
        visibility: "wedding_shared",
        resource: { kind: "existing", id },
      });
      const { actorId, activeWeddingId: weddingId } = call.authorization;
      const { member } = await reader(call.session, actorId, weddingId!);
      const [item] = await call.session
        .select(projection)
        .from(d)
        .where(and(target(weddingId!, id), recordsFor(member, "view")));
      if (!item) throw new DecisionError("denied");
      return visible(item, member);
    },
  );
}

export function readDecisionHistory<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  id: string,
  input: Page & { includeDetail?: boolean },
) {
  return withAuthorizedTenantTransaction(
    snapshot(db),
    operation,
    async (call) => {
      assertAuthorizedRepositoryCall(call, {
        area: "decisions",
        action: "view",
        visibility: "wedding_shared",
        resource: { kind: "existing", id },
      });
      const { actorId, activeWeddingId: weddingId } = call.authorization;
      const { member, scope } = await reader(call.session, actorId, weddingId!);
      const relation = await relationship(
        call.session,
        weddingId!,
        id,
        actorId,
      );
      if (!relation || !permits(member, "view", "decisions", relation))
        throw new DecisionError("denied");
      validatePage(input, scope);
      const { limit, page } = input;
      if (page && page.id !== id) throw new DecisionError("invalid");
      const rows = await call.session
        .select({
          actorId: history.actorId,
          actorName: user.name,
          actorHadView: history.actorHadView,
          occurredAt: history.occurredAt,
          version: history.version,
          previous: history.previous,
          current: history.current,
        })
        .from(history)
        .innerJoin(user, eq(user.id, history.actorId))
        .where(
          and(
            eq(history.weddingId, weddingId!),
            eq(history.decisionId, id),
            page ? lt(history.version, page.version) : undefined,
          ),
        )
        .orderBy(desc(history.version))
        .limit(limit + 1);
      // Retain attribution when a share or the underlying area access changes.
      const lostAccess = new Map<
        string,
        { hadShare: boolean; expired: boolean }
      >();
      const state = new DatabaseWeddingAuthorizationState(call.session);
      for (const actorId of new Set(
        rows.slice(0, limit).map((row) => row.actorId),
      )) {
        const loaded = await state.loadWeddingMembership({
          actorId,
          weddingId: weddingId!,
        });
        const relation = await relationship(
          call.session,
          weddingId!,
          id,
          actorId,
        );
        const actor = loaded && parseWeddingMembership(loaded.membership);
        if (actor && relation && permits(actor, "view", "decisions", relation))
          continue;
        // A retained share (current or revoked) proves earlier View even for
        // a creator who initially received only a receipt. Explicit removal
        // takes precedence over a later membership expiry.
        lostAccess.set(actorId, {
          hadShare: relation !== "workspace",
          expired:
            relation !== null &&
            actor?.status === "active" &&
            actor.accessExpiresAt !== null &&
            Date.parse(actor.accessExpiresAt) <= Date.now(),
        });
      }
      const items = rows
        .slice(0, limit)
        .map(({ previous, current, occurredAt, actorHadView, ...row }) => {
          const loss = lostAccess.get(row.actorId);
          const hadView = actorHadView || loss?.hadShare;
          return {
            ...row,
            accessRemoved: !!hadView && loss?.expired === false,
            accessExpired: !!hadView && loss?.expired === true,
            occurredAt: occurredAt.toISOString(),
            previous: previous && visible(previous, member),
            current: visible(current, member),
          };
        });
      const last = items.at(-1);
      const detail = input.includeDetail
        ? await decisionDetail(call.session, member, id, items)
        : undefined;
      return {
        detail,
        items,
        next:
          last && rows.length > limit
            ? { scope, id, version: last.version }
            : null,
      };
    },
  );
}

// Resolve the current item, attribution, linked guest names and sharing
// controls in the same repeatable-read transaction as the history page.
async function decisionDetail<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
  id: string,
  historyPage: readonly {
    previous: DecisionFields | null;
    current: DecisionFields;
  }[],
) {
  const [row] = await db
    .select({
      ...projection,
      editable: sql<boolean>`${recordsFor(member, "edit")}`,
    })
    .from(d)
    .where(and(target(member.weddingId, id), recordsFor(member, "view")));
  if (!row) throw new DecisionError("denied");
  const { editable, ...fields } = row;
  const item = visible(fields, member);
  const links = [
    item.guestGroupId,
    ...historyPage.flatMap((change) => [
      change.previous?.guestGroupId,
      change.current.guestGroupId,
    ]),
  ].filter((v): v is string => !!v);
  const linkedGroups =
    links.length && permits(member, "view", "guests")
      ? await db
          .select({ id: guestGroups.id, name: guestGroups.name })
          .from(guestGroups)
          .where(
            and(
              eq(guestGroups.weddingId, member.weddingId),
              inArray(guestGroups.id, links),
            ),
          )
      : [];
  return {
    item,
    editable,
    linkedGroups,
    catalog: await catalog(db, member, new Date()),
    shares: await visibleShares(db, member, id),
  };
}

export function createDecision<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  raw: CreateDecision,
) {
  const { requestId, ...fields } = createDecisionSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    const member = await writer(call, { kind: "new" });
    const { weddingId, actorId: creatorActorId } = member;
    await checkLink(call.session, member, fields.guestGroupId);
    const requestFingerprint = createHash("sha256")
      .update(JSON.stringify(fields))
      .digest("hex");
    const [existing] = await call.session
      .select({ ...projection, requestFingerprint: d.requestFingerprint })
      .from(d)
      .where(
        and(
          eq(d.weddingId, weddingId),
          eq(d.creatorActorId, creatorActorId),
          eq(d.requestId, requestId),
        ),
      );
    if (existing) {
      const { requestFingerprint: prior, ...item } = existing;
      if (prior !== requestFingerprint) throw new DecisionError("conflict");
      const relation = await relationship(
        call.session,
        weddingId,
        item.id,
        creatorActorId,
      );
      return relation && permits(member, "view", "decisions", relation)
        ? visible(item, member)
        : { id: item.id };
    }
    await purgeExpired(call, new Date());
    if (fields.categoryId)
      await assignment(call.session, weddingId, fields.categoryId);
    const [saved] = await call.session
      .insert(d)
      .values({
        ...fields,
        requestId,
        requestFingerprint,
        weddingId,
        creatorActorId,
      })
      .returning(projection);
    const actorHadView = permits(member, "view");
    await activity(call, saved!, null, actorHadView);
    return actorHadView ? visible(saved!, member) : { id: saved!.id };
  });
}

export function updateDecision<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  id: string,
  raw: UpdateDecision,
) {
  const { expectedVersion, ...patch } = updateDecisionSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    const member = await writer(call, { kind: "existing", id });
    const { weddingId } = member;
    const [before] = await call.session
      .select(projection)
      .from(d)
      .where(target(weddingId, id))
      .for("update");
    if (!before) throw new DecisionError("denied");
    if (before.version !== expectedVersion) throw new DecisionError("conflict");
    await purgeExpired(call, new Date());
    await checkLink(call.session, member, patch.guestGroupId);
    if (patch.categoryId && patch.categoryId !== before.categoryId)
      await assignment(call.session, weddingId, patch.categoryId);
    const { version, id: recordId, ...fields } = before;
    const next = { ...fields, ...patch };
    if (next.status !== before.status) {
      if (before.status === "decided" && next.status !== "open")
        throw new DecisionError("invalid");
      if (next.status === "deferred" && patch.dueDate === undefined)
        next.dueDate = null;
      if (next.status !== "decided" && patch.outcome === undefined)
        next.outcome = null;
      if (
        (next.status === "decided" || next.status === "cancelled") &&
        patch.reminderDate === undefined
      )
        next.reminderDate = null;
    }
    const valid = decisionFieldsSchema.parse(next);
    const saved = await saveChange(
      call,
      { id: recordId, version, ...fields },
      valid,
      valid.categoryId !== before.categoryId ? null : undefined,
    );
    return visible(saved, member);
  });
}
