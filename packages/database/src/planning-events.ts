import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  createAuditEventEnvelope,
  createOutboxEventEnvelope,
} from "@vowora/domain";
import {
  appendAuthorizedAuditEvent,
  appendAuthorizedOutboxEvent,
} from "./audit-outbox.js";
import type { TenantTransaction } from "./tenant.js";
import { createUuidV7 } from "./uuid.js";
import type { WeddingDatabase } from "./weddings.js";

export async function emitPlanningEvent<HKT extends PgQueryResultHKT>(
  call: TenantTransaction<WeddingDatabase<HKT>>,
  eventType: string,
  subjectType: string,
  subjectId: string,
  metadata: Record<string, unknown>,
  now: Date,
) {
  const occurredAt = now.toISOString();
  await appendAuthorizedAuditEvent(
    call.authorization,
    call.session,
    createAuditEventEnvelope(call.authorization, {
      eventId: createUuidV7(),
      eventType,
      schemaVersion: 1,
      occurredAt,
      subjectType,
      subjectId,
      metadata,
    }),
  );
  await appendAuthorizedOutboxEvent(
    call.authorization,
    call.session,
    createOutboxEventEnvelope(call.authorization, {
      eventId: createUuidV7(),
      eventType,
      schemaVersion: 1,
      occurredAt,
      payload: { subjectId, ...metadata },
    }),
  );
}
