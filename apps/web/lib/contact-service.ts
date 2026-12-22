import { createHmac } from "node:crypto";
import { z } from "zod";
import {
  createContactSchema,
  updateContactSchema,
  archiveContactSchema,
  contactQuerySchema,
  vendorContactChangeSchema,
} from "@vowora/contracts";
import {
  ContactAuthorizationState,
  VendorContactAuthorizationState,
  readVendorContacts,
  changeVendorContact,
  ContactError,
  createContact,
  changeContact,
  listContacts,
  readContact,
} from "@vowora/database";
import {
  ServerAuthorizationError,
  authorizeWeddingServerOperation,
} from "@vowora/domain";
import { getRuntimeDatabase } from "./database";
import { getAuth, isSafeStateChangingRequest } from "./auth";
import { jsonResponse, correlationIdFor, problemResponse } from "./api";
import { readAuthEnvironment } from "./env";
import {
  decodePlanningCursor,
  encodePlanningCursor,
  PlanningCursorError,
} from "./planning-cursor";

type Operation =
  | "list"
  | "search"
  | "read"
  | "create"
  | "update"
  | "archive"
  | "vendorRead"
  | "vendorChange";
export async function contactRequest(
  request: Request,
  params: { weddingId: string; contactId?: string; vendorId?: string },
  operation: Operation,
) {
  const correlationId = correlationIdFor(request);
  function problem(status: number, code: string, detail: string) {
    return problemResponse(
      request,
      { status, code, title: "Wedding contacts", detail },
      correlationId,
    );
  }
  try {
    if (
      request.method !== "GET" &&
      !isSafeStateChangingRequest(
        request,
        readAuthEnvironment().NEXT_PUBLIC_APP_URL,
      )
    )
      return problem(
        403,
        "CSRF_VALIDATION_FAILED",
        "The request origin could not be verified.",
      );
    const session = await getAuth().api.getSession({
      headers: request.headers,
      query: { disableCookieCache: true, disableRefresh: true },
    });
    if (!session)
      return problem(
        401,
        "AUTHENTICATION_REQUIRED",
        "Sign in to access contacts.",
      );
    const actorId = session.user.id;
    const pathId = z.uuidv7().toLowerCase();
    const weddingId = pathId.parse(params.weddingId);
    const contactId = pathId.optional().parse(params.contactId);
    const db = getRuntimeDatabase().database;
    const state = new ContactAuthorizationState(db, weddingId);
    const respond = (data: unknown, status = 200) =>
      jsonResponse({ data, meta: { correlationId } }, correlationId, status);
    const body =
      request.method === "GET"
        ? undefined
        : await request.json().catch(() => undefined);
    if (operation === "vendorRead" || operation === "vendorChange") {
      const vendorId = pathId.parse(params.vendorId);
      const action = operation === "vendorRead" ? "view" : "edit";
      const cap = await authorizeWeddingServerOperation(
        { actorId },
        {
          resource: "existing",
          weddingId,
          recordId: vendorId,
          action,
          correlationId,
        },
        new VendorContactAuthorizationState(db, weddingId, action),
      );
      return respond(
        operation === "vendorRead"
          ? await readVendorContacts(db, cap, vendorId)
          : await changeVendorContact(
              db,
              cap,
              vendorId,
              contactId!,
              vendorContactChangeSchema.parse(body),
            ),
      );
    }
    if (operation === "read")
      return respond(
        await readContact(
          db,
          actorId,
          weddingId,
          contactId!,
          new URL(request.url).searchParams.get("editing") === "true"
            ? z.coerce
                .number()
                .int()
                .min(0)
                .max(2147483647)
                .parse(new URL(request.url).searchParams.get("offset") ?? 0)
            : undefined,
        ),
      );
    if (operation === "list" || operation === "search") {
      const query = contactQuerySchema.parse(
        operation === "search" ? body : {},
      );
      const { cursor, ...filters } = query;
      const loaded = await state.loadWeddingMembership({ actorId, weddingId });
      if (!loaded) throw new ContactError("unavailable");
      const scope = loaded.permissionScopeVersion;
      const secret = readAuthEnvironment().AUTH_SECRET;
      const binding = {
        kind: "contact" as const,
        actorId,
        weddingId,
        permissionScopeVersion: scope,
        limit: filters.limit,
        queryHash: createHmac("sha256", secret)
          .update("vowora:contact-filters:v1\0")
          .update(JSON.stringify(filters))
          .digest("hex"),
      };
      const result = await listContacts(db, {
        actorId,
        weddingId,
        query: filters,
        ...(cursor
          ? {
              page: {
                scope,
                afterId: decodePlanningCursor(secret, cursor, binding),
              },
            }
          : {}),
      });
      return respond({
        items: result.items,
        nextCursor: result.next
          ? encodePlanningCursor(secret, {
              ...binding,
              permissionScopeVersion: result.scope,
              afterId: result.next,
            })
          : null,
      });
    }
    const capability = await authorizeWeddingServerOperation(
      { actorId },
      operation === "create"
        ? {
            weddingId,
            correlationId,
            area: "contacts",
            resource: "new",
            action: "edit",
          }
        : {
            weddingId,
            correlationId,
            recordId: contactId!,
            resource: "existing",
            action: "edit",
          },
      state,
    );
    if (operation === "create")
      return respond(
        await createContact(db, capability, createContactSchema.parse(body)),
        201,
      );
    return respond(
      await changeContact(
        db,
        capability,
        contactId!,
        operation === "archive"
          ? { kind: "archive", input: archiveContactSchema.parse(body) }
          : { kind: "update", input: updateContactSchema.parse(body) },
      ),
    );
  } catch (error) {
    if (error instanceof ContactError && error.reason === "invalid_type")
      return problem(
        400,
        "CONTACT_TYPE_INVALID",
        "A selected contact type cannot be used. Review your selection.",
      );
    if (error instanceof ContactError && error.reason === "invalid_appointment")
      return problem(
        400,
        "CONTACT_APPOINTMENT_INVALID",
        "A selected person cannot be appointed. Review the selection and try again.",
      );
    if (
      error instanceof z.ZodError ||
      error instanceof PlanningCursorError ||
      (error instanceof ContactError && error.reason === "invalid")
    )
      return problem(
        400,
        "CONTACT_INVALID",
        "Check the contact fields and try again.",
      );
    if (error instanceof ContactError && error.reason === "conflict")
      return problem(
        409,
        "CONTACT_CONFLICT",
        "The contact changed. Reload it before trying again.",
      );
    if (
      error instanceof ContactError ||
      (error instanceof ServerAuthorizationError &&
        error.failure === "access_denied")
    )
      return problem(
        403,
        "ACCESS_DENIED",
        "The requested contacts are unavailable.",
      );
    return problem(
      503,
      "CONTACT_UNAVAILABLE",
      "Contacts are temporarily unavailable.",
    );
  }
}
