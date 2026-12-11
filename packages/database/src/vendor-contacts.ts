import { and, eq, or } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  vendorContactChangeSchema,
  type VendorContactChange,
} from "@vowora/contracts";
import {
  evaluateWeddingRecordPermission,
  type WeddingMembership,
  type WeddingPermissionAction,
  type RecordRelationship,
  type AuthorizedServerOperation,
} from "@vowora/domain";
import { ContactError, currentMember, visible, writer } from "./contacts.js";
import {
  weddingVendors as vendors,
  vendorRecordRelationships as relationships,
  vendorContactLinks as links,
  weddingContacts as contacts,
} from "./schema.js";
import {
  DatabaseWeddingAuthorizationState,
  type WeddingDatabase,
} from "./weddings.js";
import {
  assertAuthorizedRepositoryCall,
  withAuthorizedTenantTransaction,
} from "./tenant.js";
import { emitPlanningEvent } from "./planning-events.js";

async function vendorAccess<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  member: WeddingMembership,
  vendorId: string,
  action: WeddingPermissionAction,
) {
  const rows = await db
    .select({
      recordRelationship: relationships.relationship,
      version: vendors.contactVersion,
    })
    .from(vendors)
    .leftJoin(
      relationships,
      and(
        eq(relationships.weddingId, vendors.weddingId),
        eq(relationships.vendorId, vendors.id),
        eq(relationships.actorId, member.actorId),
      ),
    )
    .where(
      and(eq(vendors.weddingId, member.weddingId), eq(vendors.id, vendorId)),
    );
  if (!rows.length) return undefined;
  const candidates: Exclude<RecordRelationship, "new_record">[] = [
    "workspace",
    ...rows.flatMap((row) =>
      row.recordRelationship ? [row.recordRelationship] : [],
    ),
  ];
  const relationship = candidates.find(
    (relationship) =>
      evaluateWeddingRecordPermission(member, {
        actorId: member.actorId,
        weddingId: member.weddingId,
        area: "vendors",
        action,
        relationship,
        visibility: "wedding_shared",
      }).allowed,
  );
  return relationship ? { relationship, version: rows[0]!.version } : undefined;
}

// Only wedding vendor identities can resolve here. Organization library records
// have a separate visibility boundary and cannot be passed as wedding vendors.
export class VendorContactAuthorizationState<
  HKT extends PgQueryResultHKT,
> extends DatabaseWeddingAuthorizationState<HKT> {
  constructor(
    private readonly db: WeddingDatabase<HKT>,
    private readonly weddingId: string,
    private readonly action: WeddingPermissionAction,
  ) {
    super(db);
  }
  override async loadWeddingRecord(input: {
    actorId: string;
    recordId: string;
    authorizationSession?: unknown;
  }) {
    const session = (input.authorizationSession ??
      this.db) as WeddingDatabase<HKT>;
    const { member } = await currentMember(
      session,
      input.actorId,
      this.weddingId,
    );
    const access = await vendorAccess(
      session,
      member,
      input.recordId,
      this.action,
    );
    return access
      ? {
          weddingId: this.weddingId,
          area: "vendors" as const,
          relationship: access.relationship,
          visibility: "wedding_shared" as const,
        }
      : undefined;
  }
}

// The vendor service supplies the exact record capability. Only an editor gets
// a review indicator for an unresolved designation; no restricted ID or role
// is returned. A source contact's details are never stored on a vendor.
export async function readVendorContacts<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  vendorId: string,
) {
  const action = operation.action === "edit" ? "edit" : "view";
  return db.transaction(
    (tx) =>
      withAuthorizedTenantTransaction(tx, operation, async (call) => {
        assertAuthorizedRepositoryCall(call, {
          area: "vendors",
          action,
          visibility: "wedding_shared",
          resource: { kind: "existing", id: vendorId },
        });
        const { member } = await currentMember(
          call.session,
          call.authorization.actorId,
          call.authorization.activeWeddingId!,
        );
        if (!(await vendorAccess(call.session, member, vendorId, action)))
          throw new ContactError("unavailable");
        const editor = await vendorAccess(
          call.session,
          member,
          vendorId,
          "edit",
        );
        const rows = await call.session
          .select({
            id: contacts.id,
            linked: links.linked,
            name: contacts.name,
            version: contacts.version,
            role: links.role,
            isPrimary: links.isPrimary,
            isWeddingDay: links.isWeddingDay,
          })
          .from(links)
          .leftJoin(
            contacts,
            and(
              eq(links.contactId, contacts.id),
              eq(links.weddingId, contacts.weddingId),
              visible(member),
            ),
          )
          .where(
            and(
              eq(links.weddingId, member.weddingId),
              eq(links.vendorId, vendorId),
              or(
                eq(links.linked, true),
                eq(links.isPrimary, true),
                eq(links.isWeddingDay, true),
              ),
            ),
          )
          .orderBy(links.contactId);
        const primary = rows.find((row) => row.isPrimary);
        const weddingDay = rows.find((row) => row.isWeddingDay);
        return {
          contacts: rows.flatMap((row) =>
            row.linked && row.id && row.name && row.version
              ? [
                  {
                    id: row.id,
                    name: row.name,
                    version: row.version,
                    role: row.role,
                    isPrimary: row.isPrimary,
                    isWeddingDay: row.isWeddingDay,
                  },
                ]
              : [],
          ),
          ...(editor
            ? {
                version: editor.version,
                needsReview: {
                  primary:
                    !!primary && (!primary.linked || primary.id === null),
                  weddingDay:
                    !!weddingDay &&
                    (!weddingDay.linked || weddingDay.id === null),
                },
                reviewContactIds: {
                  ...(primary?.id && !primary.linked
                    ? { primary: primary.id }
                    : {}),
                  ...(weddingDay?.id && !weddingDay.linked
                    ? { weddingDay: weddingDay.id }
                    : {}),
                },
              }
            : {}),
        };
      }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

// A contact update changes its version and locks the same parent row even
// when only its private appointments are changed. Recheck after waiting.
async function lockVisibleContact<HKT extends PgQueryResultHKT>(
  session: WeddingDatabase<HKT>,
  member: WeddingMembership,
  contactId: string,
) {
  const contactScope = and(
    eq(contacts.weddingId, member.weddingId),
    eq(contacts.id, contactId),
  );
  const [lockedSource] = await session
    .select({ id: contacts.id })
    .from(contacts)
    .where(and(contactScope, visible(member)))
    .for("share");
  if (!lockedSource) throw new ContactError("unavailable");
  const [source] = await session
    .select({ visibility: contacts.visibility })
    .from(contacts)
    .where(and(contactScope, visible(member)));
  if (!source) throw new ContactError("unavailable");
  return source;
}

export async function changeVendorContact<HKT extends PgQueryResultHKT>(
  db: WeddingDatabase<HKT>,
  operation: AuthorizedServerOperation,
  vendorId: string,
  contactId: string,
  raw: VendorContactChange,
) {
  const change = vendorContactChangeSchema.parse(raw);
  return withAuthorizedTenantTransaction(db, operation, async (call) => {
    assertAuthorizedRepositoryCall(call, {
      area: "vendors",
      action: "edit",
      visibility: "wedding_shared",
      resource: { kind: "existing", id: vendorId },
    });
    const session = call.session;
    const weddingId = call.authorization.activeWeddingId!;
    const member = await writer(session, call.authorization.actorId, weddingId);
    const vendorScope = and(
      eq(vendors.id, vendorId),
      eq(vendors.weddingId, weddingId),
    );
    // Serialize role/designation changes with vendor access changes. Check
    // authoritative permissions and the contact again after obtaining locks.
    await session
      .select({ id: vendors.id })
      .from(vendors)
      .where(vendorScope)
      .for("update");
    const editor = await vendorAccess(session, member, vendorId, "edit");
    if (!editor) throw new ContactError("unavailable");
    const source = await lockVisibleContact(session, member, contactId);
    let touchesPrivate = source.visibility === "private";
    if (editor.version !== change.expectedVersion)
      throw new ContactError("conflict");
    const scope = and(
      eq(links.weddingId, weddingId),
      eq(links.vendorId, vendorId),
    );
    const exact = and(scope, eq(links.contactId, contactId));
    const [link] = await session.select().from(links).where(exact);
    if (change.kind === "link") {
      if (link?.linked) throw new ContactError("conflict");
      if (link)
        await session
          .update(links)
          .set({ role: change.role, linked: true })
          .where(exact);
      else
        await session
          .insert(links)
          .values({ weddingId, vendorId, contactId, role: change.role });
    } else {
      if (
        !link ||
        (!link.linked && !(change.kind === "designation" && !change.selected))
      )
        throw new ContactError("unavailable");
      if (change.kind === "designation") {
        const flag =
          change.designation === "primary" ? "isPrimary" : "isWeddingDay";
        if (change.selected) {
          const [previous] = await session
            .select({ id: links.contactId })
            .from(links)
            .where(and(scope, eq(links[flag], true)));
          if (previous && previous.id !== contactId) {
            const replaced = await lockVisibleContact(
              session,
              member,
              previous.id,
            );
            touchesPrivate ||= replaced.visibility === "private";
            await session
              .update(links)
              .set({ [flag]: false })
              .where(and(scope, eq(links.contactId, previous.id)));
          }
        }
        await session
          .update(links)
          .set({ [flag]: change.selected })
          .where(exact);
      } else {
        await session
          .update(links)
          .set(
            change.kind === "unlink"
              ? { linked: false }
              : { role: change.role },
          )
          .where(exact);
      }
    }
    const version = editor.version + 1;
    await session
      .update(vendors)
      .set({ contactVersion: version })
      .where(vendorScope);
    // Keep contact identities, roles, and private changes out of shared activity.
    if (!touchesPrivate)
      await emitPlanningEvent(
        call,
        "vendor.contacts_updated",
        "vendor",
        vendorId,
        {},
        new Date(),
      );
    return { version };
  });
}

// The schedule module calls this only for vendors relevant to that schedule.
// Both capabilities refer to the same recipient and material in one snapshot.
export async function readScheduleVendorDayContact<
  HKT extends PgQueryResultHKT,
>(
  db: WeddingDatabase<HKT>,
  schedule: { id: string; operation: AuthorizedServerOperation },
  vendor: { id: string; operation: AuthorizedServerOperation },
  material: "offline" | "pdf",
) {
  if (material !== "offline" && material !== "pdf")
    throw new ContactError("invalid");
  const action = material === "pdf" ? "download_export" : "view";
  return db.transaction(
    (tx) =>
      withAuthorizedTenantTransaction(
        tx,
        schedule.operation,
        async (scheduleCall) => {
          assertAuthorizedRepositoryCall(scheduleCall, {
            area: "schedule",
            action,
            visibility: "wedding_shared",
            resource: { kind: "existing", id: schedule.id },
          });
          return withAuthorizedTenantTransaction(
            scheduleCall.session,
            vendor.operation,
            async (call) => {
              assertAuthorizedRepositoryCall(call, {
                area: "vendors",
                action,
                visibility: "wedding_shared",
                resource: { kind: "existing", id: vendor.id },
              });
              const { actorId, activeWeddingId } = scheduleCall.authorization;
              if (
                actorId !== call.authorization.actorId ||
                activeWeddingId !== call.authorization.activeWeddingId
              )
                throw new ContactError("unavailable");
              const { member } = await currentMember(
                call.session,
                actorId,
                activeWeddingId!,
              );
              if (
                !(await vendorAccess(call.session, member, vendor.id, action))
              )
                throw new ContactError("unavailable");
              const [row] = await call.session
                .select({ id: contacts.id, version: contacts.version })
                .from(links)
                .innerJoin(
                  contacts,
                  and(
                    eq(contacts.weddingId, links.weddingId),
                    eq(contacts.id, links.contactId),
                  ),
                )
                .where(
                  and(
                    eq(links.weddingId, member.weddingId),
                    eq(links.vendorId, vendor.id),
                    eq(links.linked, true),
                    eq(links.isWeddingDay, true),
                    visible(member, action, true),
                  ),
                );
              return row ?? null;
            },
          );
        },
      ),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
