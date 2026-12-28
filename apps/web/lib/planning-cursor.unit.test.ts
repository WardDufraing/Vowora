import { describe, expect, it } from "vitest";

import {
  decodePlanningCursor,
  guestCursors,
  decodeTimelineCursor,
  encodeTimelineCursor,
  encodePlanningCursor,
  PlanningCursorError,
} from "./planning-cursor";

const secret = "a".repeat(32);
const actorId = "actor-1";
const weddingId = "019a1f5e-70a0-7000-8000-000000000002";
const afterId = "019a1f5e-70a0-7000-8000-000000000003";

function expected(
  overrides: Partial<Parameters<typeof decodePlanningCursor>[2]> = {},
) {
  return {
    actorId,
    weddingId,
    permissionScopeVersion: "scope:1",
    kind: "task" as const,
    limit: 50,
    ...overrides,
  };
}

describe("planning cursor", () => {
  it("round-trips a signed versioned cursor bound to the request", () => {
    const cursor = encodePlanningCursor(secret, {
      ...expected(),
      afterId,
    });
    expect(decodePlanningCursor(secret, cursor, expected())).toBe(afterId);
    expect(cursor).not.toContain(afterId);
  });

  it("rejects tampering and cross-scope, wedding, kind and limit reuse", () => {
    const cursor = encodePlanningCursor(secret, {
      ...expected(),
      afterId,
    });
    const [payload, digest] = cursor.split(".");
    for (const candidate of [
      `${payload}x.${digest}`,
      cursor.slice(0, -1) + (cursor.endsWith("a") ? "b" : "a"),
    ])
      expect(() => decodePlanningCursor(secret, candidate, expected())).toThrow(
        PlanningCursorError,
      );
    for (const binding of [
      expected({ actorId: "actor-2" }),
      expected({ weddingId: "019a1f5e-70a0-7000-8000-000000000004" }),
      expected({ permissionScopeVersion: "scope:2" }),
      expected({ kind: "milestone" }),
      expected({ limit: 25 }),
    ])
      expect(() => decodePlanningCursor(secret, cursor, binding)).toThrow(
        PlanningCursorError,
      );
  });
});

it("binds timeline sort position and permission version to the query signature", () => {
  const position = {
    bucket: 1,
    day: "2028-02-28",
    rank: 2147483647,
    stamp: "2028-02-28 11:10:09.123456",
    id: afterId,
  };
  const token = encodeTimelineCursor(
    secret,
    "query-hash",
    "scope:1",
    "2028-02-29",
    position,
  );
  expect(decodeTimelineCursor(secret, "query-hash", token)).toMatchObject({
    position,
    scope: "scope:1",
    today: "2028-02-29",
  });
  expect(() => decodeTimelineCursor(secret, "another-filter", token)).toThrow();
  expect(() =>
    decodeTimelineCursor("other-secret", "query-hash", token),
  ).toThrow();
  expect(() =>
    decodeTimelineCursor(secret, "query-hash", token + ".extra"),
  ).toThrow();
});

it("binds a versioned guest anchor to the actor, wedding and requested page size", () => {
  const page = { id: afterId, version: 3, scope: "planner:1:12:2" };
  const codec = guestCursors(secret, actorId, weddingId, 25);
  const token = codec.encode(page);
  expect(codec.decode(token)).toEqual(page);
  for (const candidate of [
    token + ".extra",
    token.slice(0, -1),
    token + "!",
    token.split(".")[0] + ".",
  ])
    expect(() => codec.decode(candidate)).toThrow(PlanningCursorError);
  for (const other of [
    guestCursors(secret, "other", weddingId, 25),
    guestCursors(secret, actorId, afterId, 25),
    guestCursors(secret, actorId, weddingId, 26),
    guestCursors(secret, actorId, weddingId, 25, {
      labels: ["vegan"],
      search: "",
    }),
    guestCursors(secret, actorId, weddingId, 25, {
      labels: [],
      search: "family",
    }),
    guestCursors(secret, actorId, weddingId, 25, {
      labels: [],
      search: "",
      confirmed: false,
    }),
  ])
    expect(() => other.decode(token)).toThrow(PlanningCursorError);
});
