import { createHmac, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import {
  createUuidV7,
  user,
  session,
  weddings,
  weddingMemberships,
} from "@vowora/database";
import {
  createTestDatabase,
  parseTestMigrationConfig,
  withIsolatedTestSchema,
} from "@vowora/database/testing";

const base = "http://127.0.0.1:3104";
const secret = "synthetic-auth-secret-for-contact-browser-fixture";
test("workspace contact screens enforce current record access on navigation, search and reload", async ({
  browser,
}) => {
  test.skip(
    !process.env.DATABASE_MIGRATION_URL && !process.env.CI,
    "Requires disposable local PostgreSQL with password authentication",
  );
  test.setTimeout(120_000);
  const config = parseTestMigrationConfig(process.env);
  if (new URL(config.connectionString).hostname !== "127.0.0.1")
    throw new Error("Requires disposable loopback PostgreSQL");
  await withIsolatedTestSchema(
    config,
    randomUUID(),
    async ({ client, schemaName }) => {
      const db = createTestDatabase(client);
      const weddingId = createUuidV7(),
        foreignWeddingId = createUuidV7();
      const identities = [
        "owner",
        "partner",
        "helper",
        "coordinator",
        "foreign",
      ].map((role) => ({
        role,
        id: createUuidV7(),
        membershipId: createUuidV7(),
        token: randomUUID(),
      }));
      for (const identity of identities) {
        await db.insert(user).values({
          id: identity.id,
          name: "Fixture " + identity.role,
          email: identity.role + "@contact.example.test",
          emailVerified: true,
        });
        await db.insert(session).values({
          id: createUuidV7(),
          userId: identity.id,
          token: identity.token,
          expiresAt: new Date(Date.now() + 3600_000),
        });
      }
      for (const [id, creator] of [
        [weddingId, identities[0].id],
        [foreignWeddingId, identities[4].id],
      ]) {
        await db.insert(weddings).values({
          id,
          name: "Fixture wedding",
          timeZone: "Europe/Brussels",
          creationMode: "couple",
          creatorActorId: creator,
          creationRequestId: randomUUID(),
          creationRequestFingerprint: "a".repeat(64),
        });
      }
      for (const identity of identities) {
        await db.insert(weddingMemberships).values({
          id: identity.membershipId,
          weddingId: identity.role === "foreign" ? foreignWeddingId : weddingId,
          actorId: identity.id,
          role: ["owner", "foreign"].includes(identity.role)
            ? "partner"
            : identity.role,
        });
      }
      const target = new URL(config.connectionString);
      target.searchParams.set(
        "options",
        "-c search_path=" + schemaName + ",public",
      );
      const server = spawn(
        process.execPath,
        [
          "--import",
          "./tests/support/local-postgres-socket.mjs",
          "node_modules/next/dist/bin/next",
          "start",
          "--hostname",
          "127.0.0.1",
          "--port",
          "3104",
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            DATABASE_URL: target.toString(),
            AUTH_SECRET: secret,
            AUTH_EMAIL_FROM: "contact@example.test",
            AUTH_ABUSE_HASH_SECRET: secret,
            RESEND_API_KEY: "synthetic-contact-mail-key",
            UPSTASH_REDIS_REST_URL: "https://redis.example.test",
            UPSTASH_REDIS_REST_TOKEN: "synthetic-contact-token",
            TURNSTILE_SECRET_KEY: "synthetic-contact-key",
            NEXT_PUBLIC_TURNSTILE_SITE_KEY: "synthetic",
            NEXT_PUBLIC_APP_URL: base,
            VOWORA_ENV: "local",
          },
        },
      );
      let log = "";
      server.stderr.on("data", (chunk) => (log += chunk));
      server.stdout.on("data", (chunk) => (log += chunk));
      const contexts = await Promise.all(
        identities.map(async (identity) => {
          const context = await browser.newContext({ baseURL: base });
          const signature = createHmac("sha256", secret)
            .update(identity.token)
            .digest("base64");
          await context.addCookies([
            {
              name: "vowora.session_token",
              value: encodeURIComponent(identity.token + "." + signature),
              url: base,
            },
          ]);
          return context;
        }),
      );
      try {
        await expect
          .poll(async () => {
            if (server.exitCode !== null) throw new Error(log);
            return fetch(base).then(
              (r) => r.ok,
              () => false,
            );
          })
          .toBe(true);
        const [owner, partner, helper, coordinator, foreign] = contexts;
        const path = `/weddings/${weddingId}/contacts`,
          api = `/api/v1/weddings/${weddingId}/contacts`;
        const page = await owner.newPage();
        await page.goto(`/weddings/${weddingId}/dashboard`);
        await page.getByRole("link", { name: "Contacts", exact: true }).click();
        await expect(page.getByRole("status")).toHaveText(
          "No contacts to show yet.",
        );
        await page.getByRole("link", { name: "Add contact" }).click();
        const name = "Private musician " + randomUUID(),
          notes = "Private note " + randomUUID();
        await page.getByLabel("Name", { exact: true }).fill(name);
        await page.getByLabel("Notes", { exact: true }).fill(notes);
        await page.getByLabel("Visibility").selectOption("private");
        await page.getByRole("button", { name: "Save contact" }).click();
        await expect(
          page.getByRole("heading", { name, exact: true }),
        ).toBeVisible();
        const id = new URL(page.url()).pathname.split("/").pop()!;
        const helperPage = await helper.newPage();
        const assertHidden = async () => {
          for (const actor of [helper, coordinator, foreign]) {
            const response = await actor.request.get(api + "/" + id);
            expect(response.status()).toBe(403);
            const search = await actor.request.post(api + "/search", {
              headers: { origin: base },
              data: { search: name },
            });
            expect(search.status()).toBe(actor === helper ? 200 : 403);
            for (const body of [await response.text(), await search.text()]) {
              expect(body).not.toContain(name);
              expect(body).not.toContain(notes);
            }
          }
          for (const url of [path + "/" + id, path + "/" + id + "/edit"]) {
            const response = await helperPage.goto(url);
            const document = await response!.text();
            expect(document).not.toContain(name);
            expect(document).not.toContain(notes);
            await expect(
              helperPage.getByRole("main").getByRole("alert"),
            ).toBeVisible();
            expect(await helperPage.content()).not.toContain(name);
            expect(await helperPage.content()).not.toContain(notes);
          }
          await helperPage.reload();
          expect(await helperPage.content()).not.toContain(notes);
        };
        await assertHidden();
        await page.getByRole("link", { name: "Edit contact" }).click();
        await page.getByLabel("Fixture helper").check();
        await page.getByRole("button", { name: "Save contact" }).click();
        await expect(page.getByRole("heading", { name })).toBeVisible();
        await helperPage.goto(path + "/" + id);
        await expect(helperPage.getByRole("heading", { name })).toBeVisible();
        await expect(
          helperPage.getByRole("link", { name: "Edit contact" }),
        ).toHaveCount(0);
        const other = await partner.newPage();
        await other.goto(path + "/" + id + "/edit");
        await expect(other.getByLabel("Visibility")).toHaveCount(0);
        await expect(other.getByLabel("Notes")).toHaveValue(notes);
        await page.getByRole("link", { name: "Edit contact" }).click();
        await page.getByLabel("Fixture helper").uncheck();
        await page.getByRole("button", { name: "Save contact" }).click();
        await expect(page.getByRole("heading", { name })).toBeVisible();
        await helperPage
          .getByRole("button", { name: "Possible duplicates" })
          .click();
        await expect(
          helperPage.getByRole("main").getByRole("alert"),
        ).toHaveText("These contacts are unavailable.");
        await expect.poll(() => helperPage.content()).not.toContain(notes);
        expect(await helperPage.content()).not.toContain(name);
        await helperPage.reload();
        await expect(
          helperPage.getByRole("main").getByRole("alert"),
        ).toBeVisible();
        expect(await helperPage.content()).not.toContain(notes);
        await assertHidden();
        await helperPage.goto(path);
        await helperPage.getByRole("searchbox").fill(name.substring(8));
        await helperPage
          .getByRole("button", { name: "Search", exact: true })
          .click();
        await expect(helperPage.getByRole("status")).toHaveText(
          "No matching contacts.",
        );
        expect(await helperPage.content()).not.toContain(name);
        expect(await helperPage.content()).not.toContain(notes);
        await page.setViewportSize({ width: 360, height: 800 });
        await page.goto(path + "/" + id + "/edit?locale=nl");
        await expect(
          page.getByRole("heading", { name: "Contact bewerken" }),
        ).toBeVisible();
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        expect(
          (await new AxeBuilder({ page }).include(".contact-screen").analyze())
            .violations,
        ).toEqual([]);
        const archive = page.getByRole("button", {
          name: "Contact archiveren",
        });
        await archive.focus();
        await page.keyboard.press("Enter");
        const dialog = page.getByRole("dialog", { name: "Contact archiveren" });
        await expect(
          dialog.getByRole("button", { name: "Annuleren" }),
        ).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await expect(archive).toBeFocused();
        await archive.click();
        await page
          .getByRole("button", { name: "Archiveren bevestigen" })
          .click();
        await expect(page.getByRole("status")).toHaveText(
          "Er zijn nog geen contacten om te tonen.",
        );
        expect((await owner.request.get(api + "/" + id)).status()).toBe(403);
      } catch (error) {
        // Only synthetic fixture data and the local test server run here.
        console.error(log);
        throw error;
      } finally {
        await Promise.all(contexts.map((context) => context.close()));
        if (server.exitCode === null) {
          const exited = once(server, "exit");
          server.kill();
          await exited;
        }
      }
    },
  );
});
