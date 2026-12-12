import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getVendor } from "../vendors/[vendorId]/contacts/route";
import { PATCH as patchVendor } from "../vendors/[vendorId]/contacts/[contactId]/route";
import { GET, POST } from "./route";
import { POST as search } from "./search/route";
import { DELETE, GET as read, PUT } from "./[contactId]/route";
import { getAuth } from "../../../../../../lib/auth";
const {
  session,
  list,
  membership,
  safe,
  readOne,
  change,
  record,
  vendorRead,
  vendorChange,
} = vi.hoisted(() => ({
  session: vi.fn(),
  list: vi.fn(),
  membership: vi.fn(),
  safe: vi.fn(),
  readOne: vi.fn(),
  change: vi.fn(),
  record: vi.fn(),
  vendorRead: vi.fn(),
  vendorChange: vi.fn(),
}));
vi.mock("../../../../../../lib/auth", () => ({
  getAuth: () => ({ api: { getSession: session } }),
  isSafeStateChangingRequest: safe,
}));
vi.mock("../../../../../../lib/env", () => ({
  readAuthEnvironment: () => ({
    NEXT_PUBLIC_APP_URL: "https://app.example.test",
    AUTH_SECRET: "synthetic-contact-test",
  }),
}));
vi.mock("../../../../../../lib/database", () => ({
  getRuntimeDatabase: () => ({ database: {} }),
}));
vi.mock("@vowora/database", async (load) => ({
  ...(await load<typeof import("@vowora/database")>()),
  ContactAuthorizationState: class {
    loadWeddingMembership = membership;
    loadWeddingRecord = record;
  },
  VendorContactAuthorizationState: class {
    loadWeddingMembership = membership;
    loadWeddingRecord = record;
  },
  readVendorContacts: vendorRead,
  changeVendorContact: vendorChange,
  listContacts: list,
  readContact: readOne,
  changeContact: change,
}));
const weddingId = "019a1f5e-70a0-7000-8000-000000000002",
  contactId = "019a1f5e-70a0-7000-8000-000000000003";
const context = { params: Promise.resolve({ weddingId, contactId }) };
function request(method: string, body?: unknown) {
  return new Request(
    "https://app.example.test/api/v1/weddings/" + weddingId + "/contacts",
    { method, body: body === undefined ? undefined : JSON.stringify(body) },
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  safe.mockReturnValue(true);
  session.mockResolvedValue({ user: { id: contactId } });
  membership.mockResolvedValue({ permissionScopeVersion: "1" });
  list.mockResolvedValue({ items: [], next: null, scope: "1" });
});
describe("contact routes", () => {
  it("requires a fresh session and origin for writes", async () => {
    session.mockResolvedValue(null);
    expect((await GET(request("GET"), context)).status).toBe(401);
    expect(getAuth().api.getSession).toHaveBeenCalledWith(
      expect.objectContaining({
        query: { disableCookieCache: true, disableRefresh: true },
      }),
    );
    safe.mockReturnValue(false);
    for (const [method, route] of [
      ["POST", POST],
      ["PUT", PUT],
      ["DELETE", DELETE],
    ] as const)
      expect((await route(request(method, {}), context)).status).toBe(403);
    expect(readOne).not.toHaveBeenCalled();
  });
  it("authorizes uppercase wedding and contact path UUIDs against canonical stored identifiers", async () => {
    membership.mockResolvedValue({
      membership: {
        actorId: contactId,
        weddingId,
        role: "partner",
        status: "active",
        accessExpiresAt: null,
        permissionOverrides: [],
      },
      permissionScopeVersion: "1",
    });
    record.mockResolvedValue({
      area: "contacts",
      relationship: "workspace",
      visibility: "wedding_shared",
      weddingId,
    });
    change.mockResolvedValue({ id: contactId, archived: true });
    const response = await DELETE(request("DELETE", { expectedVersion: 1 }), {
      params: Promise.resolve({
        weddingId: weddingId.toUpperCase(),
        contactId: contactId.toUpperCase(),
      }),
    });
    expect(response.status).toBe(200);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ recordId: contactId }),
    );
    expect(change).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ resourceId: contactId }),
      contactId,
      { kind: "archive", input: { expectedVersion: 1 } },
    );
  });
  it("uses the vendor capability and validates relationship-only requests", async () => {
    const vendorId = "019a1f5e-70a0-7000-8000-00000000000a";
    const ctx = {
      params: Promise.resolve({
        weddingId,
        vendorId: vendorId.toUpperCase(),
        contactId,
      }),
    };
    membership.mockResolvedValue({
      membership: {
        actorId: contactId,
        weddingId,
        role: "partner",
        status: "active",
        accessExpiresAt: null,
        permissionOverrides: [],
      },
      permissionScopeVersion: "1",
    });
    record.mockResolvedValue({
      area: "vendors",
      relationship: "workspace",
      visibility: "wedding_shared",
      weddingId,
    });
    vendorRead.mockResolvedValue({ contacts: [] });
    expect((await getVendor(request("GET"), ctx)).status).toBe(200);
    expect(vendorRead).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ resourceId: vendorId, action: "view" }),
      vendorId,
    );
    const change = { kind: "link", role: "Office", expectedVersion: 1 };
    vendorChange.mockResolvedValue({ version: 2 });
    expect((await patchVendor(request("PATCH", change), ctx)).status).toBe(200);
    expect(vendorChange).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ resourceId: vendorId, action: "edit" }),
      vendorId,
      contactId,
      change,
    );
    expect(
      (
        await patchVendor(
          request("PATCH", { ...change, visibility: "shared" }),
          ctx,
        )
      ).status,
    ).toBe(400);
    safe.mockReturnValue(false);
    expect((await patchVendor(request("PATCH", change), ctx)).status).toBe(403);
  });
  it("requests bounded appointment options only in editor mode", async () => {
    for (const [query, expected] of [
      ["?offset=25", undefined],
      ["?editing=true", 0],
      ["?editing=true&offset=25", 25],
    ] as const) {
      expect(
        (
          await read(
            new Request("https://app.example.test/contacts" + query),
            context,
          )
        ).status,
      ).toBe(200);
      expect(readOne).toHaveBeenLastCalledWith(
        {},
        contactId,
        weddingId,
        contactId,
        expected,
      );
    }
    const calls = readOne.mock.calls.length;
    expect(
      (
        await read(
          new Request(
            "https://app.example.test/contacts?editing=true&offset=-1",
          ),
          context,
        )
      ).status,
    ).toBe(400);
    expect(readOne).toHaveBeenCalledTimes(calls);
  });
  it("passes the verified actor and exact wedding to detail and handles search in the POST body", async () => {
    readOne.mockResolvedValue({ id: contactId });
    expect(
      (await read(request("GET"), context)).headers.get("cache-control"),
    ).toBe("no-store");
    expect(readOne).toHaveBeenCalledWith(
      {},
      contactId,
      weddingId,
      contactId,
      undefined,
    );
    const term = "synthetic@example.test";
    list.mockResolvedValue({ items: [], next: contactId, scope: "1" });
    const response = await search(
      request("POST", { search: term, limit: 10 }),
      context,
    );
    const { data } = await response.json();
    expect(list).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        actorId: contactId,
        weddingId,
        query: { search: term, limit: 10 },
      }),
    );
    expect(
      Buffer.from(data.nextCursor.split(".")[0], "base64url").toString(),
    ).not.toContain(term);
    expect(
      (
        await search(
          request("POST", { search: term, cursor: data.nextCursor, limit: 10 }),
          context,
        )
      ).status,
    ).toBe(200);
    for (const patch of [{ search: "other" }, { limit: 11 }])
      expect(
        (
          await search(
            request("POST", {
              search: term,
              cursor: data.nextCursor,
              limit: 10,
              ...patch,
            }),
            context,
          )
        ).status,
      ).toBe(400);
  });
});
