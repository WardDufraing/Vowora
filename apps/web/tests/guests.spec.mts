import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import {
  parseTestMigrationConfig,
  withIsolatedTestSchema,
} from "@vowora/database/testing";
import { weddingBrowser } from "./support/wedding-browser.mjs";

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
      const { base, contexts, identities, weddingId, foreignWeddingId, close } =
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
        await test.step("Back cannot conceal or overwrite an overlapping change", async () => {
          await edit.click();
          await adults.fill("5");
          const update = await partner.request.patch(url, {
            headers,
            data: { ...patch, adults: 9, expectedVersion: 4 },
          });
          expect(update.status()).toBe(200);
          for (let attempt = 0; attempt < 2; attempt++) {
            await page.goBack();
            const prompt = page.getByRole("dialog", {
              name: "Unsaved changes",
            });
            await prompt
              .getByRole("button", { name: "Save", exact: true })
              .click();
            await expect(prompt).toHaveCount(0);
            await expect(page.getByRole("alert")).toBeFocused();
            await expect(page.getByRole("alert")).toContainText("Adults 9");
            await expect(adults).toHaveValue("5");
            expect(
              (await (await partner.request.get(url)).json()).data,
            ).toMatchObject({ adults: 9, version: 5 });
          }
          await button("Use saved values").click();
          await expect(adults).toHaveValue("9");
          await save.click();
          await expect(summary).toContainText(
            /Confirmed\s*10\s*Adults 9 · Children 1/,
          );
        });
        await test.step("failed guarded saves return to the draft and reconnect without leaving a stale prompt", async () => {
          await edit.click();
          await adults.fill("3");
          await page.goBack();
          const prompt = page.getByRole("dialog", { name: "Unsaved changes" });
          await expect(prompt).toBeVisible();
          let release!: () => void;
          let received = false;
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          await owner.setOffline(true);
          try {
            await prompt
              .getByRole("button", { name: "Save", exact: true })
              .click();
            await expect(prompt).toHaveCount(0);
            await expect(page.getByRole("alert")).toContainText("Offline");
            await expect(adults).toHaveValue("3");
            await children.fill("2");
            await expect(page.getByRole("alert")).toContainText("Offline");
            await page.goBack();
            await expect(prompt).toBeVisible();
            await page.route(
              url,
              async (route) => {
                const response = await route.fetch();
                received = response.ok();
                await held;
                await route.fulfill({ response });
              },
              { times: 1 },
            );
          } finally {
            await owner.setOffline(false);
          }
          try {
            await expect.poll(() => received).toBe(true);
            await expect(prompt).toHaveCount(0);
            await expect(button("Saving…")).toBeDisabled();
            await page.goBack();
            await expect(prompt).toHaveCount(0);
            await expect(button("Saving…")).toBeDisabled();
          } finally {
            release();
          }
          await expect(page.getByRole("dialog")).toHaveCount(0);
          await expect(summary).toContainText(
            /Confirmed\s*5\s*Adults 3 · Children 2/,
          );
          expect(
            (await (await partner.request.get(url)).json()).data,
          ).toMatchObject({ adults: 3, children: 2, version: 6 });
        });
        await test.step("an invalid reconnect returns focus from Back to the first invalid count", async () => {
          await edit.click();
          await adults.fill("4");
          const prompt = page.getByRole("dialog", { name: "Unsaved changes" });
          await owner.setOffline(true);
          try {
            await save.click();
            await expect(page.getByRole("alert")).toContainText("Offline");
            await adults.fill("");
            await children.fill("3");
            await page.goBack();
            await expect(prompt).toBeVisible();
          } finally {
            await owner.setOffline(false);
          }
          await expect(prompt).toHaveCount(0);
          await expect(adults).toHaveAccessibleDescription(/whole number/);
          await expect(adults).toBeFocused();
          await expect(children).toHaveValue("3");
          expect(
            (await (await partner.request.get(url)).json()).data,
          ).toMatchObject({ adults: 3, children: 2, version: 6 });
          await button("Cancel").click();
          await button("Discard").click();
          await expect(page.getByRole("dialog")).toHaveCount(0);
        });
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
        const setView = async (allow: boolean, downloads = false) =>
          client.query(
            "update wedding_memberships set permission_overrides=$1::jsonb,permission_scope_version=permission_scope_version+1 where id=$2",
            [
              JSON.stringify(
                (allow
                  ? downloads
                    ? ["view", "download_export"]
                    : ["view"]
                  : []
                ).map((action) => ({
                  area: "guests",
                  action,
                  effect: "allow",
                  scope: "workspace",
                })),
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
        await test.step("Recheck a bare directory and verify export access before opening a preview", async () => {
          const preview = viewer.getByRole("button", {
            name: "Export preview",
          });
          const categories = viewer.getByText(
            "Totals by event and dietary requirement",
          );
          await setView(true, true);
          await viewer.reload();
          await expect(preview).toBeEnabled();
          await expect(categories).toBeVisible();
          await expect(viewer.getByRole("dialog")).toHaveCount(0);
          await setView(false);
          expect((await helper.request.get(api)).status()).toBe(403);
          await viewer.evaluate(() => window.dispatchEvent(new Event("focus")));
          await expect(
            viewer.getByText("These guests are unavailable."),
          ).toBeVisible();
          await expect(categories).toHaveCount(0);
          await expect(
            viewer.locator(".guest-totals, .guest-categories"),
          ).toHaveCount(0);
          await expect(preview).toHaveCount(0);
          expect(await viewer.content()).not.toContain(name);

          await setView(true, true);
          await viewer.reload();
          await expect(preview).toBeEnabled();
          await setView(true);
          await preview.click();
          await expect(
            viewer.getByText(/Access or labels changed/),
          ).toBeVisible();
          await expect(viewer.getByRole("dialog")).toHaveCount(0);
          await expect(preview).toHaveCount(0);
          await expect(viewer.getByRole("rowheader", { name })).toBeVisible();
        });
        await test.step("Recheck open details and export preparation as permission changes", async () => {
          const preview = viewer.getByRole("button", {
            name: "Export preview",
          });
          await expect(preview).toHaveCount(0);
          const data = {
            catalogVersion: 0,
            filters: { labels: [], search: name },
            includeCapacity: false,
            format: "pdf",
          };
          for (const context of [helper, foreign]) {
            const denied = await context.request.post(api + "/export-preview", {
              headers,
              data,
            });
            expect(denied.status()).toBe(403);
            expect(await denied.text()).not.toContain(name);
          }
          await viewer.getByRole("button", { name: /View details/ }).click();
          await expect(viewer.getByRole("dialog")).toHaveAccessibleName(name);
          await setView(false);
          await viewer.evaluate(() => window.dispatchEvent(new Event("focus")));
          await expect(
            viewer.getByText("These guests are unavailable."),
          ).toBeVisible();
          await expect(viewer.getByRole("dialog")).toHaveCount(0);
          expect(await viewer.content()).not.toContain(name);
          await setView(true, true);
          await viewer.reload();
          await preview.click();
          const check = viewer.getByRole("button", { name: "Check selection" });
          await expect(check).toBeVisible();
          await setView(true);
          await check.click();
          await expect(viewer.getByRole("dialog")).toHaveCount(0);
          await expect(viewer.getByRole("rowheader", { name })).toBeVisible();
          await expect(preview).toHaveCount(0);
          await expect(
            viewer.getByRole("button", { name: /Edit group/ }),
          ).toHaveCount(0);
        });
        await viewer.goto("/weddings/" + weddingId + "/dashboard");
        await setView(false);
        await viewer.goBack();
        await expect(
          viewer.getByText("These guests are unavailable."),
        ).toBeVisible();
        expect(await viewer.content()).not.toContain(name);
        await test.step("Back from a new tab discards a pending retry and completes a later Save", async () => {
          const direct = await owner.newPage();
          await direct.evaluate((url) => location.replace(url), base + path);
          await direct.waitForURL(base + path);
          const open = direct.getByRole("button", { name: "Add group" });
          const prompt = direct.getByRole("dialog", {
            name: "Unsaved changes",
          });
          const onGuardEntry = () =>
            direct.evaluate(() => Boolean(history.state?.voworaUnsavedGuard));
          const guardedBack = async () => {
            await expect.poll(onGuardEntry).toBe(true);
            await direct.goBack();
            await expect(prompt).toBeVisible();
            expect(await onGuardEntry()).toBe(true);
          };
          const fillGroup = async (label: string) => {
            await open.click();
            await direct
              .getByRole("textbox", { name: "Group name" })
              .fill(label);
            await direct.getByRole("textbox", { name: "Adults" }).fill("2");
            await direct.getByRole("textbox", { name: "Children" }).fill("0");
          };
          await expect(open).toBeVisible();
          expect(await direct.evaluate(() => history.length)).toBe(1);
          await fillGroup("Discarded group");
          const childCount = direct.getByRole("textbox", { name: "Children" });
          await expect(childCount).toBeFocused();
          for (const action of ["Stay", "Escape"]) {
            await guardedBack();
            await expect(
              prompt.getByRole("button", { name: "Save", exact: true }),
            ).toBeFocused();
            if (action === "Stay")
              await prompt.getByRole("button", { name: "Stay" }).click();
            else await direct.keyboard.press("Escape");
            await expect(prompt).toHaveCount(0);
            await expect(childCount).toBeFocused();
          }
          const online = () => direct.evaluate(() => navigator.onLine);
          let writes = 0;
          await owner.setOffline(true);
          try {
            await expect.poll(online).toBe(false);
            await direct.getByRole("button", { name: "Save group" }).click();
            await expect(direct.getByRole("alert")).toContainText("Offline");
            direct.on("request", (request) => {
              if (request.method() === "POST" && request.url() === base + api)
                writes++;
            });
            await guardedBack();
            await prompt.getByRole("button", { name: "Discard" }).click();
            await expect(prompt).toHaveCount(0);
            await expect(direct.getByRole("dialog")).toHaveCount(0);
            await expect.poll(onGuardEntry).toBe(false);
          } finally {
            await owner.setOffline(false);
          }
          await expect.poll(online).toBe(true);
          await expect(open).toBeEnabled();
          const groups = async () =>
            (await (await partner.request.get(api)).json()).data.items;
          expect(await groups()).toEqual([expect.objectContaining({ name })]);
          expect(writes).toBe(0);

          await fillGroup("Saved group");
          await guardedBack();
          await prompt
            .getByRole("button", { name: "Save", exact: true })
            .click();
          await expect(direct.getByRole("dialog")).toHaveCount(0);
          await expect(direct.getByText("Group saved.")).toBeVisible();
          await expect(
            direct.getByRole("rowheader", { name: "Saved group" }),
          ).toBeVisible();
          expect(await groups()).toEqual([
            expect.objectContaining({
              name: "Saved group",
              adults: 2,
              version: 1,
            }),
            expect.objectContaining({ name }),
          ]);
          expect(writes).toBe(1);
          await expect.poll(onGuardEntry).toBe(false);
          const editSaved = direct.getByRole("button", {
            name: /Edit group.*Saved group/,
          });
          await editSaved.click();
          await direct.getByRole("textbox", { name: "Adults" }).fill("3");
          await guardedBack();
          await prompt.getByRole("button", { name: "Stay" }).click();
          await expect(
            direct.getByRole("textbox", { name: "Adults" }),
          ).toBeFocused();
          await direct.getByRole("button", { name: "Save group" }).click();
          await expect(direct.getByRole("dialog")).toHaveCount(0);
          await expect.poll(onGuardEntry).toBe(false);
          const [savedGroup] = await groups();
          expect(savedGroup).toMatchObject({
            name: "Saved group",
            adults: 3,
            version: 2,
          });
          expect(writes).toBe(1);
          await test.step("Discard after a conflict refreshes the group and totals", async () => {
            await editSaved.click();
            await direct.getByRole("textbox", { name: "Adults" }).fill("4");
            const latest = {
              name: savedGroup.name,
              adults: 10,
              children: 2,
              confirmed: true,
            };
            const update = await partner.request.patch(
              api + "/" + savedGroup.id,
              {
                headers,
                data: { ...latest, expectedVersion: savedGroup.version },
              },
            );
            expect(update.status()).toBe(200);
            await direct.getByRole("button", { name: "Save group" }).click();
            await expect(direct.getByRole("alert")).toContainText(
              "Adults 10 · Children 2 · Confirmed",
            );
            await guardedBack();
            await prompt.getByRole("button", { name: "Discard" }).click();
            await expect(direct.getByRole("dialog")).toHaveCount(0);
            await expect.poll(onGuardEntry).toBe(false);
            await expect(
              direct.getByRole("row", { name: /Saved group/ }),
            ).toHaveAccessibleName(/Saved group 10 2 Confirmed/);
            const totals = direct.locator(".guest-totals");
            await expect(totals).toContainText(
              /Confirmed\s*17\s*Adults 13 · Children 4/,
            );
            await expect(totals).toContainText(
              /Unconfirmed\s*0\s*Adults 0 · Children 0/,
            );
            expect((await groups())[0]).toMatchObject({
              ...latest,
              version: 3,
            });
          });
          await direct
            .getByRole("link", { name: "Dashboard", exact: true })
            .click();
          await direct.waitForURL(`**/weddings/${weddingId}/dashboard`);
          await direct.close();
        });
        await page.setViewportSize({ width: 360, height: 800 });
        await page.goto(path + "?locale=nl");
        const mobileGroup = page.getByRole("article").filter({ hasText: name });
        await expect(mobileGroup).toBeVisible();
        await mobileGroup
          .getByRole("button", { name: /Groep bewerken/ })
          .click();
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

type Directory = {
  base: string;
  page: Page;
  partner: BrowserContext;
  path: string;
  api: string;
};
async function withDirectory(
  browser: Browser,
  run: (directory: Directory) => Promise<void>,
) {
  test.skip(
    !process.env.DATABASE_MIGRATION_URL && !process.env.CI,
    "Requires disposable local PostgreSQL",
  );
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
        const [owner, partner] = contexts;
        const path = `/weddings/${weddingId}/guests`;
        const api = "/api/v1" + path;
        await run({ base, page: await owner.newPage(), partner, path, api });
      } finally {
        await close();
      }
    },
  );
}

test("a failed overlapping fixture leaves only the original wedding server available", async ({
  browser,
}) => {
  await withDirectory(browser, async (first) => {
    let secondBase = "";
    await expect(
      withDirectory(browser, async (second) => {
        secondBase = second.base;
        expect(second.base).not.toBe(first.base);
        expect((await second.partner.request.get(second.api)).status()).toBe(
          200,
        );
        expect((await second.partner.request.get(first.api)).status()).toBe(
          403,
        );
        throw new Error("Interrupted scenario");
      }),
    ).rejects.toThrow("Interrupted scenario");
    await expect(fetch(secondBase)).rejects.toThrow();
    expect((await first.partner.request.get(first.api)).status()).toBe(200);
  });
});

const initial = {
  name: "Synthetic household",
  adults: 2,
  children: 1,
  confirmed: false,
};

async function loseResponse(page: Page, url: string, method: "PATCH" | "POST") {
  await page.route(
    url,
    async (route) => {
      expect(route.request().method()).toBe(method);
      const response = await route.fetch();
      expect(response.status()).toBe(method === "PATCH" ? 200 : 201);
      await page.context().setOffline(true);
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Save group" }).click();
  await expect(page.getByRole("alert")).toContainText("Offline");
}

async function draftConfirmation({
  base,
  page,
  partner,
  path,
  api,
}: Directory) {
  const created = await partner.request.post(api, {
    headers: { origin: base },
    data: { ...initial, requestId: randomUUID() },
  });
  expect(created.status()).toBe(201);
  const url = api + "/" + (await created.json()).data.id;
  const saved = async () =>
    (await (await partner.request.get(url)).json()).data;
  await page.evaluate((url) => location.replace(url), base + path);
  await page.waitForURL(base + path);
  await page.getByRole("button", { name: /Edit group.*Synthetic/ }).click();
  const confirmed = page.getByRole("checkbox", { name: /whole group/ });
  await confirmed.check();
  return { url, saved, confirmed };
}

test("returning offline preserves a dirty editor and Back guard until the session is denied", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { base, page, partner, api } = directory;
    await draftConfirmation(directory);
    const field = page.getByRole("textbox", { name: "Group name" });
    await field.fill("Private draft");
    const focus = () =>
      page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.context().setOffline(true);
    await focus();
    await expect(field).toHaveValue("Private draft");
    const read = page.waitForResponse(
      (response) =>
        response.url() === base + api && response.request().method() === "GET",
    );
    await page.context().setOffline(false);
    expect((await read).status()).toBe(200);
    await expect(field).toHaveValue("Private draft");
    await page.goBack();
    await expect(
      page.getByRole("dialog", { name: "Unsaved changes" }),
    ).toBeVisible();

    // Even another authorized member cannot inherit this tab's drafts.
    await page.context().addCookies(await partner.cookies(base));
    await focus();
    await expect(page.getByText("These guests are unavailable.")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => !!history.state?.voworaUnsavedGuard))
      .toBe(false);
    expect(await page.content()).not.toContain("Private draft");
    expect(await page.content()).not.toContain(initial.name);
  });
});

async function interruptConfirmation(directory: Directory) {
  const { url, saved, confirmed } = await draftConfirmation(directory);
  await loseResponse(directory.page, url, "PATCH");
  expect(await saved()).toMatchObject({
    ...initial,
    confirmed: true,
    version: 2,
  });
  return { url, saved, confirmed };
}

test("a lost PATCH response requires review before saving a reversed confirmation", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { page } = directory;
    const { saved, confirmed } = await interruptConfirmation(directory);
    const adults = page.getByRole("textbox", { name: "Adults" });
    await confirmed.uncheck();
    await adults.fill("3");
    await page.context().setOffline(false);
    await expect(page.getByRole("alert")).toContainText(
      "Adults 2 · Children 1 · Confirmed",
    );
    await expect(confirmed).not.toBeChecked();
    await expect(adults).toHaveValue("3");
    expect(await saved()).toMatchObject({
      ...initial,
      confirmed: true,
      version: 2,
    });
    await page.getByRole("button", { name: "Save group" }).click();
    await expect(page.getByText("Group saved.")).toBeVisible();
    expect(await saved()).toMatchObject({
      ...initial,
      adults: 3,
      version: 3,
    });
    const totals = page.locator(".guest-totals");
    await expect(totals).toContainText(/Confirmed\s*0\s*Adults 0 · Children 0/);
    await expect(totals).toContainText(
      /Unconfirmed\s*4\s*Adults 3 · Children 1/,
    );
  });
});

test("reconnecting after a lost response protects a partner's reversal", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { base, page, partner } = directory;
    const { url, saved, confirmed } = await interruptConfirmation(directory);
    const reversal = await partner.request.patch(url, {
      headers: { origin: base },
      data: { ...initial, expectedVersion: 2 },
    });
    expect(reversal.status()).toBe(200);
    await page.context().setOffline(false);
    await expect(page.getByRole("alert")).toContainText(
      "Adults 2 · Children 1 · Unconfirmed",
    );
    await expect(confirmed).toBeChecked();
    expect(await saved()).toMatchObject({ ...initial, version: 3 });
    await page.getByRole("button", { name: "Save group" }).click();
    await expect(page.getByText("Group saved.")).toBeVisible();
    expect(await saved()).toMatchObject({
      ...initial,
      confirmed: true,
      version: 4,
    });
  });
});

test("a lost automatic retry keeps confirmation pending across a matching read", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { base, page, partner } = directory;
    const { url, saved, confirmed } = await draftConfirmation(directory);
    const adults = page.getByRole("textbox", { name: "Adults" });
    const children = page.getByRole("textbox", { name: "Children" });
    const save = page.getByRole("button", { name: "Save group" });
    await adults.fill("3");
    const update = await partner.request.patch(url, {
      headers: { origin: base },
      data: { ...initial, confirmed: true, expectedVersion: 1 },
    });
    expect(update.status()).toBe(200);
    // Let the first PATCH and its conflict read finish. Only lose the
    // response to the automatic retry against the partner's version.
    await page.route(
      url,
      async (route) => {
        const request = route.request();
        if (
          request.method() !== "PATCH" ||
          request.postDataJSON().expectedVersion !== 2
        )
          return route.continue();
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        await page.context().setOffline(true);
        await route.abort();
      },
      { times: 3 },
    );
    await save.click();
    await expect(page.getByRole("alert")).toContainText("Offline");
    expect(await saved()).toMatchObject({
      ...initial,
      adults: 3,
      confirmed: true,
      version: 3,
    });
    const reversal = await partner.request.patch(url, {
      headers: { origin: base },
      data: { ...initial, adults: 3, expectedVersion: 3 },
    });
    expect(reversal.status()).toBe(200);
    await children.fill("2");
    await page.context().setOffline(false);
    await expect(page.getByRole("alert")).toContainText(
      "Adults 3 · Children 1 · Unconfirmed",
    );
    await expect(confirmed).toBeChecked();
    await expect(adults).toHaveValue("3");
    await expect(children).toHaveValue("2");
    expect(await saved()).toMatchObject({ ...initial, adults: 3, version: 4 });
    await save.click();
    await expect(page.getByText("Group saved.")).toBeVisible();
    expect(await saved()).toMatchObject({
      ...initial,
      adults: 3,
      children: 2,
      confirmed: true,
      version: 5,
    });
    await expect(page.locator(".guest-totals")).toContainText(
      /Confirmed\s*5\s*Adults 3 · Children 2/,
    );
  });
});

for (const method of ["PATCH", "POST"] as const) {
  test(
    "discarding a lost " +
      method +
      " response refreshes totals without replaying the write",
    async ({ browser }) => {
      await withDirectory(browser, async (directory) => {
        const { base, page, path, api, partner } = directory;
        let writes = 0;
        page.on("request", (request) => {
          if (
            request.url().startsWith(base + api) &&
            ["PATCH", "POST"].includes(request.method())
          )
            writes++;
        });
        if (method === "PATCH") {
          await interruptConfirmation(directory);
          await page.goBack();
          await page
            .getByRole("dialog", { name: "Unsaved changes" })
            .getByRole("button", { name: "Discard" })
            .click();
        } else {
          await page.goto(path);
          await page.getByRole("button", { name: "Add group" }).click();
          await page
            .getByRole("textbox", { name: "Group name" })
            .fill(initial.name);
          await page.getByRole("textbox", { name: "Adults" }).fill("2");
          await page.getByRole("textbox", { name: "Children" }).fill("1");
          await page.getByRole("checkbox").check();
          await loseResponse(page, api, "POST");
          await page.getByRole("button", { name: "Cancel" }).click();
          await page.getByRole("button", { name: "Discard" }).click();
        }
        await expect(page.getByRole("dialog")).toHaveCount(0);
        const totals = page.locator(".guest-totals");
        await expect(totals).toHaveCount(0);
        await page.context().setOffline(false);
        await expect(totals).toContainText(
          /Confirmed\s*3\s*Adults 2 · Children 1/,
        );
        await expect(totals).toContainText(
          /Unconfirmed\s*0\s*Adults 0 · Children 0/,
        );
        await expect(
          page.getByRole("row", { name: /Synthetic/ }),
        ).toHaveAccessibleName(/Synthetic household 2 1 Confirmed/);
        expect(writes).toBe(1);
        expect(
          (await (await partner.request.get(api)).json()).data.items,
        ).toMatchObject([
          { ...initial, confirmed: true, version: method === "PATCH" ? 2 : 1 },
        ]);
      });
    },
  );
}

test("mobile event parts, individual labels, hidden filters and guided removal", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  await withDirectory(browser, async ({ base, page, api, path, partner }) => {
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    const manage = () => button("Manage labels").click();
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(path);
    await manage();
    await button("Add label · Event Attendance").click();
    await page.getByLabel("Label name").fill("Brunch");
    await button("Save").click();
    await expect(page.getByText("Labels updated.")).toBeVisible();
    await manage();
    await button("Move earlier · Brunch").click();
    await button("Add group").click();
    await page.getByRole("textbox", { name: "Group name" }).fill("Household");
    await page.getByRole("textbox", { name: "Adults" }).fill("2");
    await page.getByRole("textbox", { name: "Children" }).fill("0");
    await page.getByText("Attendance, labels and people").click();
    const dialog = page.getByRole("dialog");
    const parts = dialog.getByRole("group", {
      name: "Event Attendance",
      exact: true,
    });
    const choices = parts.getByRole("checkbox");
    await expect(choices).toHaveCount(5);
    await expect(choices.nth(3)).toHaveAccessibleName(/Brunch/);
    for (const choice of await choices.all()) await choice.check();
    await expect(parts.getByText("Full event")).toBeVisible();
    await button("Add adult").click();
    await button("Add adult").click();
    const first = dialog.getByRole("group", { name: "Adult 1", exact: true });
    const second = dialog.getByRole("group", { name: "Adult 2", exact: true });
    await second.getByRole("checkbox", { name: /Vegan/ }).check();
    await first.getByRole("button", { name: "Remove person" }).click();
    await expect(second.getByRole("checkbox", { name: /Vegan/ })).toBeChecked();
    await second.getByRole("textbox").fill("Synthetic guest");
    const vegan = dialog.getByRole("spinbutton", { name: /Vegan/ });
    await expect(vegan).toHaveValue("1");
    await vegan.fill("3");
    await button("Save group").click();
    await expect(page.getByRole("alert")).toContainText("cannot exceed");
    await vegan.fill("2");
    await dialog.getByRole("spinbutton", { name: /Vegetarian/ }).fill("2");
    await button("Save group").click();
    const row = page.getByRole("article").filter({ hasText: "Household" });
    await expect(row).toContainText("Full event");
    await expect(row).toContainText("Synthetic guest");
    await manage();
    await button("Hide · Vegan").click();
    await expect(row).toContainText("Vegan");
    await page.getByText("Filter by label").click();
    const hidden = page.getByRole("group", { name: "Hidden labels" });
    await hidden.getByRole("checkbox", { name: /Vegan/ }).check();
    await expect(row.locator("mark")).toHaveText("Synthetic guest");
    expect(page.url()).not.toContain("vegan");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await button("Clear filters").click();
    await button("Add group").click();
    await dialog.getByText("Attendance, labels and people").click();
    await expect(dialog.getByRole("spinbutton", { name: /Vegan/ })).toHaveCount(
      0,
    );
    await button("Cancel").click();
    await manage();
    await button("Delete label · Brunch").click();
    await expect(dialog).toContainText("Synthetic guest");
    await expect(button("Confirm deletion")).toBeDisabled();
    await dialog.getByRole("checkbox", { name: /Ceremony/ }).check();
    await expect(button("Confirm deletion")).toBeEnabled();
    const data = (await (await partner.request.get(api)).json()).data;
    const [group] = data.items;
    expect(group.details.people[0]).toMatchObject({
      name: "Synthetic guest",
      number: 2,
      labels: ["vegan"],
    });
    expect(
      (
        await partner.request.patch(api + "/" + group.id, {
          headers: { origin: base },
          data: {
            name: "Changed",
            adults: 2,
            children: 0,
            expectedVersion: group.version,
            confirmed: true,
          },
        })
      ).status(),
    ).toBe(200);
    await button("Confirm deletion").click();
    await expect(page.getByRole("alert")).toContainText("changed");
    await expect(button("Confirm deletion")).toHaveCount(0);
    await button("Delete label · Brunch").click();
    await expect(dialog).toContainText("Changed");
    await dialog.getByRole("checkbox", { name: /Dinner/ }).check();
    await button("Confirm deletion").click();
    await expect(
      page.getByRole("article").filter({ hasText: "Changed" }),
    ).toContainText("Full event");
    const result = (await (await partner.request.get(api)).json()).data;
    expect(result.items[0].details.labels).toHaveLength(4);
    expect(JSON.stringify(result.catalog)).not.toContain("Brunch");
  });
});

function partnerLabels({ base, api, partner }: Directory) {
  const read = async () => (await (await partner.request.get(api)).json()).data;
  const change = async (expectedVersion: number, change: object) => {
    const result = await partner.request.post(api + "/labels", {
      headers: { origin: base },
      data: { expectedVersion, change },
    });
    expect(result.status()).toBe(200);
    return (await result.json()).data;
  };
  return { read, change };
}
test("a concurrent new allergy and person survive an attendance save", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { base, page, partner } = directory;
    const { read, change } = partnerLabels(directory);
    const { url, saved, confirmed } = await draftConfirmation(directory);
    await confirmed.uncheck();
    await page.getByText("Attendance, labels and people").click();
    await page.getByRole("checkbox", { name: /Dinner/ }).check();
    await change(0, {
      action: "create",
      type: "dietary",
      name: "New peanut allergy",
    });
    const { id } = (await read()).catalog.labels.at(-1);
    const person = {
      id: randomUUID(),
      number: 1,
      age: "adult",
      name: "Synthetic adult",
      labels: [id],
    };
    const details = {
      labels: [],
      dietary: [{ id, count: 1 }],
      people: [person],
    };
    const response = await partner.request.patch(url, {
      headers: { origin: base },
      data: { ...initial, details, expectedVersion: 1, catalogVersion: 1 },
    });
    expect(response.status()).toBe(200);
    await page.getByRole("button", { name: "Save group" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("rowheader")).toContainText(
      "New peanut allergy × 1",
    );
    expect(await saved()).toMatchObject({
      version: 3,
      details: { ...details, labels: ["dinner"] },
    });
  });
});

test("renaming a dietary label blocks stale writes including guarded Back until explicit review", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { page } = directory;
    const { read, change } = partnerLabels(directory);
    await change(0, { action: "create", type: "dietary", name: "Nut allergy" });
    const { id } = (await read()).catalog.labels.at(-1);
    const { saved } = await draftConfirmation(directory);
    await page.getByText("Attendance, labels and people").click();
    await page.getByRole("spinbutton", { name: /Nut allergy/ }).fill("2");
    await change(1, { action: "rename", id, name: "Shellfish" });
    const save = page.getByRole("button", { name: "Save group" });
    await save.click();
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("Nut allergy × 2");
    await expect(alert).toContainText("Shellfish × 2");
    await expect(save).toBeDisabled();
    await page.goBack();
    const guard = page.getByRole("dialog", { name: "Unsaved changes" });
    await guard.getByRole("button", { name: "Save", exact: true }).click();
    await expect(guard).toHaveCount(0);
    await expect(alert).toBeFocused();
    expect((await saved()).version).toBe(1);
    await page.getByRole("button", { name: "Accept proposed changes" }).click();
    await page.getByRole("spinbutton", { name: /Shellfish/ }).fill("1");
    await save.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await saved()).toMatchObject({
      version: 2,
      details: { dietary: [{ id, count: 1 }] },
    });
  });
});

test("partial numeric input never clears a saved diet through Save, Back or reconnect", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { page } = directory;
    const { saved } = await draftConfirmation(directory);
    const details = page.getByText("Attendance, labels and people");
    await details.click();
    const vegan = page.getByRole("spinbutton", { name: /Vegan/ });
    const save = page.getByRole("button", { name: "Save group" });
    await vegan.fill("1");
    await save.click();
    await page.getByRole("button", { name: /Edit group.*Synthetic/ }).click();
    await details.click();
    await expect(vegan).toHaveValue("1");
    let writes = 0;
    page.on("request", (r) => {
      if (r.method() === "PATCH") writes++;
    });
    await vegan.press("End");
    await vegan.press("e");
    expect(
      await vegan.evaluate((el: HTMLInputElement) => el.validity.badInput),
    ).toBe(true);
    await save.click();
    await expect(vegan).toBeFocused();
    await expect(vegan).toHaveAccessibleDescription(/whole number/);
    await page.goBack();
    const guard = page.getByRole("dialog", { name: "Unsaved changes" });
    await guard.getByRole("button", { name: "Save", exact: true }).click();
    await expect(guard).toHaveCount(0);
    await expect(vegan).toBeFocused();
    expect(writes).toBe(0);
    await vegan.fill("1");
    await page.context().setOffline(true);
    await save.click();
    await expect(page.getByRole("alert")).toContainText("Offline");
    await vegan.press("End");
    await vegan.press("e");
    const attempts = writes;
    await page.context().setOffline(false);
    await expect(vegan).toHaveAccessibleDescription(/whole number/);
    await expect(page.getByRole("alert")).toContainText("cannot exceed");
    expect(writes).toBe(attempts);
    expect(await saved()).toMatchObject({
      version: 2,
      details: { dietary: [{ id: "vegan", count: 1 }] },
    });
    await vegan.fill("0");
    await save.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect((await saved()).details.dietary).toEqual([]);
  });
});

test("a manager draft survives concurrent creates and compares overlapping renames", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { page, path } = directory;
    const { read, change } = partnerLabels(directory);
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    await page.goto(path);
    await button("Manage labels").click();
    await button("Add label · Event Attendance").click();
    const name = page.getByLabel("Label name");
    await name.fill("  ");
    await button("Save").click();
    await expect(name).toHaveAccessibleDescription(/Enter a name/);
    await name.fill("Late Party");
    await change(0, { action: "create", type: "general", name: "Relatives" });
    await button("Save").click();
    await expect(page.getByRole("alert")).toContainText("changed");
    await expect(name).toHaveValue("Late Party");
    await button("Save").click();
    await button("Manage labels").click();
    await expect(button("Rename · Relatives")).toBeVisible();
    await button("Rename · Late Party").click();
    await name.fill("Sunset");
    const { id } = (await read()).catalog.labels.at(-1);
    await change(2, { action: "rename", id, name: "Sunrise" });
    await button("Save").click();
    await expect(button("Save")).toBeDisabled();
    await expect(page.getByRole("dialog")).toContainText("Sunrise");
    await expect(name).toHaveValue("Sunset");
    expect((await read()).catalog.version).toBe(3);
    await button("Accept proposed changes").click();
    await button("Save").click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect((await read()).catalog.labels.at(-1)).toMatchObject({
      id,
      name: "Sunset",
    });
  });
});

test("partner hiding and deleting labels cannot leave stale assignments on a new group", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { page, path } = directory;
    const { read, change } = partnerLabels(directory);
    await change(0, { action: "create", type: "general", name: "Team" });
    const { id } = (await read()).catalog.labels.at(-1);
    await page.goto(path);
    await page.getByRole("button", { name: "Add group" }).click();
    for (const [name, value] of [
      ["Group name", "Draft"],
      ["Adults", "2"],
      ["Children", "0"],
    ]) {
      await page.getByRole("textbox", { name }).fill(value);
    }
    await page.getByText("Attendance, labels and people").click();
    await page.getByRole("checkbox", { name: /Team/ }).check();
    await page.getByRole("checkbox", { name: /Dinner/ }).check();
    await page.getByRole("spinbutton", { name: /Vegan/ }).fill("1");
    await change(1, { action: "hide", id: "vegan", hidden: true });
    const { removal } = await change(2, { action: "preview", id });
    await change(2, {
      action: "delete",
      id,
      preview: removal.preview,
      confirmed: true,
      replacements: [],
    });
    const save = page.getByRole("button", { name: "Save group" });
    await save.click();
    await expect(save).toBeDisabled();
    await expect(page.getByRole("alert")).toContainText("Team");
    await expect(page.getByRole("alert")).toContainText("Vegan × 1");
    await expect(page.getByRole("checkbox", { name: /Team/ })).toHaveCount(0);
    await expect(page.getByRole("spinbutton", { name: /Vegan/ })).toHaveCount(
      0,
    );
    expect((await read()).items).toHaveLength(0);
    await page.getByRole("button", { name: "Accept proposed changes" }).click();
    await save.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect((await read()).items[0].details).toEqual({
      labels: ["dinner"],
      people: [],
      dietary: [],
    });
  });
});

test("every removal preview matches the saved group, quantities and people", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { base, page, partner, api, path } = directory;
    const { read, change } = partnerLabels(directory);
    await change(0, { action: "create", type: "attendance", name: "Brunch" });
    await change(1, { action: "create", type: "dietary", name: "Nut allergy" });
    await change(2, { action: "create", type: "general", name: "Relatives" });
    const [brunch, allergy, relatives] = (await read()).catalog.labels.slice(
      -3,
    );
    const person = {
      id: randomUUID(),
      number: 1,
      age: "adult",
      name: "Synthetic adult",
      labels: [allergy.id, relatives.id, "vegan"],
    };
    const details = {
      labels: ["ceremony", "reception", "dance", brunch.id, relatives.id],
      dietary: [
        { id: allergy.id, count: 2 },
        { id: "vegan", count: 1 },
      ],
      people: [person],
    };
    const created = await partner.request.post(api, {
      headers: { origin: base },
      data: { ...initial, details, catalogVersion: 3, requestId: randomUUID() },
    });
    expect(created.status()).toBe(201);
    await page.goto(path);
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    const row = page.getByRole("rowheader").locator(".guest-summary");
    const preview = page.getByRole("dialog").locator(".guest-summary");
    await expect(row).not.toContainText("Full event");
    await expect(row).toContainText("Nut allergy × 2");
    for (const label of [brunch, allergy, relatives]) {
      await expect(row).toContainText(label.name);
      await button("Manage labels").click();
      await button("Delete label · " + label.name).click();
      await expect(preview).toContainText("Synthetic adult");
      await expect(preview).not.toContainText("Unknown label");
      await expect(preview).not.toContainText(label.name);
      await expect(preview).not.toContainText(label.id);
      if (label.type === "attendance") {
        await expect(preview).not.toContainText("Full event");
        await expect(preview).not.toContainText("Dinner");
        await page.getByRole("checkbox", { name: /Dinner/ }).check();
        await expect(preview).toContainText("Dinner");
      }
      await expect(preview).toContainText("Full event");
      await expect(preview).toContainText("Vegan × 1");
      const projected = await preview.textContent();
      await button("Confirm deletion").click();
      await expect(row).toHaveText(projected!);
      const saved = (await read()).items[0].details;
      expect(JSON.stringify(saved)).not.toContain(label.id);
    }
    expect((await read()).items[0].details).toEqual({
      labels: ["ceremony", "reception", "dance", "dinner"],
      dietary: [{ id: "vegan", count: 1 }],
      people: [{ ...person, labels: ["vegan"] }],
    });
  });
});

test("grant and revoke require current event part review and explicit confirmation", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { base, page, path, partner, api } = directory;
    const { read, change } = partnerLabels(directory);
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    const toggle = page.getByRole("checkbox", { name: /Allow planners/ });
    const dialog = page.getByRole("dialog");
    const writes: unknown[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/guests/labels") && r.method() === "POST")
        writes.push(r.postDataJSON());
    });
    await change(0, { action: "create", type: "attendance", name: "Brunch" });
    await page.goto(path);
    for (const enabled of [true, false]) {
      const title = enabled ? "Grant planner access" : "Revoke planner access";
      const before = (await read()).catalog;
      expect(before.plannerManagement).toBe(!enabled);
      const unconfirmed = await partner.request.post(api + "/labels", {
        headers: { origin: base },
        data: {
          expectedVersion: before.version,
          change: { action: "grant", enabled },
        },
      });
      expect(unconfirmed.status()).toBe(400);
      await button("Manage labels").click();
      const count = writes.length;
      await toggle.click();
      await expect(dialog).toHaveAccessibleName(title);
      await expect(dialog).toHaveAccessibleDescription(
        enabled
          ? /will be able to create, rename and delete/
          : /will lose permission to create, rename and delete/,
      );
      await expect(dialog).toContainText("Dinner");
      await expect(dialog).toContainText("Brunch");
      await button("Cancel").click();
      await expect(toggle).toBeChecked({ checked: !enabled });
      expect(writes).toHaveLength(count);
      expect((await read()).catalog).toEqual(before);
      await toggle.click();
      if (!enabled) {
        await change(before.version, {
          action: "create",
          type: "attendance",
          name: "Tea",
        });
        await button(title).click();
        await expect(page.getByRole("alert")).toContainText("changed");
        await expect(button(title)).toHaveCount(0);
        await expect(toggle).toBeChecked();
        expect((await read()).catalog.plannerManagement).toBe(true);
        await toggle.click();
        await expect(dialog).toContainText("Tea");
      }
      const expectedVersion = (await read()).catalog.version;
      await button(title).click();
      await expect(dialog).toHaveCount(0);
      expect(writes.at(-1)).toEqual({
        expectedVersion,
        change: { action: "grant", enabled, confirmed: true },
      });
      expect((await read()).catalog).toMatchObject({
        plannerManagement: enabled,
        version: expectedVersion + 1,
      });
    }
  });
});

test("arrow and drag reorder offer undo tied to the saved catalog version", async ({
  browser,
}) => {
  await withDirectory(browser, async (directory) => {
    const { page, path } = directory;
    const { read, change } = partnerLabels(directory);
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    const undo = button("Undo reorder");
    const original = ["ceremony", "reception", "dinner", "dance"];
    const check = async (parts: string[], version: number) => {
      const { catalog } = await read();
      expect(catalog.version).toBe(version);
      expect(
        catalog.labels.slice(0, 4).map((l: { id: string }) => l.id),
      ).toEqual(parts);
    };
    await page.goto(path);
    await button("Manage labels").click();
    await button("Move earlier · Dinner").click();
    await expect(undo).toBeEnabled();
    await check(["ceremony", "dinner", "reception", "dance"], 1);
    await undo.click();
    await expect(
      page.getByText("Previous event order restored."),
    ).toBeVisible();
    await expect(undo).toHaveCount(0);
    await check(original, 2);
    await button("Manage labels").click();
    const part = (name: string) =>
      page
        .getByRole("listitem")
        .filter({ has: button("Move earlier · " + name) });
    await part("Dance Party").dragTo(part("Ceremony"));
    await expect(undo).toBeEnabled();
    await check(["dance", "ceremony", "reception", "dinner"], 3);
    const concurrent = ["dinner", "reception", "dance", "ceremony"];
    await change(3, { action: "order", parts: concurrent });
    await undo.click();
    await expect(
      page.locator(".guest-directory").getByRole("alert"),
    ).toContainText("can no longer be restored");
    await expect(undo).toHaveCount(0);
    await check(concurrent, 4);
  });
});

for (const [leave, decision] of [
  ["Close", "Stay"],
  ["Escape", "Discard"],
  ["Back", "Discard"],
  ["Back", "Stay"],
] as const) {
  test(`offline revoke requires a decision on ${leave} then respects ${decision}`, async ({
    browser,
  }) => {
    await withDirectory(browser, async (directory) => {
      const { base, page, path } = directory;
      const { read, change } = partnerLabels(directory);
      const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
      const grant = { action: "grant", enabled: true, confirmed: true };
      await change(0, grant);
      // Enter directly so Back/Discard stays on the directory for inspection.
      await page.evaluate((url) => location.replace(url), base + path);
      await page.waitForURL(base + path);
      expect(await page.evaluate(() => history.length)).toBe(1);
      await button("Manage labels").click();
      await page.getByRole("checkbox", { name: /Allow planners/ }).click();
      await page.context().setOffline(true);
      await button("Revoke planner access").click();
      await expect(page.getByRole("alert")).toContainText("Offline");
      const retries: unknown[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/guests/labels"))
          retries.push(request.postDataJSON());
      });
      if (leave === "Back") {
        await expect
          .poll(() => page.evaluate(() => history.state?.voworaUnsavedGuard))
          .toEqual(expect.any(String));
        await page.goBack();
      } else if (leave === "Escape") await page.keyboard.press("Escape");
      else await button("Close").click();
      await expect(button("Stay")).toBeVisible();
      if (leave === "Back") await expect(button("Stay")).toBeFocused();
      await expect(button("Save")).toHaveCount(0);
      await expect(page.getByText(/Discard the pending change/)).toBeVisible();

      // A reconnect must not decide for the user while the prompt is open.
      const stale = leave === "Back" && decision === "Stay";
      if (stale) {
        await change(1, { action: "create", type: "attendance", name: "Tea" });
      } else if (leave !== "Escape") {
        await page.context().setOffline(false);
        await page.waitForFunction(() => navigator.onLine);
      }
      expect((await read()).catalog.plannerManagement).toBe(true);
      expect(retries).toHaveLength(0);
      await button(decision).click();
      if (decision === "Stay") {
        if (stale) {
          await expect(page.getByRole("alert")).toContainText("Offline");
          await page.context().setOffline(false);
          await expect(page.getByRole("alert")).toContainText("changed");
          await expect(button("Revoke planner access")).toHaveCount(0);
          await expect(page.getByRole("dialog")).toContainText("Tea");
          await button("Close").click();
        }
        await expect(page.getByRole("dialog")).toHaveCount(0);
        expect(retries).toEqual([
          { expectedVersion: 1, change: { ...grant, enabled: false } },
        ]);
        expect((await read()).catalog).toMatchObject({
          plannerManagement: stale,
          version: 2,
        });
      } else {
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await page.context().setOffline(false);
        await expect(button("Manage labels")).toBeEnabled();
        expect((await read()).catalog).toMatchObject({
          plannerManagement: true,
          version: 1,
        });
        expect(retries).toHaveLength(0);
      }
      await expect
        .poll(() => page.evaluate(() => !!history.state?.voworaUnsavedGuard))
        .toBe(false);
    });
  });
}

test("Back after accepting a dirty reload returns to the current draft and its field", async ({
  browser,
}) => {
  await withDirectory(browser, async ({ page, path }) => {
    await page.goto(path);
    const add = page.getByRole("button", { name: "Add group" });
    const children = page.getByRole("textbox", { name: "Children" });
    const marker = () => page.evaluate(() => history.state?.voworaUnsavedGuard);
    await add.click();
    await children.fill("1");
    await expect.poll(marker).toEqual(expect.any(String));
    const before = await marker();
    const dialog = page.waitForEvent("dialog");
    const reload = page.reload();
    const confirm = await dialog;
    expect(confirm.type()).toBe("beforeunload");
    await confirm.accept();
    await reload;
    await add.click();
    await children.fill("2");
    await expect(children).toBeFocused();
    await expect
      .poll(async () => {
        const value = await marker();
        return typeof value === "string" && value !== before;
      })
      .toBe(true);
    const current = await marker();
    await page.goBack();
    const stay = page.getByRole("button", { name: "Stay" });
    await expect(stay).toBeVisible();
    await stay.click();
    await expect(children).toBeFocused();
    await expect(children).toHaveValue("2");
    expect(current).not.toEqual(before);
    expect(await marker()).toBe(current);
  });
});

test("mobile keyboard focus survives private filter and export checks unless the member moves it", async ({
  browser,
}) => {
  await withDirectory(browser, async ({ base, page, path, api }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(path);
    const recheck = async () => {
      const read = page.waitForResponse(base + api);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      expect((await read).status()).toBe(200);
      await expect(page.locator(".guest-totals")).toBeVisible();
    };
    const confirmation = page.getByRole("combobox", { name: "Confirmation" });
    const vegan = page.getByRole("checkbox", { name: /Vegan/ });
    await page.getByText("Filter by label").click();
    for (const control of [confirmation, vegan]) {
      await control.focus();
      await recheck();
      await expect(control).toBeFocused();
    }
    await page.getByRole("button", { name: "Export preview" }).click();
    const dialog = page.getByRole("dialog");
    const format = dialog.getByRole("combobox", { name: "File format" });
    const capacity = dialog.getByRole("checkbox", { name: /capacity/ });
    const check = dialog.getByRole("button", { name: "Check selection" });
    await dialog.getByText("Filter by label").click();
    await format.selectOption("xlsx");
    await capacity.check();
    await confirmation.selectOption("true");
    await vegan.check();
    for (const control of [format, capacity, confirmation, vegan, check]) {
      await control.focus();
      await recheck();
      await expect(control).toBeFocused();
    }
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("status")).toHaveText("Matching groups · 0");
    await expect(check).toBeFocused();
    await page.keyboard.press("Tab");
    const close = dialog.getByRole("button", { name: "Close" });
    await expect(close).toBeFocused();

    await vegan.focus();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      base + api,
      async (route) => {
        await held;
        await route.continue();
      },
      { times: 1 },
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    try {
      await expect(check).toBeDisabled();
      await expect(vegan).toHaveCount(0);
      await expect(confirmation).toHaveValue("");
      await expect(format).toHaveValue("pdf");
      await expect(capacity).not.toBeChecked();
      await close.focus();
    } finally {
      release();
    }
    await expect(vegan).toBeChecked();
    await expect(close).toBeFocused();
    await expect(confirmation).toHaveValue("true");
    await expect(format).toHaveValue("xlsx");
    await expect(capacity).toBeChecked();
  });
});

test("mobile rechecks refresh details, invalidate export counts and preserve directory context", async ({
  browser,
}) => {
  await withDirectory(browser, async ({ base, page, partner, path, api }) => {
    const headers = { origin: base };
    const created = await partner.request.post(api, {
      headers,
      data: { ...initial, requestId: randomUUID() },
    });
    expect(created.status()).toBe(201);
    const url = api + "/" + (await created.json()).data.id;
    const update = async (
      version: number,
      adults: number,
      confirmed: boolean,
    ) => {
      const response = await partner.request.patch(url, {
        headers,
        data: { ...initial, adults, confirmed, expectedVersion: version },
      });
      expect(response.status()).toBe(200);
    };
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(path);
    const dialog = page.getByRole("dialog");
    const detail = page.getByRole("button", { name: /View details Synthetic/ });
    const focus = async () => {
      const read = page.waitForResponse((response) =>
        [base + api, base + api + "/filter"].includes(response.url()),
      );
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      expect((await read).status()).toBe(200);
    };

    await detail.click();
    await expect(dialog).toContainText("Unconfirmed · Adults 2 · Children 1");
    await update(1, 8, true);
    await focus();
    await expect(dialog).toContainText("Confirmed · Adults 8 · Children 1");
    await page.keyboard.press("Escape");
    await expect(detail).toBeFocused();
    await expect(page.locator(".guest-totals")).toContainText(/Confirmed\s*9/);

    const search = page.getByRole("searchbox");
    await search.fill("Synthetic");
    await expect(detail).toBeVisible();
    await page.getByText("Totals by event and dietary requirement").click();
    await page.getByText("Filter by label").click();
    await search.focus();
    await focus();
    await expect(detail).toBeVisible();
    await expect(search).toHaveValue("Synthetic");
    await expect(search).toBeFocused();
    await expect(page.locator(".guest-categories").first()).toBeVisible();
    await expect(page.locator(".guest-filter[open]")).toBeVisible();

    await page
      .getByRole("combobox", { name: "Confirmation" })
      .selectOption("true");
    await detail.click();
    await expect(dialog).toContainText("Confirmed · Adults 8");
    await update(2, 4, false);
    await focus();
    await expect(dialog).toContainText("Unconfirmed · Adults 4 · Children 1");
    await page.keyboard.press("Escape");
    await expect(
      page.getByText("No groups match these filters."),
    ).toBeVisible();

    await page.getByRole("button", { name: "Export preview" }).click();
    const status = dialog.getByRole("combobox", { name: "Confirmation" });
    const format = dialog.getByRole("combobox", { name: "File format" });
    await status.selectOption("false");
    await format.selectOption("xlsx");
    const previewSearch = dialog.getByRole("searchbox");
    await dialog.getByText("Filter by label").click();
    await previewSearch.fill("household");
    await focus();
    await expect(previewSearch).toHaveValue("household");
    await expect(previewSearch).toBeFocused();
    await expect(dialog.locator(".guest-filter[open]")).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(status).toBeFocused();
    const check = dialog.getByRole("button", { name: "Check selection" });
    await check.click();
    await expect(dialog.getByRole("status")).toHaveText("Matching groups · 1");
    await update(3, 5, true);
    await focus();
    await expect(check).toBeEnabled();
    await expect(dialog.getByRole("status")).toHaveCount(0);
    await expect(status).toHaveValue("false");
    await expect(format).toHaveValue("xlsx");
    await expect(previewSearch).toHaveValue("household");
    await expect(dialog.locator(".guest-filter[open]")).toBeVisible();
    await check.click();
    await expect(dialog.getByRole("status")).toHaveText("Matching groups · 0");
  });
});

test("mobile name search, combined filters, private cursors, detail focus and per-export preview", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  await withDirectory(browser, async ({ base, page, partner, path, api }) => {
    const headers = { origin: base };
    const details = {
      labels: ["dinner", "ceremony"],
      dietary: [
        { id: "vegan", count: 2 },
        { id: "vegetarian", count: 3 },
      ],
      people: [
        {
          id: randomUUID(),
          age: "adult",
          number: 1,
          name: "Match guest",
          labels: ["vegan"],
        },
      ],
    };
    for (const [name, confirmed] of [
      ["Alpha", true],
      ["Beta", false],
      ["Match group", true],
    ] as const) {
      const response = await partner.request.post(api, {
        headers,
        data: {
          ...initial,
          name,
          confirmed,
          requestId: randomUUID(),
          catalogVersion: 0,
          details,
        },
      });
      expect(response.status()).toBe(201);
    }
    const filters = {
      search: "match",
      confirmed: true,
      labels: ["vegan", "dinner"],
    };
    const first = await partner.request.post(api + "/filter?limit=1", {
      headers,
      data: filters,
    });
    expect(first.headers()["cache-control"]).toContain("no-store");
    const { data } = await first.json();
    expect(data.matchingGroups).toBe(2);
    expect(data.items[0].name).toBe("Alpha");
    const cursor = data.nextCursor;
    expect(
      Buffer.from(cursor.split(".")[0], "base64url").toString(),
    ).not.toMatch(/match|vegan|dinner|guest/i);
    const next = api + "/filter?limit=1&cursor=" + encodeURIComponent(cursor);
    for (const patch of [
      { search: "Match guest" },
      { confirmed: false },
      { labels: [] },
    ]) {
      expect(
        (
          await partner.request.post(next, {
            headers,
            data: { ...filters, ...patch },
          })
        ).status(),
      ).toBe(400);
    }
    expect(
      (
        await (
          await partner.request.post(next, { headers, data: filters })
        ).json()
      ).data.items[0].name,
    ).toBe("Match group");
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(path);
    const search = page.getByRole("searchbox");
    await search.pressSequentially("mAtCh");
    await expect(page.getByText("Matching groups · 3")).toBeVisible();
    await expect(search).toBeFocused();
    await page
      .getByRole("combobox", { name: "Confirmation" })
      .selectOption("true");
    await page.getByText("Filter by label").click();
    await page.getByRole("checkbox", { name: /Vegan/ }).check();
    await page.getByRole("checkbox", { name: /Dinner/ }).check();
    await expect(page.getByText("Matching groups · 2")).toBeVisible();
    await expect(page.getByRole("article")).toHaveCount(2);
    await expect(page.getByRole("article").first().locator("mark")).toHaveText(
      "Match guest",
    );
    await page.getByText("Totals by event and dietary requirement").click();
    const counts = page.locator(".guest-categories");
    await expect(counts.first()).toContainText(
      /Dinner[\s\S]*Confirmed 6 · Adults 4 · Children 2[\s\S]*Unconfirmed 3/,
    );
    await expect(counts.last()).toContainText(
      /Vegan[\s\S]*All listed 6[\s\S]*Vegetarian[\s\S]*All listed 9/,
    );
    await expect(page.locator(".guest-totals")).toContainText(/All listed\s*9/);
    const detail = page.getByRole("button", { name: /View details Alpha/ });
    await detail.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName("Alpha");
    await expect(dialog.locator("mark")).toHaveText("Match guest");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(detail).toBeFocused();
    await expect(search).toHaveValue("mAtCh");
    const preview = page.getByRole("button", { name: "Export preview" });
    await preview.click();
    await expect(dialog.getByRole("searchbox")).toHaveValue("mAtCh");
    await expect(
      dialog.getByRole("combobox", { name: "Confirmation" }),
    ).toHaveValue("true");
    await dialog
      .getByRole("combobox", { name: "File format" })
      .selectOption("xlsx");
    await dialog.getByRole("checkbox", { name: /capacity/ }).check();
    const pending = page.waitForRequest((r) =>
      r.url().endsWith("/export-preview"),
    );
    const check = dialog.getByRole("button", { name: "Check selection" });
    await check.click();
    expect((await pending).postDataJSON()).toEqual({
      format: "xlsx",
      includeCapacity: true,
      catalogVersion: 0,
      filters: { ...filters, search: "mAtCh" },
    });
    await expect(dialog.getByRole("status")).toHaveText("Matching groups · 2");
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await dialog
      .getByRole("button", { name: "Clear filters", exact: true })
      .click();
    await expect(dialog.getByRole("status")).toHaveCount(0);
    await check.click();
    await expect(dialog.getByRole("status")).toHaveText("Matching groups · 3");
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(preview).toBeFocused();
    await expect(search).toHaveValue("mAtCh");
    await expect(page.getByRole("article")).toHaveCount(2);
    await preview.click();
    await expect(
      dialog.getByRole("combobox", { name: "File format" }),
    ).toHaveValue("pdf");
    await expect(
      dialog.getByRole("checkbox", { name: /capacity/ }),
    ).not.toBeChecked();
    const changed = await partner.request.post(api + "/labels", {
      headers,
      data: {
        expectedVersion: 0,
        change: { action: "hide", id: "vegan", hidden: true },
      },
    });
    expect(changed.ok()).toBe(true);
    await check.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(/Access or labels changed/)).toBeVisible();
    await expect(page.getByRole("article")).toHaveCount(2);
    await search.fill("missing");
    await expect(
      page.getByText("No groups match these filters."),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Clear filters", exact: true })
      .click();
    await expect(search).toBeFocused();
    await expect(page.getByRole("article")).toHaveCount(3);
    expect(page.url()).not.toMatch(/match|vegan|dinner|missing/i);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
});
