import { describe, it, expect } from "vitest";
import {
  createGuestGroupSchema,
  defaultGuestLabels,
  emptyGuestDetails,
  guestGroupResponseSchema,
  updateGuestGroupSchema,
  guestQuerySchema,
  guestFilterSchema,
  guestExportSchema,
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

it("requires a catalog version for every details write including explicit clears", () => {
  const details = emptyGuestDetails();
  const patch = { ...fields, expectedVersion: 2 };
  for (const catalogVersion of [undefined, -1, 0.5, "0"]) {
    expect(
      createGuestGroupSchema.safeParse({ ...create, details, catalogVersion })
        .success,
    ).toBe(false);
    expect(
      updateGuestGroupSchema.safeParse({ ...patch, details, catalogVersion })
        .success,
    ).toBe(false);
  }
  expect(
    createGuestGroupSchema.safeParse({ ...create, details, catalogVersion: 0 })
      .success,
  ).toBe(true);
  expect(
    updateGuestGroupSchema.safeParse({ ...patch, details, catalogVersion: 1 })
      .success,
  ).toBe(true);
  for (const schema of ["CreateGuestGroup", "UpdateGuestGroup"] as const) {
    expect(
      openApiDocument.components.schemas[schema].dependentRequired,
    ).toEqual({ details: ["catalogVersion"] });
  }
});

it("limits the authorized record snapshot to the label list and version", () => {
  const catalog = { labels: defaultGuestLabels(), version: 1 };
  const record = {
    ...fields,
    id: "019a1f5e-70a0-7000-8000-000000000003",
    version: 2,
  };
  const response = {
    data: { ...record, catalog },
    meta: { correlationId: record.id },
  };
  expect(guestGroupResponseSchema.parse(response).data.catalog).toEqual(
    catalog,
  );
  expect(
    guestGroupResponseSchema.safeParse({
      ...response,
      data: { ...record, catalog: { ...catalog, assigned: ["vegan"] } },
    }).success,
  ).toBe(false);
});

it("keeps all private filters in strict POST bodies and limits export options", () => {
  const filters = { labels: ["vegan"], search: " Group ", confirmed: false };
  expect(guestFilterSchema.parse(filters)).toEqual({
    ...filters,
    search: "Group",
  });
  expect(guestFilterSchema.parse({ labels: [] })).toEqual({
    labels: [],
    search: "",
  });
  for (const patch of [
    { search: "a".repeat(201) },
    { search: "a\0" },
    { confirmed: "false" },
    { labels: ["vegan", "vegan"] },
    { weddingId: create.requestId },
  ]) {
    expect(guestFilterSchema.safeParse({ ...filters, ...patch }).success).toBe(
      false,
    );
  }
  for (const key of Object.keys(filters))
    expect(guestQuerySchema.safeParse({ [key]: "private" }).success).toBe(
      false,
    );
  const preview = {
    filters,
    format: "xlsx",
    includeCapacity: true,
    catalogVersion: 1,
  };
  expect(guestExportSchema.parse(preview).filters.search).toBe("Group");
  for (const patch of [
    { format: "csv" },
    { includeCapacity: 1 },
    { catalogVersion: -1 },
    { preset: true },
    { cursor: "page" },
    { send: true },
  ]) {
    expect(guestExportSchema.safeParse({ ...preview, ...patch }).success).toBe(
      false,
    );
  }
});
