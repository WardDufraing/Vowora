import { describe, it, expect } from "vitest";
import {
  createDecisionSchema,
  updateDecisionSchema,
  decisionCategoryCommandSchema,
  decisionShareCommandSchema,
  decisionQuerySchema,
} from "./decisions.js";

const input = { requestId: crypto.randomUUID(), title: " Music " };
const selected = { kind: "option", value: "Band" };
describe("Decision contract", () => {
  it("supports an open-ended decision and validates options, rationale and wedding-local dates", () => {
    expect(createDecisionSchema.parse(input)).toMatchObject({
      title: "Music",
      options: [],
      status: "open",
      dueDate: null,
      reminderDate: null,
      outcome: null,
      categoryId: null,
    });
    expect(
      createDecisionSchema.safeParse({
        ...input,
        dueDate: "2028-02-29",
        status: "decided",
        options: ["Band"],
        outcome: selected,
      }).success,
    ).toBe(true);
    for (const patch of [
      { title: " " },
      { title: "a\0b" },
      { status: "draft" },
      { dueDate: "2027-02-29" },
      { dueDate: "0000-01-01" },
      { dueDate: "2026-02-10T01:00Z" },
      { outcome: selected },
      { status: "decided" },
      { status: "decided", outcome: selected },
      { options: ["One", " One "] },
      { options: [""] },
      { status: "cancelled", reminderDate: "2027-03-03" },
      { categoryId: ["venue", "budget"] },
      { ownerId: crypto.randomUUID() },
      { weddingId: crypto.randomUUID() },
      { visibility: "private" },
      { actorId: crypto.randomUUID() },
      { shared: true },
    ])
      expect(
        createDecisionSchema.safeParse({ ...input, ...patch }).success,
      ).toBe(false);
  });
  it("accepts v1 shares and requires both access levels for confirmations", () => {
    const change = {
      actorId: "019a2f36-0eb9-7000-8000-000000000001",
      expectedVersion: 0,
      shared: true,
    };
    expect(decisionShareCommandSchema.safeParse(change).success).toBe(true);
    expect(
      decisionShareCommandSchema.safeParse({
        ...change,
        expectedResult: "view",
      }).success,
    ).toBe(false);
    expect(
      decisionShareCommandSchema.safeParse({
        ...change,
        expectedAccess: "none",
      }).success,
    ).toBe(false);
    expect(
      decisionShareCommandSchema.safeParse({
        ...change,
        expectedAccess: "none",
        expectedResult: "view",
      }).success,
    ).toBe(true);
  });
  it("requires versions, exact commands and unfiltered list queries", () => {
    for (const patch of [
      { expectedVersion: 0, title: "ok" },
      { expectedVersion: 1 },
      { expectedVersion: 1, ownerActorId: crypto.randomUUID() },
      { title: "x" },
    ])
      expect(updateDecisionSchema.safeParse(patch).success).toBe(false);
    for (const change of [
      { action: "trash", id: "venue" },
      { action: "order", ids: ["venue", "budget", "venue"] },
      { action: "delete", id: "019a2f36-0eb9-7000-8000-000000000001" },
      { action: "create", name: " " },
    ])
      expect(
        decisionCategoryCommandSchema.safeParse({
          change,
          expectedVersion: "a".repeat(64),
        }).success,
      ).toBe(false);
    expect(
      decisionShareCommandSchema.safeParse({
        actorId: "019a2f36-0eb9-7000-8000-000000000001",
        expectedVersion: 0,
        shared: true,
        role: "partner",
        expectedAccess: "none",
        expectedResult: "edit",
      }).success,
    ).toBe(false);
    for (const query of [
      { limit: "101" },
      { limit: "0" },
      { status: "open" },
      { search: "music" },
    ])
      expect(decisionQuerySchema.safeParse(query).success).toBe(false);
  });
});
