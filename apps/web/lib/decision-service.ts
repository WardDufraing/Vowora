import { z } from "zod";
import {
  decisionDetailResponseSchema,
  decisionBoardResponseSchema,
  decisionAttentionResponseSchema,
  decisionShareCommandSchema,
  decisionSharesResponseSchema,
  decisionCreatedResponseSchema,
  createDecisionSchema,
  updateDecisionSchema,
  decisionCategoryCommandSchema,
  decisionQuerySchema,
  decisionResponseSchema,
  decisionHistoryResponseSchema,
  decisionPageResponseSchema,
  decisionCatalogResponseSchema,
} from "@vowora/contracts";
import {
  decisionAttention,
  decisionShares,
  DecisionAuthorizationState,
  DecisionError,
  createDecision,
  updateDecision,
  readDecision,
  readDecisionHistory,
  manageDecisionCategories,
  listDecisions,
} from "@vowora/database";
import {
  ServerAuthorizationError,
  authorizeWeddingServerOperation,
} from "@vowora/domain";
import { weddingSessionTag } from "./wedding-session-tag";
import { getRuntimeDatabase } from "./database";
import { getAuth, isSafeStateChangingRequest, csrfFailure } from "./auth";
import { correlationIdFor, jsonResponse, problemResponse } from "./api";
import { readAuthEnvironment } from "./env";
import { decisionCursors, PlanningCursorError } from "./planning-cursor";

export async function decisionRequest(
  request: Request,
  params: { weddingId: string; decisionId?: string },
  operation:
    | "list"
    | "board"
    | "attention"
    | "detail"
    | "create"
    | "update"
    | "cancel"
    | "read"
    | "history"
    | "categories"
    | "shares"
    | "share",
) {
  const correlationId = correlationIdFor(request);
  const meta = { correlationId };
  const problem = (status: number, code: string, detail: string) =>
    problemResponse(
      request,
      { status, code, title: "Wedding decisions", detail },
      correlationId,
    );
  const invalid = () =>
    problem(400, "DECISION_INVALID", "Check the decision fields or cursor.");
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
        "Sign in to access decisions.",
      );
    const actorId = session.user.id;
    const id = z.uuidv7().toLowerCase();
    const weddingId = id.parse(params.weddingId);
    const tag = request.headers.get("x-vowora-decision-session");
    if (
      tag !== null &&
      tag !== weddingSessionTag(session.session.id, weddingId)
    )
      return problem(
        403,
        "ACCESS_DENIED",
        "The requested decisions are unavailable.",
      );
    const db = getRuntimeDatabase().database;
    const search = new URL(request.url).searchParams;
    if (
      search.size !== new Set(search.keys()).size ||
      (search.size &&
        operation !== "list" &&
        operation !== "board" &&
        operation !== "history" &&
        operation !== "detail")
    )
      return invalid();
    const page = (historyId?: string) => {
      const query = decisionQuerySchema.parse(Object.fromEntries(search));
      const limit = Number(query.limit);
      const cursor = decisionCursors(
        env.AUTH_SECRET,
        actorId,
        weddingId,
        limit,
        historyId,
      );
      return {
        cursor,
        input: {
          limit,
          ...(query.cursor ? { page: cursor.decode(query.cursor) } : {}),
        },
      };
    };
    if (operation === "attention") {
      const data = await decisionAttention(db, { actorId, weddingId });
      return jsonResponse(
        decisionAttentionResponseSchema.parse({ data, meta }),
        correlationId,
      );
    }
    if (operation === "list" || operation === "board") {
      const { cursor, input } = page();
      const { next, canLinkGuests, ...result } = await listDecisions(db, {
        actorId,
        weddingId,
        ...input,
      });
      const data = { ...result, nextCursor: next ? cursor.encode(next) : null };
      return jsonResponse(
        operation === "board"
          ? decisionBoardResponseSchema.parse({
              data: { ...data, canLinkGuests },
              meta,
            })
          : decisionPageResponseSchema.parse({ data, meta }),
        correlationId,
      );
    }
    const decisionId =
      operation === "create" || operation === "categories"
        ? undefined
        : id.parse(params.decisionId);
    const capability = await authorizeWeddingServerOperation(
      { actorId },
      decisionId
        ? {
            resource: "existing",
            recordId: decisionId,
            action:
              operation === "read" ||
              operation === "detail" ||
              operation === "shares" ||
              operation === "history"
                ? "view"
                : "edit",
            weddingId,
            correlationId,
          }
        : {
            resource: "new",
            area: "decisions",
            action: "edit",
            weddingId,
            correlationId,
          },
      new DecisionAuthorizationState(db, weddingId),
    );
    if (operation === "history" || operation === "detail") {
      const { cursor, input } = page(decisionId);
      const { next, detail, ...result } = await readDecisionHistory(
        db,
        capability,
        decisionId!,
        { ...input, includeDetail: operation === "detail" },
      );
      const history = {
        ...result,
        nextCursor: next ? cursor.encode(next) : null,
      };
      if (operation === "detail") {
        return jsonResponse(
          decisionDetailResponseSchema.parse({
            data: { ...detail, history },
            meta,
          }),
          correlationId,
        );
      }
      return jsonResponse(
        decisionHistoryResponseSchema.parse({
          data: history,
          meta,
        }),
        correlationId,
      );
    }
    const body = () => request.json().catch(() => undefined);
    if (operation === "shares" || operation === "share") {
      const { members } = await decisionShares(
        db,
        capability,
        decisionId!,
        operation === "share"
          ? decisionShareCommandSchema.parse(await body())
          : undefined,
      );
      return jsonResponse(
        decisionSharesResponseSchema.parse({
          data: {
            // Only /detail includes the prospective access used for confirmation.
            members: members.map(
              ({ actorId, name, version, shared, access }) => ({
                actorId,
                name,
                version,
                shared,
                access,
              }),
            ),
          },
          meta,
        }),
        correlationId,
      );
    }
    if (operation === "categories") {
      const data = await manageDecisionCategories(
        db,
        capability,
        decisionCategoryCommandSchema.parse(await body()),
      );
      return jsonResponse(
        decisionCatalogResponseSchema.parse({ data, meta }),
        correlationId,
      );
    }
    const data =
      operation === "create"
        ? await createDecision(
            db,
            capability,
            createDecisionSchema.parse(await body()),
          )
        : operation === "read"
          ? await readDecision(db, capability, decisionId!)
          : await updateDecision(
              db,
              capability,
              decisionId!,
              updateDecisionSchema.parse(
                operation === "cancel"
                  ? {
                      expectedVersion: Number(
                        z
                          .string()
                          .regex(/^"[1-9]\d*"$/)
                          .parse(request.headers.get("if-match"))
                          .slice(1, -1),
                      ),
                      status: "cancelled",
                    }
                  : await body(),
              ),
            );
    return jsonResponse(
      (operation === "create"
        ? decisionCreatedResponseSchema
        : decisionResponseSchema
      ).parse({ data, meta }),
      correlationId,
      operation === "create" ? 201 : 200,
    );
  } catch (error) {
    if (error instanceof DecisionError && error.reason === "conflict")
      return problem(
        409,
        "DECISION_CONFLICT",
        "Review the latest decision or categories and try again.",
      );
    if (
      error instanceof z.ZodError ||
      error instanceof PlanningCursorError ||
      (error instanceof DecisionError && error.reason === "invalid")
    )
      return invalid();
    if (
      error instanceof DecisionError ||
      (error instanceof ServerAuthorizationError &&
        error.failure === "access_denied")
    )
      return problem(
        403,
        "ACCESS_DENIED",
        "The requested decisions are unavailable.",
      );
    return problem(
      503,
      "DECISION_UNAVAILABLE",
      "Decisions are temporarily unavailable.",
    );
  }
}
