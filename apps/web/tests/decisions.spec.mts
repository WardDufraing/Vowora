import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  parseTestMigrationConfig,
  withIsolatedTestSchema,
} from "@vowora/database/testing";
import { weddingBrowser } from "./support/wedding-browser.mjs";

test("the authenticated decision API rechecks links, cursors, shares and optimistic cancellation", async ({
  browser,
}) => {
  test.skip(
    !process.env.DATABASE_MIGRATION_URL && !process.env.CI,
    "Requires disposable local PostgreSQL",
  );
  test.setTimeout(90_000);
  const config = parseTestMigrationConfig(process.env);
  if (new URL(config.connectionString).hostname !== "127.0.0.1")
    throw new Error("Loopback PostgreSQL required");
  await withIsolatedTestSchema(
    config,
    randomUUID(),
    async ({ client, schemaName }) => {
      const { base, contexts, identities, weddingId, foreignWeddingId, close } =
        await weddingBrowser(
          browser,
          config.connectionString,
          client,
          schemaName,
        );
      try {
        const [owner, partner, helper, , foreign] = contexts.map(
          (c) => c.request,
        );
        const api = "/api/v1/weddings/" + weddingId + "/decisions";
        const headers = { origin: base };
        const data = {
          title: "Private choice",
          requestId: randomUUID(),
          dueDate: "2028-02-29",
        };
        expect((await fetch(base + api)).status).toBe(401);
        expect((await owner.post(api, { data })).status()).toBe(403);
        expect(
          (
            await owner.post(api, {
              headers,
              data: { ...data, actorId: identities[0].id },
            })
          ).status(),
        ).toBe(400);
        const created = await owner.post(api, { headers, data });
        expect(created.status()).toBe(201);
        const { id } = (await created.json()).data;
        const path = api + "/" + id;
        const current = await owner.get(path);
        expect(current.headers()["cache-control"]).toContain("no-store");
        expect((await current.json()).data).toMatchObject({
          title: data.title,
          status: "open",
          version: 1,
        });
        expect(
          (
            await owner.post(api, {
              headers,
              data: { ...data, requestId: randomUUID() },
            })
          ).status(),
        ).toBe(201);
        const page = (await (await owner.get(api + "?limit=1")).json()).data;
        const next = api + "?limit=1&cursor=" + page.nextCursor;
        expect((await owner.get(next)).status()).toBe(200);
        for (const invalid of [
          next + "x",
          next + "&limit=1",
          api + "?search=x",
          path + "/history?limit=1&cursor=" + page.nextCursor,
        ])
          expect((await owner.get(invalid)).status()).toBe(400);
        expect((await partner.get(next)).status()).toBe(400);
        const denied = await foreign.get(
          path.replace(weddingId, foreignWeddingId),
        );
        expect(denied.status()).toBe(403);
        expect(await denied.text()).not.toContain(data.title);
        const catalog = await owner.post(api + "/categories", {
          headers,
          data: {
            expectedVersion: page.catalog.version,
            change: { action: "create", name: "Lighting" },
          },
        });
        expect(catalog.status()).toBe(200);
        const categoryId = (await catalog.json()).data.items.at(-1).id;
        const patch = {
          headers,
          data: {
            expectedVersion: 1,
            status: "deferred",
            dueDate: "2028-03-10",
            categoryId,
          },
        };
        expect((await partner.patch(path, patch)).status()).toBe(200);
        expect((await partner.patch(path, patch)).status()).toBe(409);
        expect((await helper.get(path + "/history")).status()).toBe(403);
        const share = (shared: boolean, expectedVersion: number) =>
          owner.post(path + "/shares", {
            headers,
            data: { actorId: identities[2].id, shared, expectedVersion },
          });
        expect((await share(true, 0)).status()).toBe(200);
        expect((await helper.get(path + "/shares")).status()).toBe(403);
        expect((await owner.get(path + "/shares")).status()).toBe(200);
        expect((await helper.get(path)).status()).toBe(200);
        expect((await helper.patch(path, patch)).status()).toBe(403);
        expect((await owner.delete(path, { headers })).status()).toBe(400);
        expect(
          (
            await owner.delete(path, {
              headers: { ...headers, "if-match": '"1"' },
            })
          ).status(),
        ).toBe(409);
        const cancelled = await owner.delete(path, {
          headers: { ...headers, "if-match": '"2"' },
        });
        expect((await cancelled.json()).data).toMatchObject({
          status: "cancelled",
          version: 3,
        });
        const history = (
          await (await helper.get(path + "/history?limit=1")).json()
        ).data;
        expect(history.items[0]).toMatchObject({
          current: { status: "cancelled" },
          previous: { status: "deferred" },
        });
        const more = path + "/history?limit=1&cursor=" + history.nextCursor;
        expect((await helper.get(more)).status()).toBe(200);
        expect((await share(false, 1)).status()).toBe(200);
        expect((await helper.get(more)).status()).toBe(403);
        expect((await (await helper.get(api)).json()).data.items).toEqual([]);
        // Broader area View must not resurrect a revoked share.
        await client.query(
          `UPDATE wedding_memberships SET permission_scope_version=permission_scope_version+1,permission_overrides='[{"area":"decisions","action":"view","scope":"workspace","effect":"allow"}]' WHERE id=$1`,
          [identities[2].membershipId],
        );
        expect((await helper.get(path)).status()).toBe(403);
        expect((await helper.get(path + "/history")).status()).toBe(403);
        expect((await (await helper.get(api)).json()).data.items).toHaveLength(
          1,
        );
        expect((await share(true, 2)).status()).toBe(200);
        expect((await helper.get(path)).status()).toBe(200);
        expect((await helper.get(more)).status()).toBe(400);
      } finally {
        await close();
      }
    },
  );
});
