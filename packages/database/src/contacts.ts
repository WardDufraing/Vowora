import { createHash } from "node:crypto";
import { and, eq, gt, ne, or, sql } from "drizzle-orm";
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
} from "@vowora/domain";
import { weddingContacts as contacts } from "./schema.js";
import {
  DatabaseWeddingAuthorizationState,
  type WeddingDatabase,
} from "./weddings.js";
import {
  assertAuthorizedRepositoryCall,
  withAuthorizedTenantTransaction,
} from "./tenant.js";
import { emitPlanningEvent } from "./planning-events.js";

export class ContactError extends Error {
  constructor(readonly reason: "unavailable" | "conflict" | "invalid") {
    super("The contact operation could not be completed");
  }
}

function permits(member: WeddingMembership, action: "view" | "edit") {
  return evaluateWeddingRecordPermission(member, {
    actorId: member.actorId,
    weddingId: member.weddingId,
    area: "contacts",
    action,
    relationship: "workspace",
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
  if (!permits(member, "view")) throw new ContactError("unavailable");
  return { member, scope: loaded.permissionScopeVersion };
}

// Every read surface (including the duplicate source), replay and existing-record
// mutation uses the same server-owned visibility and lifecycle predicate.
function visible(member: WeddingMembership) {
  return and(
    eq(contacts.weddingId, member.weddingId),
    eq(contacts.archived, false),
    eq(contacts.visibility, "shared"),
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
    if (!permits(member, "view")) return undefined;
    const [row] = await db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(visible(member), eq(contacts.id, input.recordId)))
      .limit(1);
    return row
      ? {
          weddingId: this.weddingId,
          area: "contacts" as const,
          relationship: "workspace" as const,
          visibility: "wedding_shared" as const,
        }
      : undefined;
  }
}

type Row = typeof contacts.$inferSelect;
function view({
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
}: Row) {
  return {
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
      return view(await visibleRecord(tx, member, id));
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
      const items = rows.slice(0, limit).map(view);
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
  if (!permits(member, "edit") || input.visibility !== "shared")
    throw new ContactError("unavailable");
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
  const { requestId, ...fields } = createContactSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    assertAuthorizedRepositoryCall(call, {
      area: "contacts",
      action: "edit",
      visibility: "wedding_shared",
      resource: { kind: "new" },
    });
    const { actorId, activeWeddingId: weddingId } = call.authorization;
    const { member } = await audience(call.session, actorId, weddingId!);
    await validateWrite(call.session, member, fields);
    const requestFingerprint = createHash("sha256")
      .update(JSON.stringify(fields))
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
      await emitPlanningEvent(
        call,
        "contact.created",
        "contact",
        created.id,
        {},
        new Date(),
      );
      return view(created);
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
    return view(existing);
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
    await visibleRecord(call.session, member, id);
    if (!permits(member, "edit")) throw new ContactError("unavailable");
    const patch = fields ? changes : { archived: true };
    if (fields) await validateWrite(call.session, member, fields);
    const [updated] = await call.session
      .update(contacts)
      .set({ ...patch, version: expectedVersion + 1 })
      .where(
        and(
          visible(member),
          eq(contacts.id, id),
          eq(contacts.version, expectedVersion),
        ),
      )
      .returning();
    if (!updated) throw new ContactError("conflict");
    await emitPlanningEvent(
      call,
      fields ? "contact.updated" : "contact.archived",
      "contact",
      id,
      {},
      new Date(),
    );
    return view(updated);
  });
}
