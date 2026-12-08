import { createHash } from "node:crypto";
import { and, eq, gt, ne, or, inArray, sql } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  archiveContactSchema,
  createContactSchema,
  suggestedContactTypes,
  updateContactSchema,
  type ContactFields,
  type ContactQuery,
  type CreateContact,
  type UpdateContact,
} from "@vowora/contracts";
import {
  evaluateWeddingRecordPermission,
  parseWeddingMembership,
  type AuthorizedServerOperation,
  type WeddingMembership,
  type RecordRelationship,
  createOutboxEventEnvelope,
} from "@vowora/domain";
import {
  weddingContacts as contacts,
  contactAppointments as appointments,
  weddingMemberships,
} from "./schema.js";
import {
  DatabaseWeddingAuthorizationState,
  type WeddingDatabase,
} from "./weddings.js";
import {
  assertAuthorizedRepositoryCall,
  withAuthorizedTenantTransaction,
} from "./tenant.js";
import { appendAuthorizedOutboxEvent } from "./audit-outbox.js";
import { createUuidV7 } from "./uuid.js";
import type { AuthorizedTenantTransaction } from "./tenant.js";
import { emitPlanningEvent } from "./planning-events.js";

export class ContactError extends Error {
  constructor(readonly reason: "unavailable" | "conflict" | "invalid") {
    super("The contact operation could not be completed");
  }
}

function permits(
  member: WeddingMembership,
  action: "view" | "edit",
  relationship: RecordRelationship,
) {
  return evaluateWeddingRecordPermission(member, {
    actorId: member.actorId,
    weddingId: member.weddingId,
    area: "contacts",
    action,
    relationship,
    visibility: "wedding_shared",
  }).allowed;
}

async function audience<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  actorId: string,
  weddingId: string,
) {
  const loaded = await new DatabaseWeddingAuthorizationState(
    db,
  ).loadWeddingMembership({ actorId, weddingId });
  if (!loaded) throw new ContactError("unavailable");
  const member = parseWeddingMembership(loaded.membership);
  if (
    !["workspace", "explicitly_shared", "assigned"].some((rel) =>
      permits(member, "view", rel as RecordRelationship),
    )
  )
    throw new ContactError("unavailable");
  return { member, scope: loaded.permissionScopeVersion };
}

function ownerRelationship(member: WeddingMembership, action: "view" | "edit") {
  return permits(member, action, "assigned")
    ? ("assigned" as const)
    : ("explicitly_shared" as const);
}

// A Private contact is a record in the wedding directory, governed by wedding
// area permissions AND the contact's owner, partner or appointment relationship.
function visible(member: WeddingMembership, action: "view" | "edit" = "view") {
  const owner = eq(contacts.creatorActorId, member.actorId);
  const appointed = sql`exists(select 1 from ${appointments} join ${weddingMemberships}
    on ${weddingMemberships.id} = ${appointments.membershipId} and ${weddingMemberships.weddingId} = ${appointments.weddingId}
    where ${appointments.weddingId} = ${contacts.weddingId} and ${appointments.contactId} = ${contacts.id}
      and ${weddingMemberships.actorId} = ${member.actorId})`;
  return and(
    eq(contacts.weddingId, member.weddingId),
    eq(contacts.archived, false),
    or(
      permits(member, action, ownerRelationship(member, action))
        ? owner
        : undefined,
      permits(member, action, "workspace")
        ? member.role === "partner"
          ? sql`true`
          : eq(contacts.visibility, "shared")
        : undefined,
      permits(member, action, "explicitly_shared")
        ? and(eq(contacts.visibility, "private"), appointed)
        : undefined,
      sql`false`,
    ),
  );
}

export class ContactAuthorizationState<
  HKT extends PgQueryResultHKT,
> extends DatabaseWeddingAuthorizationState<HKT> {
  constructor(
    private readonly contactDatabase: WeddingDatabase<HKT>,
    private readonly weddingId: string,
  ) {
    super(contactDatabase);
  }
  override async loadWeddingRecord(input: {
    actorId: string;
    recordId: string;
    authorizationSession?: unknown;
  }) {
    const db = (input.authorizationSession ??
      this.contactDatabase) as WeddingDatabase<HKT>;
    const loaded = await this.loadWeddingMembership({
      ...input,
      weddingId: this.weddingId,
    });
    if (!loaded) return undefined;
    const member = parseWeddingMembership(loaded.membership);
    const [row] = await db
      .select({
        owner: contacts.creatorActorId,
        visibility: contacts.visibility,
      })
      .from(contacts)
      .where(and(visible(member), eq(contacts.id, input.recordId)))
      .limit(1);
    return row
      ? {
          weddingId: this.weddingId,
          area: "contacts" as const,
          relationship:
            row.owner === input.actorId
              ? ownerRelationship(member, "edit")
              : row.visibility === "private" && member.role !== "partner"
                ? ("explicitly_shared" as const)
                : ("workspace" as const),
          visibility: "wedding_shared" as const,
        }
      : undefined;
  }
}

type Row = typeof contacts.$inferSelect;
function view(
  {
    creatorActorId,
    id,
    name,
    role,
    company,
    address,
    notes,
    types,
    methods,
    visibility,
    version,
    archived,
  }: Row,
  member: WeddingMembership,
) {
  return {
    isOwner: creatorActorId === member.actorId,
    id,
    name,
    role,
    company,
    address,
    notes,
    types,
    methods,
    visibility,
    version,
    archived,
  };
}

async function detail<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
  row: Row,
) {
  const record = view(row, member);
  if (!record.isOwner) return record;
  const appointed = await db
    .select({ id: appointments.membershipId })
    .from(appointments)
    .where(
      and(
        eq(appointments.weddingId, member.weddingId),
        eq(appointments.contactId, row.id),
      ),
    )
    .orderBy(appointments.membershipId);
  return { ...record, appointedMembershipIds: appointed.map(({ id }) => id) };
}

async function replaceAppointments<HKT extends PgQueryResultHKT>(
  call: AuthorizedTenantTransaction<WeddingDatabase<HKT>>,
  owner: WeddingMembership,
  contactId: string,
  ids: string[],
) {
  const db = call.session;
  const scope = and(
    eq(appointments.weddingId, owner.weddingId),
    eq(appointments.contactId, contactId),
  );
  const previous = await db
    .select({ id: appointments.membershipId })
    .from(appointments)
    .where(scope);
  const oldIds = new Set(previous.map(({ id }) => id)),
    newIds = new Set(ids);
  const added = ids.filter((id) => !oldIds.has(id)),
    removed = [...oldIds].filter((id) => !newIds.has(id));
  if (!added.length && !removed.length) return;
  if (added.length) {
    const targets = await db
      .select()
      .from(weddingMemberships)
      .where(
        and(
          eq(weddingMemberships.weddingId, owner.weddingId),
          inArray(weddingMemberships.id, added),
        ),
      );
    if (targets.length !== added.length) throw new ContactError("unavailable");
    const state = new DatabaseWeddingAuthorizationState(db);
    for (const target of targets) {
      // Organization planners' effective grants come from their current assignment.
      const current =
        target.role === "planner"
          ? (
              await state.loadWeddingMembership({
                actorId: target.actorId,
                weddingId: owner.weddingId,
              })
            )?.membership
          : {
              actorId: target.actorId,
              weddingId: target.weddingId,
              status: target.status,
              role: target.role,
              accessExpiresAt: target.accessExpiresAt?.toISOString() ?? null,
              permissionOverrides: target.permissionOverrides,
            };
      if (
        !current ||
        !permits(parseWeddingMembership(current), "view", "explicitly_shared")
      )
        throw new ContactError("unavailable");
    }
    await db.insert(appointments).values(
      added.map((membershipId) => ({
        weddingId: owner.weddingId,
        contactId,
        membershipId,
      })),
    );
  }
  if (removed.length)
    await db
      .delete(appointments)
      .where(and(scope, inArray(appointments.membershipId, removed)));
  // This is a private delivery handoff, outside workspace activity. Consumers
  // recheck current audience and preferences before rendering anything (16-b/c).
  await appendAuthorizedOutboxEvent(
    call.authorization,
    db,
    createOutboxEventEnvelope(call.authorization, {
      eventId: createUuidV7(),
      schemaVersion: 1,
      eventType: "contact.appointments_changed",
      occurredAt: new Date().toISOString(),
      payload: {
        subjectId: contactId,
        addedMembershipIds: added,
        removedMembershipIds: removed,
      },
    }),
  );
}

async function visibleRecord<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
  id: string,
) {
  const [row] = await db
    .select()
    .from(contacts)
    .where(and(visible(member), eq(contacts.id, id)))
    .limit(1);
  if (!row) throw new ContactError("unavailable");
  return row;
}

export async function readContact<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  actorId: string,
  weddingId: string,
  id: string,
) {
  return db.transaction(
    async (tx) => {
      const { member } = await audience(tx, actorId, weddingId);
      return detail(tx, member, await visibleRecord(tx, member, id));
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

function duplicatesOf(source: Row) {
  // Compare whole normalized fields. An advisory match never prevents creation.
  const emails = source.methods
    .filter((m) => m.kind === "email")
    .map((m) => m.value.toLowerCase());
  const phones = source.methods
    .filter((m) => m.kind === "phone")
    .map((m) => m.value.replace(/\D/g, ""));
  return and(
    ne(contacts.id, source.id),
    or(
      sql`lower(btrim(${contacts.name})) = lower(btrim(${source.name}))`,
      sql`exists (select 1 from jsonb_to_recordset(${contacts.methods}) as m(kind text, value text)
      where (m.kind = 'email' and lower(m.value) in (select jsonb_array_elements_text(${JSON.stringify(emails)}::jsonb)))
         or (m.kind = 'phone' and regexp_replace(m.value,'[^0-9]','','g') in (select jsonb_array_elements_text(${JSON.stringify(phones)}::jsonb))))`,
    ),
  );
}

export async function listContacts<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  input: {
    actorId: string;
    weddingId: string;
    query: Pick<ContactQuery, "search" | "type" | "duplicateOf" | "limit">;
    page?: { afterId: string; scope: string };
  },
) {
  return db.transaction(
    async (tx) => {
      const { member, scope } = await audience(
        tx,
        input.actorId,
        input.weddingId,
      );
      if (input.page && input.page.scope !== scope)
        throw new ContactError("invalid");
      const { search, type, duplicateOf, limit } = input.query;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new ContactError("invalid");
      const duplicate = duplicateOf
        ? duplicatesOf(await visibleRecord(tx, member, duplicateOf))
        : undefined;
      const searchFilter = search
        ? sql`(strpos(lower(concat_ws(' ', ${contacts.name}, ${contacts.role}, ${contacts.company}, ${contacts.address})), lower(${search})) > 0
      or exists (select 1 from jsonb_to_recordset(${contacts.methods}) as m(value text)
        where strpos(lower(m.value),lower(${search})) > 0))`
        : undefined;
      const rows = await tx
        .select()
        .from(contacts)
        .where(
          and(
            visible(member),
            duplicate,
            searchFilter,
            type
              ? sql`exists(select 1 from unnest(${contacts.types}) label where lower(label) = lower(${type}))`
              : undefined,
            input.page ? gt(contacts.id, input.page.afterId) : undefined,
          ),
        )
        .orderBy(contacts.id)
        .limit(limit + 1);
      const items = rows.slice(0, limit).map((row) => view(row, member));
      return {
        items,
        scope,
        next: rows.length > limit ? items.at(-1)!.id : null,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function validateWrite<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
  input: ContactFields,
) {
  if (member.role === "partner") return;
  const custom = input.types.filter(
    (type) => !(suggestedContactTypes as readonly string[]).includes(type),
  );
  if (!custom.length) return;
  // Collaborators can reuse couple-defined labels already visible to them.
  // A label on a hidden contact cannot be discovered by trying its spelling.
  const allowed = await db
    .selectDistinct({ label: sql<string>`label` })
    .from(contacts)
    .crossJoin(sql`lateral unnest(${contacts.types}) label`)
    .where(
      and(
        visible(member),
        sql`label in (select jsonb_array_elements_text(${JSON.stringify(custom)}::jsonb))`,
      ),
    );
  if (allowed.length !== custom.length) throw new ContactError("unavailable");
}

export async function createContact<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  raw: CreateContact,
) {
  const {
    requestId,
    appointedMembershipIds = [],
    ...fields
  } = createContactSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    assertAuthorizedRepositoryCall(call, {
      area: "contacts",
      action: "edit",
      visibility: "wedding_shared",
      resource: { kind: "new" },
    });
    const { actorId, activeWeddingId: weddingId } = call.authorization;
    const { member } = await audience(call.session, actorId, weddingId!);
    if (!permits(member, "edit", ownerRelationship(member, "edit")))
      throw new ContactError("unavailable");
    await validateWrite(call.session, member, fields);
    const requestFingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          ...fields,
          appointedMembershipIds: [...appointedMembershipIds].sort(),
        }),
      )
      .digest("hex");
    const [created] = await call.session
      .insert(contacts)
      .values({
        ...fields,
        weddingId: member.weddingId,
        creatorActorId: actorId,
        requestId,
        requestFingerprint,
      })
      .onConflictDoNothing({
        target: [
          contacts.weddingId,
          contacts.creatorActorId,
          contacts.requestId,
        ],
      })
      .returning();
    if (created) {
      if (appointedMembershipIds.length)
        await replaceAppointments(
          call,
          member,
          created.id,
          appointedMembershipIds,
        );
      if (created.visibility === "shared")
        await emitPlanningEvent(
          call,
          "contact.created",
          "contact",
          created.id,
          {},
          new Date(),
        );
      return detail(call.session, member, created);
    }
    const [existing] = await call.session
      .select()
      .from(contacts)
      .where(
        and(
          visible(member),
          eq(contacts.creatorActorId, actorId),
          eq(contacts.requestId, requestId),
        ),
      )
      .limit(1);
    if (!existing || existing.requestFingerprint !== requestFingerprint)
      throw new ContactError("conflict");
    return detail(call.session, member, existing);
  });
}

export async function changeContact<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  id: string,
  change:
    | { kind: "update"; input: UpdateContact }
    | { kind: "archive"; input: { expectedVersion: number } },
) {
  const fields =
    change.kind === "update"
      ? updateContactSchema.parse(change.input)
      : undefined;
  const { expectedVersion, ...changes } =
    fields ?? archiveContactSchema.parse(change.input);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    assertAuthorizedRepositoryCall(call, {
      area: "contacts",
      action: "edit",
      visibility: "wedding_shared",
      resource: { kind: "existing", id },
    });
    const { member } = await audience(
      call.session,
      call.authorization.actorId,
      call.authorization.activeWeddingId!,
    );
    const current = await visibleRecord(call.session, member, id);
    const { appointedMembershipIds, ...content } =
      changes as Partial<UpdateContact>;
    if (
      fields &&
      current.creatorActorId !== member.actorId &&
      (fields.visibility !== current.visibility ||
        appointedMembershipIds !== undefined)
    )
      throw new ContactError("unavailable");
    const patch = fields ? content : { archived: true };
    if (fields) await validateWrite(call.session, member, fields);
    const [updated] = await call.session
      .update(contacts)
      .set({ ...patch, version: expectedVersion + 1 })
      .where(
        and(
          visible(member, "edit"),
          eq(contacts.id, id),
          eq(contacts.version, expectedVersion),
        ),
      )
      .returning();
    if (!updated) throw new ContactError("conflict");
    if (appointedMembershipIds !== undefined)
      await replaceAppointments(call, member, id, appointedMembershipIds);
    // Individual share changes do not enter shared workspace activity (DEC-463).
    if (
      current.visibility === "shared" &&
      updated.visibility === "shared" &&
      appointedMembershipIds === undefined
    )
      await emitPlanningEvent(
        call,
        fields ? "contact.updated" : "contact.archived",
        "contact",
        id,
        {},
        new Date(),
      );
    return detail(call.session, member, updated);
  });
}
