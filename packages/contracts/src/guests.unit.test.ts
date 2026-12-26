import { describe, it, expect } from "vitest";
import {
  createGuestGroupSchema,
  updateGuestGroupSchema,
  guestQuerySchema,
  openApiDocument,
} from "./index.js";

const fields = { name: "  Family  ", adults: 2, children: 0, confirmed: false };
const create = { ...fields, requestId: "622ff287-6ecc-4835-882b-333a1168a85e" };
describe("guest group contracts", () => {
  it("accepts independent quantities, including zero, and one explicit group confirmation", () => {
    expect(createGuestGroupSchema.parse(create)).toEqual({
      ...create,
      name: "Family",
    });
    expect(
      updateGuestGroupSchema.parse({
        ...fields,
        adults: 0,
        children: 1,
        confirmed: true,
        expectedVersion: 2,
      }),
    ).toMatchObject({ adults: 0, children: 1, confirmed: true });
    expect(updateGuestGroupSchema.safeParse(fields).success).toBe(false);
  });
  it.each([
    { adults: -1 },
    { children: 0.1 },
    { adults: 2147483648 },
    { children: "0" },
    { confirmed: "false" },
    { name: " \t" },
    { name: "A\0B" },
    { name: "a".repeat(201) },
    { plannedAdults: 1 },
    { weddingId: create.requestId },
    { confirmedChildren: 1 },
  ])("rejects invalid values and unapproved fields %j", (patch) => {
    expect(
      createGuestGroupSchema.safeParse({ ...create, ...patch }).success,
    ).toBe(false);
  });
  it("limits the query and publishes both write operations", () => {
    for (const limit of ["0", "101", "2.1", " 2"])
      expect(guestQuerySchema.safeParse({ limit }).success).toBe(false);
    expect(
      openApiDocument.paths["/api/v1/weddings/{weddingId}/guests"].post
        .operationId,
    ).toBe("createGuestGroup");
    expect(
      openApiDocument.paths["/api/v1/weddings/{weddingId}/guests/{groupId}"]
        .patch.operationId,
    ).toBe("updateGuestGroup");
  });
});
