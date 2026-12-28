import { createHash } from "node:crypto";
import { z } from "zod";
import {
  guestLabelCommandSchema,
  guestFilterSchema,
  guestExportSchema,
  guestExportPreviewResponseSchema,
  guestLabelResponseSchema,
  createGuestGroupSchema,
  updateGuestGroupSchema,
  guestQuerySchema,
  guestGroupResponseSchema,
  guestCollectionResponseSchema,
} from "@vowora/contracts";
import {
  manageGuestLabels,
  GuestAuthorizationState,
  GuestGroupError,
  createGuestGroup,
  updateGuestGroup,
  readGuestGroup,
  listGuestGroups,
  previewGuestExport,
} from "@vowora/database";
import {
  ServerAuthorizationError,
  authorizeWeddingServerOperation,
} from "@vowora/domain";
import { getRuntimeDatabase } from "./database";
import { getAuth, isSafeStateChangingRequest, csrfFailure } from "./auth";
import { correlationIdFor, jsonResponse, problemResponse } from "./api";
import { readAuthEnvironment } from "./env";
import { guestCursors, PlanningCursorError } from "./planning-cursor";

// A stale browser tab must never retry its draft as a different signed-in user.
// This tag is only a consistency check. Every request authorizes independently.
export function guestSessionTag(sessionId: string, weddingId: string) {
  return createHash("sha256")
    .update(JSON.stringify([sessionId, weddingId]))
    .digest("base64url");
}

export async function guestRequest(
  request: Request,
  params: { weddingId: string; groupId?: string },
  operation:
    | "export-preview"
    | "filter"
    | "labels"
    | "list"
    | "create"
    | "read"
    | "update",
) {
  const correlationId = correlationIdFor(request);
  const meta = { correlationId };
  const problem = (status: number, code: string, detail: string) =>
    problemResponse(
      request,
      { status, code, title: "Wedding guests", detail },
      correlationId,
    );
  const denied = () =>
    problem(403, "ACCESS_DENIED", "The requested guests are unavailable.");
  const invalid = () =>
    problem(
      400,
      "GUEST_INVALID",
      "Check the guest group fields or page and retry.",
    );
  try {
    const env = readAuthEnvironment();
    if (!isSafeStateChangingRequest(request, env.NEXT_PUBLIC_APP_URL))
      return csrfFailure(request);
    const session = await getAuth().api.getSession({
      headers: request.headers,
      query: { disableCookieCache: true, disableRefresh: true },
    });
    if (!session)
      return problem(
        401,
        "AUTHENTICATION_REQUIRED",
        "Sign in to access guests.",
      );
    const actorId = session.user.id;
    const id = z.uuidv7().toLowerCase();
    const weddingId = id.parse(params.weddingId);
    const tag = request.headers.get("x-vowora-guest-session");
    if (tag !== null && tag !== guestSessionTag(session.session.id, weddingId))
      return denied();
    const db = getRuntimeDatabase().database;
    const search = new URL(request.url).searchParams;
    if (operation === "list" || operation === "filter") {
      // Names and dietary selections stay out of URLs and cursor payloads.
      const filters =
        operation === "filter"
          ? guestFilterSchema.parse(await request.json().catch(() => undefined))
          : { labels: [], search: "" };
      if (search.size !== new Set(search.keys()).size) return invalid();
      const query = guestQuerySchema.parse(Object.fromEntries(search));
      const limit = Number(query.limit);
      const cursor = guestCursors(
        env.AUTH_SECRET,
        actorId,
        weddingId,
        limit,
        filters,
      );
      const { next, ...page } = await listGuestGroups(db, {
        actorId,
        weddingId,
        limit,
        ...filters,
        ...(query.cursor ? { page: cursor.decode(query.cursor) } : {}),
      });
      return jsonResponse(
        guestCollectionResponseSchema.parse({
          data: { ...page, nextCursor: next ? cursor.encode(next) : null },
          meta,
        }),
        correlationId,
      );
    }
    if (search.size) return invalid();
    if (operation === "export-preview") {
      const options = guestExportSchema.parse(
        await request.json().catch(() => undefined),
      );
      const data = await previewGuestExport(db, {
        actorId,
        weddingId,
        options,
      });
      return jsonResponse(
        guestExportPreviewResponseSchema.parse({ data, meta }),
        correlationId,
      );
    }
    const groupId =
      operation === "create" || operation === "labels"
        ? undefined
        : id.parse(params.groupId);
    const capability = await authorizeWeddingServerOperation(
      { actorId },
      groupId
        ? {
            weddingId,
            correlationId,
            resource: "existing",
            recordId: groupId,
            action: operation === "read" ? "view" : "edit",
          }
        : {
            weddingId,
            correlationId,
            resource: "new",
            area: "guests",
            action: "edit",
          },
      new GuestAuthorizationState(db, weddingId),
    );
    const body =
      operation === "read"
        ? undefined
        : await request.json().catch(() => undefined);
    if (operation === "labels") {
      const data = await manageGuestLabels(
        db,
        capability,
        guestLabelCommandSchema.parse(body),
      );
      return jsonResponse(
        guestLabelResponseSchema.parse({ data, meta }),
        correlationId,
      );
    }
    const data =
      operation === "create"
        ? await createGuestGroup(
            db,
            capability,
            createGuestGroupSchema.parse(body),
          )
        : operation === "read"
          ? await readGuestGroup(db, capability, groupId!)
          : await updateGuestGroup(
              db,
              capability,
              groupId!,
              updateGuestGroupSchema.parse(body),
            );
    return jsonResponse(
      guestGroupResponseSchema.parse({ data, meta }),
      correlationId,
      operation === "create" ? 201 : 200,
    );
  } catch (error) {
    if (error instanceof GuestGroupError) {
      if (error.reason === "catalog_changed")
        return problem(
          409,
          "GUEST_LABELS_CHANGED",
          "Reload the current labels and assignments.",
        );
      if (error.reason === "assigned")
        return problem(
          409,
          "GUEST_PART_ASSIGNED",
          "Reassign affected groups first.",
        );
      if (error.reason === "invalid_labels")
        return problem(
          400,
          "GUEST_LABELS_INVALID",
          "Check guest labels and quantities.",
        );
    }
    if (error instanceof GuestGroupError && error.reason === "conflict")
      return problem(
        409,
        "GUEST_CONFLICT",
        "Review the latest group before saving.",
      );
    if (
      error instanceof z.ZodError ||
      error instanceof PlanningCursorError ||
      (error instanceof GuestGroupError && error.reason === "invalid_page")
    )
      return invalid();
    if (
      error instanceof GuestGroupError ||
      (error instanceof ServerAuthorizationError &&
        error.failure === "access_denied")
    )
      return denied();
    return problem(
      503,
      "GUEST_UNAVAILABLE",
      "Guests are temporarily unavailable.",
    );
  }
}
