import AxeBuilder from "@axe-core/playwright";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { z } from "zod";
import {
  decisionCatalogSchema,
  decisionSchema,
  responseMetadataSchema,
} from "@vowora/contracts";
import {
  parseTestMigrationConfig,
  withIsolatedTestSchema,
} from "@vowora/database/testing";
import { weddingBrowser } from "./support/wedding-browser.mjs";

// Pin the strict 11-a client shapes independently of the server's board DTOs.
const legacyPage = z.strictObject({
  meta: responseMetadataSchema,
  data: z.strictObject({
    editable: z.boolean(),
    creatable: z.boolean(),
    catalog: decisionCatalogSchema,
    items: z
      .array(decisionSchema.safeExtend({ editable: z.boolean() }))
      .max(100),
    nextCursor: z.string().nullable(),
  }),
});
const legacyShares = z.strictObject({
  meta: responseMetadataSchema,
  data: z.strictObject({
    members: z.array(
      z.strictObject({
        actorId: z.uuidv7().toLowerCase(),
        name: z.string(),
        version: z.int32().nonnegative(),
        shared: z.boolean(),
        access: z.enum(["none", "view", "edit"]),
      }),
    ),
  }),
});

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
        const page = legacyPage.parse(
          await (await owner.get(api + "?limit=1")).json(),
        ).data;
        const next = api + "?limit=1&cursor=" + page.nextCursor;
        expect((await owner.get(next)).status()).toBe(200);
        const board = api + "/board";
        const first = (await (await owner.get(board + "?limit=1")).json()).data;
        expect(first.items).toEqual(page.items);
        expect(first.canLinkGuests).toBe(true);
        expect(
          (
            await owner.get(board + "?limit=1&cursor=" + first.nextCursor)
          ).status(),
        ).toBe(200);
        expect((await foreign.get(board)).status()).toBe(403);
        expect(
          (await (await helper.get(board)).json()).data.canLinkGuests,
        ).toBe(false);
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
        const granted = await share(true, 0);
        expect(granted.status()).toBe(200);
        const members = legacyShares.parse(await granted.json()).data.members;
        expect(members).toContainEqual(
          expect.objectContaining({
            actorId: identities[2].id,
            shared: true,
            version: 1,
            access: "view",
          }),
        );
        expect((await helper.get(path + "/shares")).status()).toBe(403);
        const overview = await owner.get(path + "/shares");
        expect(overview.status()).toBe(200);
        expect(legacyShares.parse(await overview.json()).data.members).toEqual(
          members,
        );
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

test("mobile decision links, category and sharing controls stay visible in both tab directions", async ({
  browser,
}) => {
  test.skip(
    !process.env.DATABASE_MIGRATION_URL && !process.env.CI,
    "Requires disposable local PostgreSQL",
  );
  test.setTimeout(90000);
  const config = parseTestMigrationConfig(process.env);
  if (new URL(config.connectionString).hostname !== "127.0.0.1")
    throw new Error("Loopback PostgreSQL required");
  await withIsolatedTestSchema(
    config,
    randomUUID(),
    async ({ client, schemaName }) => {
      const { base, contexts, weddingId, close } = await weddingBrowser(
        browser,
        config.connectionString,
        client,
        schemaName,
      );
      try {
        const [owner] = contexts;
        const page = await owner.newPage();
        const root = "/weddings/" + weddingId;
        const title = "Open choice";
        const created = await owner.request.post(
          "/api/v1" + root + "/decisions",
          {
            headers: { origin: base },
            data: { title, requestId: randomUUID() },
          },
        );
        expect(created.status()).toBe(201);
        const { id } = (await created.json()).data;
        async function traverse() {
          const controls = await page
            .locator(".decisions :is(a[href], summary, button:enabled):visible")
            .all();
          expect(controls.length).toBeGreaterThan(1);
          await controls[0]!.focus();
          for (const [direction, steps] of [
            ["Tab", controls.slice(1)],
            ["Shift+Tab", controls.slice(0, -1).reverse()],
          ] as const) {
            for (const control of steps) {
              await page.keyboard.press(direction);
              await expect(control).toBeFocused();
              const bounds = await control.evaluate((field) => {
                const rect = field.getBoundingClientRect();
                const top = document
                  .querySelector(".app-shell__header")!
                  .getBoundingClientRect().bottom;
                const bottom = document
                  .querySelector(".mobile-bottom-nav")!
                  .getBoundingClientRect().top;
                return {
                  label:
                    (field
                      .closest("[role=group]")
                      ?.getAttribute("aria-label") ?? "") +
                    " " +
                    field.textContent,
                  visible: rect.top >= top && rect.bottom <= bottom,
                  top,
                  bottom,
                  fieldTop: rect.top,
                  fieldBottom: rect.bottom,
                };
              });
              expect
                .soft(bounds.visible, direction + " " + JSON.stringify(bounds))
                .toBe(true);
            }
          }
        }
        await page.setViewportSize({ width: 320, height: 670 });
        await page.goto(root + "/dashboard");
        await expect(
          page.getByRole("link", { name: new RegExp(title) }),
        ).toBeVisible();
        await traverse();
        await page.goto(root + "/decisions");
        await page.locator(".decision-categories summary").press("Enter");
        const budget = page.getByRole("group", { name: "Budget", exact: true });
        await expect(
          budget.getByRole("button", { name: "Rename" }),
        ).toBeVisible();
        await expect(
          budget.getByRole("button", { name: "Move up" }),
        ).toBeEnabled();
        await traverse();
        await page.getByRole("button", { name: "Add category" }).click();
        const category = page.getByRole("textbox", { name: "Category" });
        await category.fill("New category");
        await expect
          .poll(() => page.evaluate(() => !!history.state?.voworaUnsavedGuard))
          .toBe(true);
        await page.goBack();
        await page.getByRole("button", { name: "Stay", exact: true }).click();
        await expect(category).toHaveValue("New category");
        await category.fill("");
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toHaveCount(0);

        await page.setViewportSize({ width: 320, height: 605 });
        await page.goto(root + "/decisions/" + id);
        await expect(
          page.getByRole("button", { name: "Share · Fixture helper" }),
        ).toBeVisible();
        await traverse();
      } finally {
        await close();
      }
    },
  );
});

test("keyboard and mobile decisions stay scoped through dashboard, editing, sharing, revocation and history", async ({
  browser,
}) => {
  test.skip(
    !process.env.DATABASE_MIGRATION_URL && !process.env.CI,
    "Requires disposable local PostgreSQL",
  );
  test.setTimeout(90000);
  const config = parseTestMigrationConfig(process.env);
  if (new URL(config.connectionString).hostname !== "127.0.0.1")
    throw new Error("Loopback PostgreSQL required");
  await withIsolatedTestSchema(
    config,
    randomUUID(),
    async ({ client, schemaName }) => {
      const { base, contexts, weddingId, close } = await weddingBrowser(
        browser,
        config.connectionString,
        client,
        schemaName,
      );
      try {
        const [owner, partner, helper, , foreign] = contexts;
        const page = await owner.newPage();
        const root = "/weddings/" + weddingId,
          api = "/api/v1" + root + "/decisions";
        const headers = { origin: base };
        await page.goto(root + "/dashboard");
        await expect(
          page.getByText("No decisions need attention"),
        ).toBeVisible();
        await page.getByRole("link", { name: "All decisions" }).press("Enter");
        await expect(page.getByText("No decisions yet")).toBeVisible();
        const guest = await owner.request.post("/api/v1" + root + "/guests", {
          headers,
          data: {
            name: "The Jacobs family",
            requestId: randomUUID(),
            adults: 2,
            children: 1,
            confirmed: false,
          },
        });
        expect(guest.status()).toBe(201);
        await page.getByRole("link", { name: "Add decision" }).press("Enter");
        const save = page.getByRole("button", { name: "Save decision" });
        await save.click();
        await expect(page.getByLabel("Title")).toBeFocused();
        const title = "Choose the ceremony location";
        await page.getByLabel("Title").fill(title);
        await page.getByLabel("Category").selectOption("venue");
        await page.getByLabel("Options").fill("Garden\nCourtyard");
        await page.getByLabel("Due date").fill("2028-03-01");
        await page.getByLabel("Status").selectOption("deferred");
        await expect(page.getByLabel("Follow-up date")).toHaveValue("");
        await page.getByLabel("Follow-up date").fill("2028-02-29");
        await page.getByRole("button", { name: "Choose guest group" }).click();
        await page
          .getByRole("combobox", { name: "Guest group" })
          .selectOption({ label: "The Jacobs family" });
        await save.click();
        await expect(page.getByRole("heading", { name: title })).toBeVisible();
        const detail = new URL(page.url()).pathname;
        const id = detail.split("/").at(-1);
        const detailApi = api + "/" + id + "/detail";
        expect(
          (
            await owner.request.get(detailApi, {
              headers: { "x-vowora-decision-session": "another-session" },
            })
          ).status(),
        ).toBe(403);
        expect((await foreign.request.get(api + "/attention")).status()).toBe(
          403,
        );
        expect((await helper.request.get(detailApi)).status()).toBe(403);
        const visitor = await helper.newPage();
        await visitor.goto(detail);
        await expect(
          visitor.getByText("This item is unavailable"),
        ).toBeVisible();
        await expect(visitor.getByText(title)).toHaveCount(0);
        await expect(
          visitor.getByRole("heading", {
            level: 1,
            name: "This item is unavailable",
          }),
        ).toBeVisible();
        expect(
          (await new AxeBuilder({ page: visitor }).analyze()).violations,
        ).toEqual([]);
        const dialog = page.getByRole("dialog");
        await page
          .getByRole("button", { name: "Share · Fixture helper", exact: true })
          .click();
        await dialog.getByRole("button", { name: "Share" }).click();
        await expect(
          page.getByRole("button", { name: "Remove access · Fixture helper" }),
        ).toBeVisible();
        await visitor.goto(root + "/dashboard?locale=fr");
        const review = visitor.getByRole("link", {
          name: /Choose the ceremony/,
        });
        await expect(review).toContainText("Reportée");
        await expect(review).toContainText("Lieu");
        await expect(review.locator("time")).toHaveAttribute(
          "datetime",
          "2028-02-29",
        );
        await review.press("Enter");
        await expect(visitor).toHaveURL(base + detail + "?locale=fr");
        await expect(
          visitor.getByRole("heading", { name: title }),
        ).toBeVisible();
        await expect(visitor.getByText("The Jacobs family")).toHaveCount(0);
        await expect(
          visitor.getByRole("link", { name: "Modifier la décision" }),
        ).toHaveCount(0);
        await page
          .getByRole("button", { name: "Remove access · Fixture helper" })
          .click();
        await dialog.getByRole("button", { name: "Remove access" }).click();
        await expect(
          page.getByRole("button", {
            name: "Share · Fixture helper",
            exact: true,
          }),
        ).toBeVisible();
        await visitor.evaluate(() => window.dispatchEvent(new Event("focus")));
        await expect(visitor.getByText(title)).toHaveCount(0);
        await expect(
          visitor
            .getByRole("alert")
            .filter({ hasText: "Cet élément est indisponible" }),
        ).toBeVisible();
        expect(
          (await (await helper.request.get(api + "/attention")).json()).data,
        ).toEqual([]);
        await page
          .getByRole("link", { name: "The Jacobs family" })
          .first()
          .click();
        await expect(
          dialog.getByRole("heading", { name: "The Jacobs family" }),
        ).toBeVisible();
        for (const data of [
          {
            title: "Confirm the catering budget",
            categoryId: "budget",
            dueDate: "2028-04-04",
          },
          { title: "Choose the welcome music" },
          { title: "Reserve a second venue", status: "cancelled" },
        ]) {
          expect(
            (
              await owner.request.post(api, {
                headers,
                data: { ...data, requestId: randomUUID() },
              })
            ).status(),
          ).toBe(201);
        }
        await page.goto(root + "/decisions");
        await expect(page.locator(".decision-entries strong")).toHaveText([
          title,
          "Confirm the catering budget",
          "Choose the welcome music",
          "Reserve a second venue",
        ]);
        await expect(page.getByRole("searchbox")).toHaveCount(0);
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual(
          [],
        );
        await page.locator(".decision-categories summary").press("Enter");
        const addCategory = page.getByRole("button", {
          name: "Add category",
          exact: true,
        });
        await addCategory.press("Enter");
        await dialog.getByLabel("Category").fill("Music");
        const refreshed = page.waitForResponse(
          (response) =>
            response.url() === base + api + "/board" &&
            response.request().method() === "GET",
        );
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await refreshed;
        await expect(dialog.getByLabel("Category")).toHaveValue("Music");
        await page.keyboard.press("Escape");
        const unsaved = page.getByRole("dialog", { name: "Unsaved changes" });
        await expect(
          unsaved.getByRole("button", { name: "Stay" }),
        ).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(dialog.getByLabel("Category")).toBeFocused();
        await expect(dialog.getByLabel("Category")).toHaveValue("Music");
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await unsaved.getByRole("button", { name: "Stay" }).click();
        await expect(dialog.getByLabel("Category")).toHaveValue("Music");
        await page.mouse.click(5, 5);
        await unsaved.getByRole("button", { name: "Discard" }).click();
        await expect(addCategory).toBeFocused();
        await addCategory.press("Enter");
        await expect(dialog.getByLabel("Category")).toHaveValue("");
        await page.keyboard.press("Escape");
        await expect(addCategory).toBeFocused();
        await addCategory.press("Enter");
        await dialog.getByLabel("Category").fill("Music");
        await dialog.getByRole("button", { name: "Add category" }).click();
        await expect(dialog).toHaveCount(0);
        await expect(page.locator("#decision-heading")).toBeFocused();
        await page
          .getByRole("group", { name: "Music", exact: true })
          .getByRole("button", { name: "Move to trash" })
          .click();
        await expect(dialog).toContainText("Music");
        await expect(dialog).toContainText(
          "Decisions losing this category · 0",
        );
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        const rename = page
          .getByRole("group", { name: "Music", exact: true })
          .getByRole("button", { name: "Rename" });
        await rename.click();
        await dialog.getByLabel("Category").fill("Ceremony music");
        await page.keyboard.press("Escape");
        await unsaved.getByRole("button", { name: "Save" }).click();
        await expect(dialog).toHaveCount(0);
        await expect(page.locator("#decision-heading")).toBeFocused();
        await expect(
          page.getByRole("group", { name: "Ceremony music", exact: true }),
        ).toBeVisible();
        await page.setViewportSize({ width: 320, height: 740 });
        await page.goto(root + "/decisions?locale=de");
        await expect(
          page.getByRole("link", { name: "Entscheidung hinzufügen" }),
        ).toBeVisible();
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        ).toBe(true);
        await page.goto(root + "/decisions");
        await page.setViewportSize({ width: 360, height: 740 });
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        ).toBe(true);
        await page
          .getByRole("link", { name: /Choose the ceremony/ })
          .press("Enter");
        await expect(page.getByRole("heading", { name: title })).toBeVisible();
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual(
          [],
        );
        await page.getByRole("link", { name: "Edit decision" }).click();
        await page.getByLabel("Status").selectOption("decided");
        await page.getByLabel("Outcome").selectOption("Garden");
        await page.getByLabel("Rationale").fill("Room for everyone");
        await save.click();
        await expect(page.getByRole("heading", { name: title })).toBeVisible();
        await page.locator(".decision-change summary").first().press("Enter");
        await expect(page.getByText("Previous values")).toBeVisible();
        await expect(
          page.getByRole("heading", { name: "New values" }),
        ).toBeVisible();
        expect(
          (await (await owner.request.get(api + "/attention")).json()).data.map(
            (v: { title: string }) => v.title,
          ),
        ).toEqual(["Confirm the catering budget", "Choose the welcome music"]);
        await page.setViewportSize({ width: 320, height: 670 });
        await page.goto(detail + "/edit?locale=de");
        await page.locator("#decision-title").focus();
        const seen = new Set<string>();
        for (let i = 0; i < 20; i++) {
          const control = await page.evaluate(() => {
            const field = document.activeElement!;
            const bounds = field.getBoundingClientRect();
            const top = document
              .querySelector(".app-shell__header")!
              .getBoundingClientRect().bottom;
            const bottom = document
              .querySelector(".mobile-bottom-nav")!
              .getBoundingClientRect().top;
            const actions = document.querySelector(
              ".decisions form > .button-row",
            )!;
            const footer =
              getComputedStyle(actions).position === "sticky" &&
              !actions.contains(field)
                ? actions.getBoundingClientRect().top
                : bottom;
            return {
              key: field.id || field.textContent,
              visible:
                bounds.top >= top && bounds.bottom <= Math.min(bottom, footer),
              done: field.tagName === "A",
            };
          });
          expect(control.visible, control.key ?? "focused control").toBe(true);
          if (control.done) break;
          seen.add(control.key ?? "");
          if (control.key === "Gästegruppe wählen") {
            await page.keyboard.press("Enter");
            await expect(
              page.getByRole("combobox", { name: "Gästegruppe" }),
            ).toBeVisible();
          }
          await page.keyboard.press("Tab");
        }
        for (const key of [
          "decision-title",
          "decision-dueDate",
          "decision-options",
          "decision-choice",
          "decision-rationale",
          "Gästegruppe wählen",
          "Entscheidung speichern",
        ])
          expect(seen.has(key), key).toBe(true);
        await page.goto(detail);
        await page.getByRole("button", { name: "Reopen decision" }).click();
        await dialog.getByRole("button", { name: "Reopen decision" }).click();
        await expect(
          page.getByRole("button", { name: "Cancel decision" }),
        ).toBeVisible();
        await expect(page.locator("#decision-heading")).toBeFocused();
        await page.getByRole("link", { name: "Edit decision" }).click();
        await page.getByLabel("Title").fill("Stale title");
        expect(
          (
            await partner.request.patch(api + "/" + id, {
              headers,
              data: { expectedVersion: 3, title: "Partner edit" },
            })
          ).status(),
        ).toBe(200);
        await save.click();
        await expect(page.getByText(/This has changed/)).toBeVisible();
        await expect(page.getByLabel("Title")).toHaveValue("Stale title");
        expect(
          (await (await owner.request.get(api + "/" + id)).json()).data.title,
        ).toBe("Partner edit");
      } finally {
        await close();
      }
    },
  );
});
test("same-name helpers stay distinct in sharing controls and stale confirmations close", async ({
  browser,
}) => {
  test.skip(
    !process.env.DATABASE_MIGRATION_URL && !process.env.CI,
    "Requires disposable local PostgreSQL",
  );
  test.setTimeout(90000);
  const config = parseTestMigrationConfig(process.env);
  if (new URL(config.connectionString).hostname !== "127.0.0.1")
    throw new Error("Loopback PostgreSQL required");
  await withIsolatedTestSchema(
    config,
    randomUUID(),
    async ({ client, schemaName }) => {
      const { base, contexts, weddingId, identities, close } =
        await weddingBrowser(
          browser,
          config.connectionString,
          client,
          schemaName,
        );
      try {
        const [owner, , helper, , , other] = contexts;
        const path = "/weddings/" + weddingId + "/decisions";
        const created = await owner.request.post("/api/v1" + path, {
          headers: { origin: base },
          data: { title: "Private choice", requestId: randomUUID() },
        });
        const { id } = (await created.json()).data;
        const api = "/api/v1" + path + "/" + id;
        const rename = (name: string) =>
          client.query("UPDATE auth_user SET name=$1 WHERE id=$2", [
            name,
            identities[5].id,
          ]);
        await rename("Fixture helper");
        const page = await owner.newPage();
        await page.clock.install();
        await page.goto(path + "/" + id);
        const dialog = page.getByRole("dialog");
        const label = (index: number) =>
          "Fixture helper · #" + identities[index].id.slice(-8);
        for (const index of [2, 5]) {
          const name = label(index);
          const row = page.getByRole("listitem").filter({
            has: page.getByText(name, { exact: true }),
          });
          await expect(row).toContainText(name + " · None");
          await row
            .getByRole("button", { name: "Share · " + name, exact: true })
            .click();
          await expect(dialog).toContainText(name + " · Private choice");
          await page.keyboard.press("Escape");
        }
        await page
          .getByRole("button", { name: "Share · " + label(2), exact: true })
          .click();
        await dialog.getByRole("button", { name: "Share" }).click();
        await page
          .getByRole("button", { name: "Remove access · " + label(2) })
          .click();
        await expect(dialog).toContainText(label(2) + " · Private choice");
        expect((await helper.request.get(api)).status()).toBe(200);
        expect((await other.request.get(api)).status()).toBe(403);

        // A background read can change the label without changing a grant.
        await rename("Different helper");
        await page.clock.fastForward(30_001);
        await expect(dialog).toHaveCount(0);
        await expect(
          page.getByRole("button", {
            name: "Remove access · Fixture helper",
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          page.getByText("Different helper", { exact: true }),
        ).toBeVisible();
        expect(await page.content()).not.toContain("@contact.example.test");
      } finally {
        await close();
      }
    },
  );
});

test("share confirmations reject changed grants and linked guests distinguish item and wedding denials", async ({
  browser,
}) => {
  test.skip(
    !process.env.DATABASE_MIGRATION_URL && !process.env.CI,
    "Requires disposable local PostgreSQL",
  );
  test.setTimeout(90000);
  const config = parseTestMigrationConfig(process.env);
  if (new URL(config.connectionString).hostname !== "127.0.0.1")
    throw new Error("Loopback PostgreSQL required");
  await withIsolatedTestSchema(
    config,
    randomUUID(),
    async ({ client, schemaName }) => {
      const { base, contexts, weddingId, identities, foreignWeddingId, close } =
        await weddingBrowser(
          browser,
          config.connectionString,
          client,
          schemaName,
        );
      try {
        const [owner, , helper] = contexts;
        const page = await owner.newPage();
        const root = "/weddings/" + weddingId,
          api = "/api/v1" + root + "/decisions";
        const headers = { origin: base };
        const creation = await owner.request.post(api, {
          headers,
          data: { title: "Guest arrangement", requestId: randomUUID() },
        });
        const { id } = (await creation.json()).data;
        await page.goto(root + "/decisions/" + id);
        const trigger = page.getByRole("button", {
          name: "Share · Fixture helper",
          exact: true,
        });
        const dialog = page.getByRole("dialog");
        await trigger.press("Enter");
        await expect(dialog).toContainText("None → View");
        await client.query(
          `UPDATE wedding_memberships SET permission_scope_version=permission_scope_version+1,permission_overrides='[{"area":"decisions","action":"edit","scope":"explicitly_shared","effect":"allow"}]' WHERE id=$1`,
          [identities[2].membershipId],
        );
        const confirmation = page.waitForResponse(
          (response) => response.url() === base + api + "/" + id + "/shares",
        );
        await dialog.getByRole("button", { name: "Share" }).click();
        expect((await confirmation).status()).toBe(409);
        await expect(dialog.getByRole("alert")).toContainText(
          "This has changed",
        );
        expect((await helper.request.get(api + "/" + id)).status()).toBe(403);
        await dialog.getByRole("button", { name: "Reload" }).click();
        await trigger.press("Enter");
        await expect(dialog).toContainText("None → Edit");
        await dialog.getByRole("button", { name: "Share" }).click();
        await expect(
          page.getByRole("button", { name: "Remove access · Fixture helper" }),
        ).toBeVisible();
        expect((await helper.request.get(api + "/" + id)).status()).toBe(200);
        const group = (
          await (
            await owner.request.post("/api/v1" + root + "/guests", {
              headers,
              data: {
                name: "Private guest",
                requestId: randomUUID(),
                adults: 1,
                children: 0,
                confirmed: false,
              },
            })
          ).json()
        ).data;
        const guestPage = await helper.newPage();
        for (const [clientPage, groupId] of [
          [page, id],
          [guestPage, group.id],
        ] as const) {
          await clientPage.goto(root + "/guests?locale=fr&group=" + groupId);
          await expect(
            clientPage.getByText("Cet élément est indisponible"),
          ).toBeVisible();
          await expect(
            clientPage.getByRole("link", {
              name: "Aller au tableau de bord de ce mariage",
            }),
          ).toHaveAttribute("href", root + "/dashboard?locale=fr");
          await expect(clientPage.getByText("Private guest")).toHaveCount(0);
          await expect(
            clientPage.getByRole("heading", {
              level: 1,
              name: "Cet élément est indisponible",
            }),
          ).toBeVisible();
          expect(
            (await new AxeBuilder({ page: clientPage }).analyze()).violations,
          ).toEqual([]);
        }
        // Change just Guests View before the next refresh, first while
        // choosing a group, then after selecting one but before saving.
        const guestsAccess = async (allow: boolean) => {
          const grants = [
            {
              area: "decisions",
              action: "edit",
              scope: "explicitly_shared",
              effect: "allow",
            },
          ];
          if (allow)
            grants.push({
              area: "guests",
              action: "view",
              scope: "workspace",
              effect: "allow",
            });
          await client.query(
            `UPDATE wedding_memberships SET permission_scope_version=permission_scope_version+1,permission_overrides=$1 WHERE id=$2`,
            [JSON.stringify(grants), identities[2].membershipId],
          );
        };
        await guestsAccess(true);
        await guestPage.goto(root + "/decisions/" + id + "/edit");
        const title = guestPage.getByLabel("Title");
        const choose = guestPage.getByRole("button", {
          name: "Choose guest group",
        });
        const save = guestPage.getByRole("button", { name: "Save decision" });
        await title.fill("Changed arrangement");
        await guestsAccess(false);
        const picker = guestPage.waitForResponse(
          base + "/api/v1" + root + "/guests",
        );
        await choose.click();
        expect((await picker).status()).toBe(403);
        await expect(title).toBeVisible();
        await expect(choose).toHaveCount(0);
        await expect(title).toHaveValue("Changed arrangement");
        await guestsAccess(true);
        await guestPage.evaluate(() =>
          window.dispatchEvent(new Event("focus")),
        );
        await choose.click();
        await guestPage
          .getByRole("combobox", { name: "Guest group" })
          .selectOption(group.id);
        await guestsAccess(false);
        const patch = guestPage.waitForResponse(base + api + "/" + id);
        await save.click();
        expect((await patch).status()).toBe(403);
        await expect(title).toBeVisible();
        await expect(choose).toHaveCount(0);
        await expect(guestPage.getByText(group.name)).toHaveCount(0);
        await expect(title).toHaveValue("Changed arrangement");
        await expect(
          guestPage
            .getByRole("alert")
            .filter({ hasText: "Guest group unavailable" }),
        ).toBeVisible();
        const acknowledge = guestPage.getByRole("button", {
          name: "Continue without the link change",
        });
        await expect(save).toBeDisabled();
        await acknowledge.click();
        const retry = guestPage.waitForRequest(base + api + "/" + id);
        await save.click();
        expect((await retry).postDataJSON()).not.toHaveProperty("guestGroupId");
        await expect(
          guestPage.getByRole("heading", { name: "Changed arrangement" }),
        ).toBeVisible();

        for (const unlink of [false, true]) {
          await test.step(
            "Review a discarded " +
              (unlink ? "removal" : "selection") +
              " before guarded Save",
            async () => {
              await guestsAccess(true);
              const resource = api + "/" + id;
              const initial = (await (await owner.request.get(resource)).json())
                .data;
              if (unlink) {
                expect(
                  (
                    await owner.request.patch(resource, {
                      headers,
                      data: {
                        expectedVersion: initial.version,
                        guestGroupId: group.id,
                      },
                    })
                  ).status(),
                ).toBe(200);
              }
              await guestPage.goto(root + "/decisions/" + id + "/edit");
              const draft = unlink ? "Keep original link" : "Keep no link";
              await title.fill(draft);
              await choose.click();
              await guestPage
                .getByRole("combobox", { name: "Guest group" })
                .selectOption(unlink ? "" : group.id);
              await guestsAccess(false);
              const request = guestPage.waitForResponse(
                base + resource + "/detail",
              );
              await guestPage.evaluate(() =>
                window.dispatchEvent(new Event("focus")),
              );
              expect((await request).status()).toBe(200);
              await expect(acknowledge).toBeVisible();
              await expect(
                guestPage.getByRole("alert").filter({
                  hasText: "Your change to the guest link was discarded",
                }),
              ).toBeVisible();
              await expect(guestPage.getByText(group.name)).toHaveCount(0);
              await expect(choose).toHaveCount(0);
              await expect(title).toHaveValue(draft);
              await title.fill(draft + " edited");
              await expect(save).toBeDisabled();
              const guardedSave = async () => {
                await guestPage
                  .getByRole("link", { name: "Cancel", exact: true })
                  .click();
                await guestPage
                  .getByRole("dialog", { name: "Unsaved changes" })
                  .getByRole("button", { name: "Save", exact: true })
                  .click();
              };
              await guardedSave();
              await expect(acknowledge).toBeFocused();
              expect(
                (await (await owner.request.get(resource)).json()).data.title,
              ).toBe(initial.title);
              await acknowledge.click();
              const accepted = guestPage.waitForRequest(base + resource);
              await guardedSave();
              expect((await accepted).postDataJSON()).not.toHaveProperty(
                "guestGroupId",
              );
              await expect(
                guestPage.getByRole("heading", { name: draft + " edited" }),
              ).toBeVisible();
              expect(
                (await (await owner.request.get(resource)).json()).data
                  .guestGroupId,
              ).toBe(unlink ? group.id : null);
            },
          );
        }
        await page.goto(
          "/weddings/" + foreignWeddingId + "/guests?group=" + group.id,
        );
        await expect(
          page.getByText("This wedding is unavailable"),
        ).toBeVisible();
        await expect(
          page.getByRole("link", { name: "View your accessible weddings" }),
        ).toHaveAttribute("href", "/weddings?choose=true");
      } finally {
        await close();
      }
    },
  );
});

test("scoped action denials recheck board and detail access without revealing hidden decisions", async ({
  browser,
}) => {
  test.skip(
    !process.env.DATABASE_MIGRATION_URL && !process.env.CI,
    "Requires disposable local PostgreSQL",
  );
  test.setTimeout(90000);
  const config = parseTestMigrationConfig(process.env);
  if (new URL(config.connectionString).hostname !== "127.0.0.1")
    throw new Error("Loopback PostgreSQL required");
  await withIsolatedTestSchema(
    config,
    randomUUID(),
    async ({ client, schemaName }) => {
      const { base, contexts, weddingId, identities, close } =
        await weddingBrowser(
          browser,
          config.connectionString,
          client,
          schemaName,
        );
      try {
        const [owner, , helper] = contexts;
        const page = await helper.newPage();
        const path = "/weddings/" + weddingId + "/decisions";
        const api = "/api/v1" + path;
        const headers = { origin: base };
        const setup = async (target: string, data: unknown) => {
          const response = await owner.request.post(api + target, {
            headers,
            data,
          });
          expect(response.ok()).toBe(true);
          return (await response.json()).data;
        };
        await client.query(
          `UPDATE wedding_memberships SET permission_scope_version=permission_scope_version+1,permission_overrides='[{"area":"decisions","action":"edit","scope":"explicitly_shared","effect":"allow"}]' WHERE id=$1`,
          [identities[2].membershipId],
        );
        const version = async () =>
          (await (await owner.request.get(api)).json()).data.catalog.version;
        const name = "Custom category";
        const catalog = await setup("/categories", {
          expectedVersion: await version(),
          change: { action: "create", name },
        });
        const categoryId = catalog.items.at(-1).id;
        const hidden = await setup("", {
          title: "Hidden decision",
          categoryId,
          requestId: randomUUID(),
        });
        const dialog = page.getByRole("dialog");
        const hiddenShare = "/" + hidden.id + "/shares";
        await setup(hiddenShare, {
          actorId: identities[2].id,
          expectedVersion: 0,
          shared: true,
        });
        await page.goto(path);
        await page.locator(".decision-categories summary").click();
        const trash = page
          .getByRole("group", { name, exact: true })
          .getByRole("button", { name: "Move to trash" });
        await trash.click();
        await expect(dialog).toContainText(
          "Decisions losing this category · 1",
        );
        await setup(hiddenShare, {
          actorId: identities[2].id,
          expectedVersion: 1,
          shared: false,
        });
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await expect(page.getByText("No decisions yet")).toBeVisible();
        await expect(dialog).toHaveCount(0);
        await trash.click();
        await expect(dialog).toContainText(
          "Decisions losing this category · 0",
        );
        await page.keyboard.press("Escape");

        const visible = await setup("", {
          title: "Shared decision",
          requestId: randomUUID(),
        });
        await setup("/" + visible.id + "/shares", {
          actorId: identities[2].id,
          expectedVersion: 0,
          shared: true,
        });
        const denied = page.getByRole("alert").filter({
          hasText: "You don’t have permission to make this change.",
        });
        for (const action of ["Move to trash", "Restore"]) {
          if (action === "Restore") {
            await setup("/categories", {
              expectedVersion: await version(),
              change: {
                action: "trash",
                id: categoryId,
                confirmName: name,
                confirmCount: 1,
              },
            });
          }
          await page.goto(path);
          await page.locator(".decision-categories summary").click();
          await page
            .getByRole("group", { name, exact: true })
            .getByRole("button", { name: action })
            .click();
          if (action === "Move to trash")
            await expect(dialog).toContainText(
              "Decisions losing this category · 0",
            );
          const response = page.waitForResponse(base + api + "/categories");
          await dialog.getByRole("button", { name: action }).click();
          expect((await response).status()).toBe(403);
          await expect(denied).toBeVisible();
          await expect(
            page.getByRole("link", { name: /Shared decision/ }),
          ).toBeVisible();
          await expect(dialog).toHaveCount(0);
          expect(await page.content()).not.toContain(hidden.title);
          expect(
            (await (await owner.request.get(api + "/" + hidden.id)).json()).data
              .categoryId,
          ).toBe(action === "Restore" ? null : categoryId);
        }
        await page.getByRole("link", { name: /Shared decision/ }).click();
        await page.getByRole("button", { name: "Cancel decision" }).click();
        await client.query(
          `UPDATE wedding_memberships SET permission_scope_version=permission_scope_version+1,permission_overrides='[]' WHERE id=$1`,
          [identities[2].membershipId],
        );
        await dialog.getByRole("button", { name: "Cancel decision" }).click();
        await expect(denied).toBeVisible();
        await expect(
          page.getByRole("heading", { name: visible.title }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Cancel decision" }),
        ).toHaveCount(0);
        await setup("/" + visible.id + "/shares", {
          actorId: identities[2].id,
          expectedVersion: 1,
          shared: false,
        });
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await expect(
          page.getByRole("heading", { name: "This item is unavailable" }),
        ).toBeVisible();
        await expect(denied).toHaveCount(0);
        expect(await page.content()).not.toContain(visible.title);
      } finally {
        await close();
      }
    },
  );
});
