import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import {
  parseTestMigrationConfig,
  withIsolatedTestSchema,
} from "@vowora/database/testing";
import { base, weddingBrowser } from "./support/wedding-browser.mjs";

test("guest totals, confirmation, conflict recovery and current access from the workspace", async ({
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
      const { contexts, identities, weddingId, foreignWeddingId, close } =
        await weddingBrowser(
          browser,
          config.connectionString,
          client,
          schemaName,
        );
      try {
        const [owner, partner, helper, , foreign] = contexts;
        const path = `/weddings/${weddingId}/guests`,
          api = "/api/v1" + path;
        const page = await owner.newPage();
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        const add = button("Add group");
        const save = button("Save group");
        const adults = page.getByRole("textbox", { name: "Adults" });
        const children = page.getByRole("textbox", { name: "Children" });
        const name = "Synthetic household";
        const edit = page.getByRole("button", {
          name: /Edit group.*Synthetic/,
        });
        const summary = page.locator(".guest-totals");
        await page.goto(`/weddings/${weddingId}/dashboard`);
        await page.getByRole("link", { name: "Guests", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "No guest groups yet" }),
        ).toBeVisible();
        await add.click();
        await expect(
          page.getByRole("textbox", { name: "Group name" }),
        ).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(add).toBeFocused();
        await add.click();
        await page.getByRole("textbox", { name: "Group name" }).fill(name);
        await adults.fill("-1");
        await children.fill("0.5");
        await save.click();
        await expect(adults).toBeFocused();
        await expect(children).toHaveAccessibleDescription(/whole number/);
        await adults.fill("3");
        await children.fill("2");
        await save.click();
        await expect(summary).toContainText(
          /Unconfirmed\s*5\s*Adults 3 · Children 2/,
        );
        await expect(summary).toContainText(
          /All listed\s*5\s*Adults 3 · Children 2/,
        );
        await edit.click();
        await adults.fill("2");
        await children.fill("1");
        await page.getByRole("checkbox", { name: /whole group/ }).check();
        await save.click();
        await expect(summary).toContainText(
          /Confirmed\s*3\s*Adults 2 · Children 1/,
        );
        await expect(summary).toContainText(
          /Unconfirmed\s*0\s*Adults 0 · Children 0/,
        );
        await expect(summary).toContainText(
          /All listed\s*3\s*Adults 2 · Children 1/,
        );
        const initial = await owner.request.get(api);
        expect(initial.headers()["cache-control"]).toContain("no-store");
        const [record] = (await initial.json()).data.items;
        expect(record).toEqual({
          id: expect.any(String),
          name,
          adults: 2,
          children: 1,
          confirmed: true,
          version: 2,
        });
        const url = api + "/" + record.id;
        const headers = { origin: base };
        const patch = {
          name,
          adults: 1,
          children: 1,
          confirmed: true,
          expectedVersion: 2,
        };
        await edit.click();
        await adults.fill("4");
        expect(
          (await partner.request.patch(url, { headers, data: patch })).status(),
        ).toBe(200);
        await save.click();
        await expect(page.getByRole("alert")).toContainText(
          "This group changed",
        );
        await expect(page.getByRole("alert")).toContainText("Adults 1");
        await expect(adults).toHaveValue("4");
        await adults.fill("2");
        await save.click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(summary).toContainText(
          /Confirmed\s*3\s*Adults 2 · Children 1/,
        );
        expect((await owner.request.patch(url, { data: patch })).status()).toBe(
          403,
        );
        expect(
          (
            await owner.request.patch(url, {
              headers,
              data: { ...patch, adults: -1 },
            })
          ).status(),
        ).toBe(400);
        expect(
          (await owner.request.get(api + "?limit=1&limit=2")).status(),
        ).toBe(400);
        expect((await owner.request.get(api + "?sort=other")).status()).toBe(
          400,
        );
        expect(
          (
            await foreign.request.get(
              "/api/v1/weddings/" + foreignWeddingId + "/guests/" + record.id,
            )
          ).status(),
        ).toBe(403);
        for (const context of [helper, foreign]) {
          for (const target of [api, url]) {
            const response = await context.request.get(target);
            expect(response.status()).toBe(403);
            expect(await response.text()).not.toContain(name);
          }
        }
        const setView = async (allow: boolean) =>
          client.query(
            "update wedding_memberships set permission_overrides=$1::jsonb,permission_scope_version=permission_scope_version+1 where id=$2",
            [
              JSON.stringify(
                allow
                  ? [
                      {
                        area: "guests",
                        action: "view",
                        effect: "allow",
                        scope: "workspace",
                      },
                    ]
                  : [],
              ),
              identities[2].membershipId,
            ],
          );
        await setView(true);
        const viewer = await helper.newPage();
        await viewer.goto(path);
        await expect(viewer.getByRole("rowheader", { name })).toBeVisible();
        await expect(
          viewer.getByRole("button", { name: /Add group|Edit group/ }),
        ).toHaveCount(0);
        expect(
          (await helper.request.patch(url, { headers, data: patch })).status(),
        ).toBe(403);
        await viewer.goto("/weddings/" + weddingId + "/dashboard");
        await setView(false);
        await viewer.goBack();
        await expect(
          viewer.getByText("These guests are unavailable."),
        ).toBeVisible();
        expect(await viewer.content()).not.toContain(name);
        await page.setViewportSize({ width: 360, height: 800 });
        await page.goto(path + "?locale=nl");
        await expect(page.getByRole("article")).toContainText(name);
        await page.getByRole("button", { name: /Groep bewerken/ }).click();
        await expect(page.getByRole("checkbox")).toBeChecked();
        await expect(page.getByRole("dialog")).toBeVisible();
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual(
          [],
        );
        const secretDraft = "Private draft";
        await page
          .getByRole("textbox", { name: "Groepsnaam" })
          .fill(secretDraft);
        await owner.addCookies(await partner.cookies(base));
        await button("Groep opslaan").click();
        await expect(
          page.getByText("Deze gasten zijn niet beschikbaar."),
        ).toBeVisible();
        expect(await page.content()).not.toContain(name);
        expect(await page.content()).not.toContain(secretDraft);
        expect((await (await partner.request.get(url)).json()).data.name).toBe(
          name,
        );
      } finally {
        await close();
      }
    },
  );
});
