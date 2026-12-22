import { createHash } from "node:crypto";
import { and, eq, gt, ne, or, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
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
  type WeddingPermissionAction,
  type RecordRelationship,
  createOutboxEventEnvelope,
} from "@vowora/domain";
import {
  weddingContacts as contacts,
  contactAppointments as appointments,
  weddingMemberships,
  weddingOrganizationAccesses,
  weddingOrganizationStaffAssignments,
  organizationMemberships,
  user,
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
  constructor(
    readonly reason:
      | "unavailable"
      | "conflict"
      | "invalid"
      | "invalid_appointment"
      | "invalid_type",
  ) {
    super("The contact operation could not be completed");
  }
}

function permits(
  member: WeddingMembership,
  action: WeddingPermissionAction,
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

export async function currentMember<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  actorId: string,
  weddingId: string,
) {
  const loaded = await new DatabaseWeddingAuthorizationState(
    db,
  ).loadWeddingMembership({ actorId, weddingId });
  if (!loaded) throw new ContactError("unavailable");
  const member = parseWeddingMembership(loaded.membership);
  return { member, scope: loaded.permissionScopeVersion };
}

async function audience<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  actorId: string,
  weddingId: string,
) {
  const { member, scope } = await currentMember(db, actorId, weddingId);
  if (
    !["workspace", "explicitly_shared", "assigned"].some((rel) =>
      permits(member, "view", rel as RecordRelationship),
    )
  )
    throw new ContactError("unavailable");
  return { member, scope };
}

function ownerRelationship(
  member: WeddingMembership,
  action: WeddingPermissionAction,
) {
  return permits(member, action, "assigned")
    ? ("assigned" as const)
    : ("explicitly_shared" as const);
}

function canCreateContact(member: WeddingMembership) {
  return (
    permits(member, "edit", "new_record") &&
    permits(member, "edit", ownerRelationship(member, "edit"))
  );
}

export async function canActorCreateContact<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  actorId: string,
  weddingId: string,
) {
  const { member } = await currentMember(db, actorId, weddingId);
  return canCreateContact(member);
}

// A Private contact is a record in the wedding directory, governed by wedding
// area permissions AND the contact's owner, partner or appointment relationship.
export function visible(
  member: WeddingMembership,
  action: WeddingPermissionAction = "view",
  essential = false,
) {
  const owner = eq(contacts.creatorActorId, member.actorId);
  const appointed = sql`exists(select 1 from ${appointments} join ${weddingMemberships}
    on ${weddingMemberships.id} = ${appointments.membershipId} and ${weddingMemberships.weddingId} = ${appointments.weddingId}
    where ${appointments.weddingId} = ${contacts.weddingId} and ${appointments.contactId} = ${contacts.id}
      and ${weddingMemberships.actorId} = ${member.actorId})`;
  return and(
    eq(contacts.weddingId, member.weddingId),
    eq(contacts.archived, false),
    or(
      essential && permits(member, action, "essential_contact")
        ? or(
            eq(contacts.visibility, "shared"),
            owner,
            appointed,
            member.role === "partner" ? sql`true` : undefined,
          )
        : undefined,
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

function contactEditRelationship(
  member: WeddingMembership,
  owner: string,
  visibility: ContactFields["visibility"],
) {
  if (owner === member.actorId) return ownerRelationship(member, "edit");
  return visibility === "private" && member.role !== "partner"
    ? ("explicitly_shared" as const)
    : ("workspace" as const);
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
          relationship: contactEditRelationship(
            member,
            row.owner,
            row.visibility,
          ),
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
    emergencySelected,
    archived,
  }: Row,
  member: WeddingMembership,
) {
  return {
    isOwner: creatorActorId === member.actorId,
    editable:
      !archived &&
      permits(
        member,
        "edit",
        contactEditRelationship(member, creatorActorId, visibility),
      ),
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
    emergencySelected,
    archived,
  };
}

async function detail<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
  row: Row,
  optionsOffset?: number,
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
  const ownerDetail = {
    ...record,
    appointedMembershipIds: appointed.map(({ id }) => id),
  };
  if (optionsOffset === undefined || !record.editable) return ownerDetail;
  const pageSize = 25;
  const candidates = () =>
    db
      .select({ membership: weddingMemberships, name: user.name })
      .from(weddingMemberships)
      .innerJoin(user, eq(user.id, weddingMemberships.actorId));
  const inWedding = and(
    eq(weddingMemberships.weddingId, member.weddingId),
    eq(weddingMemberships.status, "active"),
    ne(weddingMemberships.actorId, member.actorId),
  );
  const rows = await candidates()
    .where(inWedding)
    .orderBy(user.name, weddingMemberships.id)
    .limit(pageSize + 1)
    .offset(optionsOffset);
  // A selected person must be identifiable even before their choices page is loaded.
  const selected =
    optionsOffset === 0 && ownerDetail.appointedMembershipIds.length
      ? await candidates().where(
          and(
            inWedding,
            inArray(weddingMemberships.id, ownerDetail.appointedMembershipIds),
          ),
        )
      : [];
  const unique = new Map(
    [...selected, ...rows.slice(0, pageSize)].map((candidate) => [
      candidate.membership.id,
      candidate,
    ]),
  );
  const appointmentOptions: { id: string; name: string }[] = [];
  const state = new DatabaseWeddingAuthorizationState(db);
  for (const { membership, name } of unique.values()) {
    // Planner membership also depends on the current organization assignment.
    const active =
      membership.role === "planner"
        ? (
            await state.loadWeddingMembership({
              actorId: membership.actorId,
              weddingId: member.weddingId,
            })
          )?.membership
        : {
            actorId: membership.actorId,
            weddingId: membership.weddingId,
            role: membership.role,
            status: membership.status,
            permissionOverrides: membership.permissionOverrides,
            accessExpiresAt: membership.accessExpiresAt?.toISOString() ?? null,
          };
    if (
      active &&
      permits(parseWeddingMembership(active), "view", "explicitly_shared")
    )
      appointmentOptions.push({ id: membership.id, name });
  }
  return {
    ...ownerDetail,
    appointmentOptions,
    nextAppointmentOffset:
      rows.length > pageSize ? optionsOffset + pageSize : null,
  };
}

// Mutation authorization stays current until commit. Existing restriction
// writers lock the parent organization access too, including when inserting a
// previously absent individual restriction. Re-read that restriction after
// acquiring the access lock so a waiter sees the preceding commit.
async function lockedMembers<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  weddingId: string,
  filter: SQL,
) {
  const members = await db
    .select()
    .from(weddingMemberships)
    .where(and(eq(weddingMemberships.weddingId, weddingId), filter))
    .orderBy(weddingMemberships.id)
    .for("share");
  const result = new Map<string, WeddingMembership>();
  const state = new DatabaseWeddingAuthorizationState(db);
  for (const row of members) {
    if (row.role === "planner") {
      const locks = await db
        .select({ id: weddingOrganizationStaffAssignments.id })
        .from(weddingOrganizationAccesses)
        .innerJoin(
          weddingOrganizationStaffAssignments,
          and(
            eq(
              weddingOrganizationStaffAssignments.accessId,
              weddingOrganizationAccesses.id,
            ),
            eq(weddingOrganizationStaffAssignments.weddingMembershipId, row.id),
          ),
        )
        .innerJoin(
          organizationMemberships,
          and(
            eq(
              organizationMemberships.id,
              weddingOrganizationStaffAssignments.organizationMembershipId,
            ),
            eq(
              organizationMemberships.organizationId,
              weddingOrganizationAccesses.organizationId,
            ),
            eq(organizationMemberships.actorId, row.actorId),
          ),
        )
        .where(
          and(
            eq(weddingOrganizationAccesses.weddingId, weddingId),
            eq(weddingOrganizationAccesses.status, "active"),
            eq(weddingOrganizationStaffAssignments.status, "active"),
            eq(organizationMemberships.status, "active"),
          ),
        )
        .for("share");
      if (!locks.length) continue;
      const loaded = await state.loadWeddingMembership({
        actorId: row.actorId,
        weddingId,
      });
      if (loaded) result.set(row.id, parseWeddingMembership(loaded.membership));
    } else
      result.set(
        row.id,
        parseWeddingMembership({
          actorId: row.actorId,
          weddingId,
          status: row.status,
          role: row.role,
          accessExpiresAt: row.accessExpiresAt?.toISOString() ?? null,
          permissionOverrides: row.permissionOverrides,
        }),
      );
  }
  return result;
}

export async function writer<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  actorId: string,
  weddingId: string,
) {
  const members = await lockedMembers(
    db,
    weddingId,
    eq(weddingMemberships.actorId, actorId),
  );
  const member = members.values().next().value;
  if (!member) throw new ContactError("unavailable");
  return member;
}

function appointmentAccess(
  member: WeddingMembership,
  visibility: Row["visibility"],
  appointed: boolean,
  ownerId: string,
) {
  if (member.actorId === ownerId)
    return permits(member, "view", ownerRelationship(member, "view"));
  if (visibility === "shared" || member.role === "partner")
    return permits(member, "view", "workspace");
  return appointed && permits(member, "view", "explicitly_shared");
}

async function updateAppointments<HKT extends PgQueryResultHKT>(
  call: AuthorizedTenantTransaction<WeddingDatabase<HKT>>,
  record: Row,
  previousVisibility: Row["visibility"],
  ids: string[] | undefined,
) {
  const db = call.session;
  const scope = and(
    eq(appointments.weddingId, record.weddingId),
    eq(appointments.contactId, record.id),
  );
  const previous = await db
    .select({ id: appointments.membershipId })
    .from(appointments)
    .where(scope);
  const oldIds = new Set(previous.map(({ id }) => id)),
    newIds = new Set(ids ?? oldIds);
  const added = [...newIds].filter((id) => !oldIds.has(id)),
    removed = [...oldIds].filter((id) => !newIds.has(id));
  const changed =
    previousVisibility !== record.visibility
      ? [...new Set([...oldIds, ...newIds])]
      : [...added, ...removed];
  if (!changed.length) return;
  const members = await lockedMembers(
    db,
    record.weddingId,
    inArray(weddingMemberships.id, changed),
  );
  const gained: string[] = [],
    lost: string[] = [];
  for (const id of changed) {
    const member = members.get(id);
    if (
      newIds.has(id) &&
      !oldIds.has(id) &&
      (!member || !permits(member, "view", "explicitly_shared"))
    )
      throw new ContactError("invalid_appointment");
    if (!member) continue;
    const before = appointmentAccess(
      member,
      previousVisibility,
      oldIds.has(id),
      record.creatorActorId,
    );
    const after = appointmentAccess(
      member,
      record.visibility,
      newIds.has(id),
      record.creatorActorId,
    );
    if (after && !before) gained.push(id);
    if (before && !after) lost.push(id);
  }
  if (added.length)
    await db.insert(appointments).values(
      added.map((membershipId) => ({
        weddingId: record.weddingId,
        contactId: record.id,
        membershipId,
      })),
    );
  if (removed.length)
    await db
      .delete(appointments)
      .where(and(scope, inArray(appointments.membershipId, removed)));
  if (!gained.length && !lost.length) return;
  // Private handoff for authorized delivery under current recipient preferences.
  await appendAuthorizedOutboxEvent(
    call.authorization,
    db,
    createOutboxEventEnvelope(call.authorization, {
      eventId: createUuidV7(),
      schemaVersion: 1,
      eventType: "contact.appointments_changed",
      occurredAt: new Date().toISOString(),
      payload: {
        subjectId: record.id,
        addedMembershipIds: gained,
        removedMembershipIds: lost,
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
  optionsOffset?: number,
) {
  return db.transaction(
    async (tx) => {
      const { member } = await audience(tx, actorId, weddingId);
      return detail(
        tx,
        member,
        await visibleRecord(tx, member, id),
        optionsOffset,
      );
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
  excludeId?: string,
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
        excludeId ? ne(contacts.id, excludeId) : undefined,
        sql`label in (select jsonb_array_elements_text(${JSON.stringify(custom)}::jsonb))`,
      ),
    );
  if (allowed.length !== custom.length) throw new ContactError("invalid_type");
}

export async function createContact<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  raw: CreateContact,
) {
  const {
    requestId,
    emergencySelected = false,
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
    const member = await writer(call.session, actorId, weddingId!);
    if (!canCreateContact(member)) throw new ContactError("unavailable");
    const requestFingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          ...fields,
          ...(emergencySelected ? { emergencySelected } : {}),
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
        emergencySelected,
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
      await validateWrite(call.session, member, fields, created.id);
      if (appointedMembershipIds.length)
        await updateAppointments(
          call,
          created,
          created.visibility,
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
    const member = await writer(
      call.session,
      call.authorization.actorId,
      call.authorization.activeWeddingId!,
    );
    const current = await visibleRecord(call.session, member, id);
    if (current.version !== expectedVersion) throw new ContactError("conflict");
    const { appointedMembershipIds, visibility, ...content } =
      changes as Partial<UpdateContact>;
    const owner = current.creatorActorId === member.actorId;
    if (
      fields &&
      !owner &&
      (visibility !== current.visibility ||
        appointedMembershipIds !== undefined)
    )
      throw new ContactError("unavailable");
    // Only the owner writes the visibility column. CAS ties every change to
    // the same version on which this authorization decision was based.
    const patch = fields
      ? { ...content, ...(owner ? { visibility } : {}) }
      : { archived: true };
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
    if (
      appointedMembershipIds !== undefined ||
      current.visibility !== updated.visibility
    )
      await updateAppointments(
        call,
        updated,
        current.visibility,
        appointedMembershipIds,
      );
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

// The schedule service supplies a capability for the recipient and schedule it
// will save or print. Only identifiers and source versions cross this boundary.
export async function listScheduleEmergencyContacts<
  HKT extends PgQueryResultHKT,
>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  scheduleId: string,
  material: "offline" | "pdf",
) {
  if (material !== "offline" && material !== "pdf")
    throw new ContactError("invalid");
  const action = material === "pdf" ? "download_export" : "view";
  return db.transaction(
    (tx) =>
      withAuthorizedTenantTransaction(tx, operation, async (call) => {
        assertAuthorizedRepositoryCall(call, {
          area: "schedule",
          action,
          visibility: "wedding_shared",
          resource: { kind: "existing", id: scheduleId },
        });
        const { member } = await currentMember(
          call.session,
          call.authorization.actorId,
          call.authorization.activeWeddingId!,
        );
        return call.session
          .select({ id: contacts.id, version: contacts.version })
          .from(contacts)
          .where(
            and(
              eq(contacts.emergencySelected, true),
              visible(member, action, true),
            ),
          )
          .orderBy(contacts.id);
      }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
