import type { GuestFilter } from "@vowora/contracts";
import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

const cursorPayloadSchema = z.strictObject({
  v: z.literal(1),
  actorId: z.string().min(1).max(128),
  weddingId: z.uuidv7(),
  permissionScopeVersion: z.string().min(1).max(256),
  kind: z.enum(["task", "milestone", "contact"]),
  queryHash: z.string().length(64).optional(),
  sort: z.literal("id_asc"),
  limit: z.number().int().min(1).max(100),
  afterId: z.uuidv7(),
});

type PlanningCursorPayload = z.infer<typeof cursorPayloadSchema>;

export class PlanningCursorError extends Error {
  constructor() {
    super("The planning cursor is invalid");
    this.name = "PlanningCursorError";
  }
}

function signature(secret: string, payload: string) {
  return createHmac("sha256", secret)
    .update("vowora:planning-cursor:v1\0")
    .update(payload)
    .digest();
}

export function encodePlanningCursor(
  secret: string,
  input: Omit<PlanningCursorPayload, "v" | "sort">,
) {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, sort: "id_asc", ...input }),
    "utf8",
  ).toString("base64url");
  return `${payload}.${signature(secret, payload).toString("base64url")}`;
}

export function decodePlanningCursor(
  secret: string,
  cursor: string,
  expected: Omit<PlanningCursorPayload, "v" | "sort" | "afterId">,
) {
  const [payload, supplied, extra] = cursor.split(".");
  if (!payload || !supplied || extra !== undefined)
    throw new PlanningCursorError();
  let suppliedSignature: Buffer;
  try {
    suppliedSignature = Buffer.from(supplied, "base64url");
  } catch {
    throw new PlanningCursorError();
  }
  const expectedSignature = signature(secret, payload);
  if (
    suppliedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(suppliedSignature, expectedSignature)
  )
    throw new PlanningCursorError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw new PlanningCursorError();
  }
  const result = cursorPayloadSchema.safeParse(parsed);
  if (!result.success) throw new PlanningCursorError();
  const value = result.data;
  if (
    value.actorId !== expected.actorId ||
    value.weddingId !== expected.weddingId ||
    value.permissionScopeVersion !== expected.permissionScopeVersion ||
    value.kind !== expected.kind ||
    value.queryHash !== expected.queryHash ||
    value.limit !== expected.limit
  )
    throw new PlanningCursorError();
  return value.afterId;
}

const timelinePosition = z.strictObject({
  id: z.uuidv7(),
  bucket: z.number().int().min(0).max(3),
  rank: z.number().int().nonnegative(),
  day: z.union([z.iso.date(), z.literal("")]),
  stamp: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/),
});
const timelinePayload = z.strictObject({
  version: z.literal(1),
  query: z.string(),
  scope: z.string(),
  today: z.iso.date(),
  position: timelinePosition,
});

export function encodeTimelineCursor(
  secret: string,
  query: string,
  scope: string,
  today: string,
  position: z.infer<typeof timelinePosition>,
) {
  const payload = Buffer.from(
    JSON.stringify({ version: 1, query, scope, today, position }),
  ).toString("base64url");
  return (
    payload +
    "." +
    signature(secret, "timeline:" + payload).toString("base64url")
  );
}
export function decodeTimelineCursor(
  secret: string,
  query: string,
  token: string,
) {
  if (token.length > 2048) throw new PlanningCursorError();
  const [payload, mac, ...rest] = token.split(".");
  if (!payload || !mac || rest.length) throw new PlanningCursorError();
  const actual = Buffer.from(mac, "base64url"),
    expected = signature(secret, "timeline:" + payload);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new PlanningCursorError();
  const value = timelinePayload.parse(
    JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
  );
  if (value.query !== query) throw new PlanningCursorError();
  return value;
}

// Alphabetical guest pagination uses a server-resolved, versioned anchor.
// Bind the actor, wedding and limit into the signature instead of the URL.
const anchorPage = z.strictObject({
  scope: z.string().min(1).max(256),
  id: z.uuidv7(),
  version: z.int32().positive(),
});
export function guestCursors(
  secret: string,
  actorId: string,
  weddingId: string,
  limit: number,
  filters: GuestFilter = { labels: [], search: "" },
) {
  const sign = (payload: string) =>
    signature(
      secret,
      JSON.stringify([
        "guests:name,id:v3",
        actorId,
        weddingId,
        limit,
        filters.labels,
        filters.search,
        filters.confirmed,
        payload,
      ]),
    );
  return signedAnchor(sign);
}

export function decisionCursors(
  secret: string,
  actorId: string,
  weddingId: string,
  limit: number,
  historyId?: string,
) {
  return signedAnchor((payload) =>
    signature(
      secret,
      JSON.stringify([
        "decisions:status,day,id:v1",
        actorId,
        weddingId,
        limit,
        historyId,
        payload,
      ]),
    ),
  );
}

function signedAnchor(sign: (payload: string) => Buffer) {
  return {
    encode(page: z.infer<typeof anchorPage>) {
      const payload = Buffer.from(JSON.stringify(page)).toString("base64url");
      return payload + "." + sign(payload).toString("base64url");
    },
    decode(token: string) {
      const [payload, mac, ...rest] = token.split(".");
      if (!payload || !mac || rest.length) throw new PlanningCursorError();
      const actual = Buffer.from(mac);
      const expected = Buffer.from(sign(payload).toString("base64url"));
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        throw new PlanningCursorError();
      return anchorPage.parse(
        JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
      );
    },
  };
}
