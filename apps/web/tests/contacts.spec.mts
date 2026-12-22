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

// Exercise Chromium's native history cache as well as Next's route history.
test.use({
  launchOptions: {
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
  },
});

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
        "editor",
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
            : identity.role === "editor"
              ? "helper"
              : identity.role,
          permissionOverrides:
            identity.role === "editor"
              ? [
                  {
                    area: "contacts",
                    action: "edit",
                    effect: "allow",
                    scope: "explicitly_shared",
                  },
                ]
              : [],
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
          .poll(
            async () => {
              if (server.exitCode !== null) throw new Error(log);
              return fetch(base).then(
                (r) => r.ok,
                () => false,
              );
            },
            { timeout: 30_000 },
          )
          .toBe(true);
        const [owner, partner, helper, coordinator, foreign, editor] = contexts;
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
        await page
          .getByRole("textbox", { name: "Name", exact: true })
          .fill(name);
        await page.getByLabel("Notes", { exact: true }).fill(notes);
        await page.getByLabel("Visibility").selectOption("private");
        await page.getByRole("button", { name: "Add contact method" }).click();
        const phone = page.getByRole("textbox", { name: "Phone", exact: true });
        await page
          .getByRole("textbox", { name: "Label", exact: true })
          .fill("Studio");
        await phone.fill("call office");
        const vendorType = page.getByRole("checkbox", {
          name: "Vendor",
          exact: true,
        });
        await expect(vendorType).not.toBeChecked();
        const customType = page.getByRole("textbox", { name: "Other types" });
        await customType.fill("vEnDoR");
        await page.getByRole("button", { name: "Add a type" }).click();
        await expect(vendorType).toBeChecked();
        await expect(vendorType).toBeFocused();
        await expect(customType).toHaveValue("");
        await customType.fill("VENDOR");
        const save = page.getByRole("button", { name: "Save contact" });
        await save.click();
        await expect(phone).toBeFocused();
        await expect(phone).toHaveAttribute("aria-invalid", "true");
        await expect(phone).toHaveAccessibleDescription(
          /phone number with at least one digit/,
        );
        const types = page.getByRole("group", {
          name: "Contact types",
          exact: true,
        });
        await expect(types).toHaveAccessibleDescription(
          "Select each contact type only once.",
        );
        await page
          .getByRole("button", {
            name: /Contact types.*Select each contact type/,
          })
          .click();
        await expect(types).toBeFocused();
        await expect(page.getByRole("textbox", { name: "Notes" })).toHaveValue(
          notes,
        );
        await expect(page.getByLabel("Visibility")).toHaveValue("private");
        await expect(customType).toHaveValue("VENDOR");
        const cancel = page.getByRole("link", { name: "Cancel" });
        await cancel.click();
        const unsavedDialog = page.getByRole("dialog", {
          name: "Unsaved changes",
        });
        await unsavedDialog
          .getByRole("button", { name: "Save", exact: true })
          .click();
        await expect(unsavedDialog).toHaveCount(0);
        await expect(phone).toBeFocused();
        await expect(phone).toHaveAccessibleDescription(
          /phone number with at least one digit/,
        );
        await expect(page.getByRole("textbox", { name: "Notes" })).toHaveValue(
          notes,
        );
        await cancel.click();
        await unsavedDialog.getByRole("button", { name: "Stay" }).click();
        await phone.fill("+32 2 555 01 22");
        await save.click();
        await expect(types).toBeFocused();
        await expect(phone).not.toHaveAttribute("aria-invalid", "true");
        await customType.fill("Musician");
        await save.click();
        await expect(
          page.getByRole("heading", { name, exact: true }),
        ).toBeVisible();
        const id = new URL(page.url()).pathname.split("/").pop()!;
        expect(
          (await (await owner.request.get(api + "/" + id)).json()).data,
        ).toMatchObject({
          name,
          notes,
          visibility: "private",
          types: ["vendor", "Musician"],
          methods: [
            { kind: "phone", label: "Studio", value: "+32 2 555 01 22" },
          ],
        });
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
        await page.getByLabel("Fixture editor").check();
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
        const editPage = await editor.newPage();
        await editPage.goto(path + "/" + id + "/edit");
        const unsaved = "Unsaved private note " + randomUUID();
        await editPage.getByLabel("Notes").fill(unsaved);
        await page.getByRole("link", { name: "Edit contact" }).click();
        await page.getByLabel("Fixture helper").uncheck();
        await page.getByLabel("Fixture editor").uncheck();
        await page.getByRole("button", { name: "Save contact" }).click();
        await expect(page.getByRole("heading", { name })).toBeVisible();
        const editorReload = editPage.waitForEvent("response", {
          predicate: (r) =>
            r.request().isNavigationRequest() && r.url().includes(id + "/edit"),
        });
        await editPage.getByRole("button", { name: "Save contact" }).click();
        const refreshedEditor = await editorReload;
        const editorDocument = await refreshedEditor.text();
        await expect(editPage.getByLabel("Notes")).toHaveCount(0);
        for (const value of [name, notes, unsaved]) {
          expect(editorDocument).not.toContain(value);
          expect(await editPage.content()).not.toContain(value);
        }

        const deniedSearch = helperPage.waitForResponse((response) =>
          response.url().endsWith("/contacts/search"),
        );
        const deniedDetail = helperPage.waitForResponse(
          (response) =>
            response.request().resourceType() === "document" &&
            new URL(response.url()).pathname === path + "/" + id,
        );
        const deniedDetailLoaded = helperPage.waitForEvent("load");
        await helperPage
          .getByRole("button", { name: "Possible duplicates" })
          .click();
        const [searchResponse, detailResponse] = await Promise.all([
          deniedSearch,
          deniedDetail,
          deniedDetailLoaded,
        ]);
        expect(searchResponse.status()).toBe(403);
        // Chromium can discard the prior document's XHR body when it reloads.
        // Check the same request and credentials through the API session too.
        const deniedQuery = searchResponse.request().postDataJSON();
        expect(deniedQuery.duplicateOf).toBe(id);
        const duplicateApi = await helper.request.post(api + "/search", {
          headers: { origin: base },
          data: deniedQuery,
        });
        expect(duplicateApi.status()).toBe(403);
        await expect(
          helperPage.getByRole("main").getByRole("alert"),
        ).toHaveText("These contacts are unavailable.");
        for (const body of [
          await duplicateApi.text(),
          await detailResponse.text(),
          await helperPage.content(),
        ]) {
          expect(body).not.toContain(notes);
          expect(body).not.toContain(name);
        }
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
        // The cursor is invalidated before the database checks the private
        // duplicate source. The new document must independently authorize it.
        const marker = "Cursor source " + randomUUID();
        const sourceNotes = "Private cursor notes " + randomUUID();
        const fields = {
          name: marker,
          notes: sourceNotes,
          role: null,
          company: null,
          address: null,
          types: ["vendor"],
          visibility: "private",
          methods: [
            {
              kind: "email",
              label: "Work",
              value: "matches@contacts.example.test",
              preferred: true,
            },
          ],
          appointedMembershipIds: [identities[2].membershipId],
        };
        const make = async (input: typeof fields) => {
          const response = await owner.request.post(api, {
            headers: { origin: base },
            data: { ...input, requestId: randomUUID() },
          });
          expect(response.status()).toBe(201);
          return (await response.json()).data.id as string;
        };
        const sourceId = await make(fields);
        // The helper may reuse a type visible when picked and lose that source before saving.
        const chosenType = "Quartet " + randomUUID();
        const delegatedFields = {
          ...fields,
          name: "Delegated " + randomUUID(),
          methods: [],
          appointedMembershipIds: [identities[5].membershipId],
        };
        const editId = await make(delegatedFields);
        const typeFields = {
          ...delegatedFields,
          name: "Type source " + randomUUID(),
          types: [chosenType],
        };
        const typeId = await make(typeFields);
        const delegatedPage = await editor.newPage();
        await delegatedPage.goto(path + "/" + editId + "/edit");
        const draft = "Delegated draft " + randomUUID();
        await delegatedPage.getByRole("textbox", { name: "Notes" }).fill(draft);
        await delegatedPage
          .getByRole("textbox", { name: "Existing type" })
          .fill(chosenType);
        await delegatedPage.route(
          "**/contacts/search",
          (route) => route.fulfill({ status: 503, body: "" }),
          { times: 1 },
        );
        const useExistingType = delegatedPage.getByRole("button", {
          name: "Use existing type",
        });
        const existingTypeInput = delegatedPage.getByRole("textbox", {
          name: "Existing type",
        });
        await useExistingType.click();
        await expect(existingTypeInput).toBeFocused();
        await expect(existingTypeInput).toHaveAccessibleDescription(
          /Could not check this contact type/,
        );
        await expect(
          delegatedPage.getByRole("textbox", { name: "Notes" }),
        ).toHaveValue(draft);
        await delegatedPage
          .getByRole("button", { name: "Use existing type" })
          .click();
        const chosen = delegatedPage.getByRole("checkbox", {
          name: chosenType,
          exact: true,
        });
        await expect(chosen).toBeChecked();
        await expect(existingTypeInput).not.toHaveAttribute(
          "aria-invalid",
          "true",
        );
        await expect(
          delegatedPage.getByText(
            "Could not check this contact type. Try again.",
          ),
        ).toHaveCount(0);
        expect(
          (
            await owner.request.put(api + "/" + typeId, {
              headers: { origin: base },
              data: {
                ...typeFields,
                appointedMembershipIds: [],
                expectedVersion: 1,
              },
            })
          ).status(),
        ).toBe(200);
        expect((await editor.request.get(api + "/" + typeId)).status()).toBe(
          403,
        );
        const rejectType = async () => {
          const rejected = delegatedPage.waitForResponse(
            (r) =>
              r.url().endsWith("/contacts/" + editId) &&
              r.request().method() === "PUT",
          );
          await delegatedPage
            .getByRole("button", { name: "Save contact" })
            .click();
          const response = await rejected;
          expect(response.status()).toBe(400);
          const problem = await response.json();
          expect(problem.code).toBe("CONTACT_TYPE_INVALID");
          for (const value of [chosenType, typeId, typeFields.name])
            expect(JSON.stringify(problem)).not.toContain(value);
          const types = delegatedPage.getByRole("group", {
            name: "Contact types",
            exact: true,
          });
          await expect(types).toBeFocused();
          await expect(types).toHaveAttribute("aria-invalid", "true");
          await expect(types).toHaveAccessibleDescription(
            /A selected contact type cannot be used/,
          );
          await expect(chosen).toBeChecked();
          await expect(
            delegatedPage.getByRole("textbox", { name: "Notes" }),
          ).toHaveValue(draft);
          return {
            code: problem.code,
            title: problem.title,
            detail: problem.detail,
          };
        };
        const hiddenTypeProblem = await rejectType();
        expect(
          (
            await owner.request.put(api + "/" + typeId, {
              headers: { origin: base },
              data: { ...typeFields, expectedVersion: 2 },
            })
          ).status(),
        ).toBe(200);
        const visibleTypeSource = await editor.request.get(api + "/" + typeId);
        expect(visibleTypeSource.status()).toBe(200);
        expect((await visibleTypeSource.json()).data.types).toEqual([
          chosenType,
        ]);
        expect(
          (
            await owner.request.delete(api + "/" + typeId, {
              headers: { origin: base },
              data: { expectedVersion: 3 },
            })
          ).status(),
        ).toBe(200);
        expect(await rejectType()).toEqual(hiddenTypeProblem);
        await chosen.click();
        await expect(chosen).toHaveCount(0);
        await expect(
          delegatedPage.getByRole("checkbox", { name: "Venue", exact: true }),
        ).not.toBeChecked();
        await delegatedPage
          .getByRole("textbox", { name: "Existing type" })
          .fill("Venue");
        await delegatedPage
          .getByRole("button", { name: "Save contact" })
          .click();
        await expect(
          delegatedPage.getByRole("heading", { name: delegatedFields.name }),
        ).toBeVisible();
        const savedDelegated = await (
          await editor.request.get(api + "/" + editId)
        ).json();
        expect(savedDelegated.data).toMatchObject({
          name: delegatedFields.name,
          notes: draft,
          version: 2,
          types: ["vendor", "venue"],
          visibility: "private",
        });
        await delegatedPage.close();

        for (let index = 0; index < 31; index++)
          await make({
            ...fields,
            name: "Candidate " + index,
            notes: "Duplicate candidate",
          });
        await helperPage.goto(path + "/" + sourceId);
        for (const revoke of [false, true]) {
          await helperPage
            .getByRole("button", { name: "Possible duplicates" })
            .click();
          const next = helperPage.getByRole("button", { name: "Next page" });
          await expect(next).toBeVisible();
          if (revoke) {
            const response = await owner.request.put(api + "/" + sourceId, {
              headers: { origin: base },
              data: {
                ...fields,
                appointedMembershipIds: [],
                expectedVersion: 1,
              },
            });
            expect(response.status()).toBe(200);
          }
          await client.query(
            "update wedding_memberships set permission_scope_version=permission_scope_version+1 where id=$1",
            [identities[2].membershipId],
          );
          const stale = helperPage.waitForResponse((r) =>
            r.url().endsWith("/contacts/search"),
          );
          const navigation = helperPage.waitForEvent("response", {
            predicate: (r) =>
              r.request().isNavigationRequest() && r.url().includes(sourceId),
          });
          await next.click();
          expect((await stale).status()).toBe(400);
          const freshPage = await navigation;
          if (revoke) {
            expect(await freshPage.text()).not.toContain(sourceNotes);
            await expect(
              helperPage.getByRole("main").getByRole("alert"),
            ).toBeVisible();
            expect(await helperPage.content()).not.toContain(marker);
            expect(await helperPage.content()).not.toContain(sourceNotes);
          } else {
            await expect(
              helperPage.getByRole("heading", { name: marker }),
            ).toBeVisible();
            await expect(
              helperPage.getByRole("button", { name: "Next page" }),
            ).toHaveCount(0);
          }
        }

        const historyName = "History private " + randomUUID();
        const historyNotes = "History notes " + randomUUID();
        const historyFields = {
          ...fields,
          name: historyName,
          notes: historyNotes,
        };
        const historyId = await make(historyFields);
        const historyDetail = path + "/" + historyId;
        const openHistoryResult = async () => {
          await helperPage.goto(path);
          await helperPage.getByRole("searchbox").fill(historyName);
          await helperPage
            .getByRole("button", { name: "Search", exact: true })
            .click();
          await helperPage.getByRole("link", { name: historyName }).click();
          await expect(
            helperPage.getByRole("heading", { name: historyName }),
          ).toBeVisible();
        };
        const traverse = async (
          direction: "back" | "forward",
          expectedPath: string,
        ) => {
          const document = helperPage.waitForResponse(
            (r) =>
              r.request().resourceType() === "document" &&
              new URL(r.url()).pathname === expectedPath,
            { timeout: 10_000 },
          );
          await Promise.all([
            document,
            direction === "back" ? helperPage.goBack() : helperPage.goForward(),
          ]);
          return (await document).text();
        };
        await openHistoryResult();
        await helperPage.getByRole("link", { name: "All contacts" }).click();
        await expect(helperPage.getByRole("searchbox")).toHaveValue(
          historyName,
        );
        expect(
          (
            await owner.request.put(api + "/" + historyId, {
              headers: { origin: base },
              data: {
                ...historyFields,
                appointedMembershipIds: [],
                expectedVersion: 1,
              },
            })
          ).status(),
        ).toBe(200);
        expect((await helper.request.get(api + "/" + historyId)).status()).toBe(
          403,
        );
        const revokedHistory = await traverse("back", historyDetail);
        await expect(
          helperPage.getByRole("main").getByRole("alert"),
        ).toBeVisible();
        for (const value of [historyName, historyNotes]) {
          expect(revokedHistory).not.toContain(value);
          expect(await helperPage.content()).not.toContain(value);
        }
        expect(
          (
            await owner.request.put(api + "/" + historyId, {
              headers: { origin: base },
              data: { ...historyFields, expectedVersion: 2 },
            })
          ).status(),
        ).toBe(200);
        await openHistoryResult();
        const helperCookies = await helper.cookies(base);
        await helper.addCookies(await editor.cookies(base));
        expect((await helper.request.get(api + "/" + historyId)).status()).toBe(
          403,
        );
        const switchedList = await traverse("back", path);
        await expect(helperPage.getByRole("searchbox")).toHaveValue("");
        expect(switchedList).not.toContain(historyName);
        expect(await helperPage.content()).not.toContain(historyName);
        const switchedDetail = await traverse("forward", historyDetail);
        await expect(
          helperPage.getByRole("main").getByRole("alert"),
        ).toBeVisible();
        for (const value of [historyName, historyNotes]) {
          expect(switchedDetail).not.toContain(value);
          expect(await helperPage.content()).not.toContain(value);
        }
        await helper.addCookies(helperCookies);
        await helperPage.goto(historyDetail);
        await expect(
          helperPage.getByRole("heading", { name: historyName }),
        ).toBeVisible();
        // Chrome may evict a real document. Independently drive both persisted
        // lifecycle handlers on an authorized document and observe the denial.
        const cached = await helper.newPage();
        await cached.goto(historyDetail);
        await expect(
          cached.getByRole("heading", { name: historyName }),
        ).toBeVisible();
        await cached.evaluate(() =>
          dispatchEvent(
            new PageTransitionEvent("pagehide", { persisted: true }),
          ),
        );
        await expect(cached.locator("html")).toBeHidden();
        await helperPage.goto("/robots.txt");
        expect(
          (
            await owner.request.put(api + "/" + historyId, {
              headers: { origin: base },
              data: {
                ...historyFields,
                appointedMembershipIds: [],
                expectedVersion: 3,
              },
            })
          ).status(),
        ).toBe(200);
        const restoredDocument = cached.waitForResponse(
          (response) =>
            response.request().resourceType() === "document" &&
            new URL(response.url()).pathname === historyDetail,
        );
        await cached.evaluate(() =>
          dispatchEvent(
            new PageTransitionEvent("pageshow", { persisted: true }),
          ),
        );
        expect(await (await restoredDocument).text()).not.toContain(
          historyNotes,
        );
        await expect(cached.getByRole("main").getByRole("alert")).toBeVisible();
        expect(await cached.content()).not.toContain(historyName);
        await cached.close();
        const crossDocument = await traverse("back", historyDetail);
        await expect(
          helperPage.getByRole("main").getByRole("alert"),
        ).toBeVisible();
        expect(crossDocument).not.toContain(historyNotes);
        expect(await helperPage.content()).not.toContain(historyName);

        await helperPage.goto(path);
        await helperPage.getByRole("searchbox").fill("Candidate");
        await helperPage.getByLabel("Filter by type").fill("Vendor");
        await helperPage
          .getByRole("button", { name: "Search", exact: true })
          .click();
        await helperPage.getByRole("button", { name: "Next page" }).click();
        const last = helperPage.getByRole("link", {
          name: "Candidate 30",
          exact: true,
        });
        await expect(last).toBeVisible();
        const lastId = (await last.getAttribute("href"))!.split("/").pop()!;
        await last.click();
        await expect(
          helperPage.getByRole("heading", { name: "Candidate 30" }),
        ).toBeVisible();
        const renamed = "Candidate updated " + randomUUID();
        expect(
          (
            await owner.request.put(api + "/" + lastId, {
              headers: { origin: base },
              data: { ...fields, name: renamed, expectedVersion: 1 },
            })
          ).status(),
        ).toBe(200);
        const returned = helperPage.waitForResponse(
          (r) =>
            r.url().endsWith("/contacts/search") &&
            r.request().postDataJSON().cursor,
        );
        await helperPage.getByRole("link", { name: "All contacts" }).click();
        expect((await returned).status()).toBe(200);
        await expect(helperPage.getByRole("searchbox")).toHaveValue(
          "Candidate",
        );
        await expect(helperPage.getByLabel("Filter by type")).toHaveValue(
          "Vendor",
        );
        await expect(
          helperPage.getByRole("link", { name: renamed }),
        ).toBeVisible();
        await expect(
          helperPage.getByRole("link", { name: "Candidate 30", exact: true }),
        ).toHaveCount(0);
        await expect(
          helperPage.getByRole("button", { name: "First page" }),
        ).toBeVisible();
        expect(helperPage.url()).not.toContain("Candidate");
        // Changing the active signed-in session in the same tab cannot reuse
        // another member's criteria, even within the same wedding.
        await helperPage.getByRole("link", { name: renamed }).click();
        await expect(
          helperPage.getByRole("heading", { name: renamed }),
        ).toBeVisible();
        await helper.addCookies(await owner.cookies());
        await helperPage.getByRole("link", { name: "All contacts" }).click();
        await expect(helperPage.getByRole("searchbox")).toHaveValue("");
        await expect(helperPage.getByLabel("Filter by type")).toHaveValue("");

        // The helper tab now uses the owner's session and can edit this record.
        await helperPage.getByRole("searchbox").fill("Candidate");
        await helperPage.getByLabel("Filter by type").fill("Vendor");
        await helperPage
          .getByRole("button", { name: "Search", exact: true })
          .click();
        await helperPage.getByRole("button", { name: "Next page" }).click();
        await helperPage.setViewportSize({ width: 390, height: 390 });
        let currentName = renamed;
        for (const action of ["cancel", "save"]) {
          const selected = helperPage.getByRole("link", { name: currentName });
          await selected.scrollIntoViewIfNeeded();
          const scrollY = await helperPage.evaluate(() => window.scrollY);
          expect(scrollY).toBeGreaterThan(0);
          await selected.click();
          await helperPage.getByRole("link", { name: "Edit contact" }).click();
          const nameInput = helperPage.getByRole("textbox", {
            name: "Name",
            exact: true,
          });
          await expect(nameInput).toHaveValue(currentName);
          if (action === "cancel") {
            await nameInput.fill("Discard this change");
            await helperPage.getByRole("link", { name: "Cancel" }).click();
            const guard = helperPage.getByRole("dialog", {
              name: "Unsaved changes",
            });
            await guard.getByRole("button", { name: "Stay" }).click();
            await expect(nameInput).toHaveValue("Discard this change");
            await helperPage.getByRole("link", { name: "Cancel" }).click();
            await guard.getByRole("button", { name: "Discard" }).click();
          } else {
            currentName = "Candidate saved " + randomUUID();
            await nameInput.fill(currentName);
            await helperPage
              .getByRole("button", { name: "Save contact" })
              .click();
          }
          await expect(
            helperPage.getByRole("heading", { name: currentName }),
          ).toBeVisible();
          const refreshed = helperPage.waitForResponse(
            (response) =>
              response.url().endsWith("/contacts/search") &&
              response.request().postDataJSON().cursor,
          );
          await helperPage.getByRole("link", { name: "All contacts" }).click();
          expect((await refreshed).status()).toBe(200);
          await expect(helperPage.getByRole("searchbox")).toHaveValue(
            "Candidate",
          );
          await expect(helperPage.getByLabel("Filter by type")).toHaveValue(
            "Vendor",
          );
          await expect(
            helperPage.getByRole("link", { name: currentName }),
          ).toBeVisible();
          await expect(
            helperPage.getByRole("button", { name: "First page" }),
          ).toBeVisible();
          await expect
            .poll(() => helperPage.evaluate(() => window.scrollY))
            .toBe(scrollY);
          expect(helperPage.url()).not.toContain("Candidate");
          const stored = await helperPage.evaluate(() =>
            JSON.stringify([localStorage, sessionStorage, history.state]),
          );
          expect(stored).not.toContain("Candidate");
          expect(stored).not.toContain(sourceNotes);
        }
        // Switching sessions inside Edit discards the original directory context.
        await helperPage.getByRole("link", { name: currentName }).click();
        await helperPage.getByRole("link", { name: "Edit contact" }).click();
        await expect(helperPage.getByLabel("Notes")).toBeEnabled();
        await helper.addCookies(helperCookies);
        await helperPage.getByRole("link", { name: "Cancel" }).click();
        await helperPage.getByRole("link", { name: "All contacts" }).click();
        await expect(helperPage.getByRole("searchbox")).toHaveValue("");
        await expect(helperPage.getByLabel("Filter by type")).toHaveValue("");

        // A filtered directory return after archive keeps its position while rows remain.
        // If the final page empties, fetch its predecessor under the current session.
        const extraName = "Candidate archive " + randomUUID();
        await make({ ...fields, name: extraName });
        await page.goto(path);
        await page.setViewportSize({ width: 390, height: 390 });
        await page.getByRole("searchbox").fill("Candidate");
        await page.getByLabel("Filter by type").fill("Vendor");
        await page.getByRole("button", { name: "Search", exact: true }).click();
        await page.getByRole("button", { name: "Next page" }).click();
        for (const [index, archivedName] of [
          currentName,
          extraName,
        ].entries()) {
          const selected = page.getByRole("link", {
            name: archivedName,
            exact: true,
          });
          // Pointer activation can scroll the link further into view. Capture
          // the departure offset from the same click that opens the record.
          const [scrollY] = await Promise.all([
            selected.evaluate(
              (link) =>
                new Promise<number>((resolve) =>
                  link.addEventListener(
                    "click",
                    () => resolve(window.scrollY),
                    { once: true, capture: true },
                  ),
                ),
            ),
            selected.click(),
          ]);
          expect(scrollY).toBeGreaterThan(0);
          await page.getByRole("link", { name: "Edit contact" }).click();
          await page.getByRole("button", { name: "Archive contact" }).click();
          const refreshedPage = (hasCursor: boolean) =>
            page.waitForResponse((response) => {
              if (!response.url().endsWith("/contacts/search")) return false;
              const query = response.request().postDataJSON();
              return (
                query.search === "Candidate" &&
                query.type === "vendor" &&
                Boolean(query.cursor) === hasCursor
              );
            });
          const refreshedLast = refreshedPage(true);
          const refreshedPrevious =
            index === 1 ? refreshedPage(false) : undefined;
          await page
            .getByRole("dialog")
            .getByRole("button", { name: "Confirm archive" })
            .click();
          const response = await refreshedLast;
          expect(response.status()).toBe(200);
          const lastPage = (await response.json()).data.items;
          if (refreshedPrevious) {
            expect(lastPage).toEqual([]);
            const previousResponse = await refreshedPrevious;
            expect(previousResponse.status()).toBe(200);
            expect((await previousResponse.json()).data.items).toHaveLength(30);
            await expect(
              page.getByRole("link", { name: "Candidate 0", exact: true }),
            ).toBeVisible();
            await expect(
              page.getByRole("button", { name: "First page" }),
            ).toHaveCount(0);
          } else {
            expect(lastPage).toHaveLength(1);
            await expect(
              page.getByRole("link", { name: extraName }),
            ).toBeVisible();
            await expect(
              page.getByRole("button", { name: "First page" }),
            ).toBeVisible();
          }
          await expect(page.getByRole("searchbox")).toHaveValue("Candidate");
          await expect(page.getByLabel("Filter by type")).toHaveValue("Vendor");
          await expect(
            page.getByRole("link", { name: archivedName }),
          ).toHaveCount(0);
          // Removing a row can shorten the page below its previous offset.
          const maxOffset = await page.evaluate(() => {
            const root = document.scrollingElement!;
            return root.scrollHeight - root.clientHeight;
          });
          await expect
            .poll(() => page.evaluate(() => window.scrollY))
            .toBe(Math.min(scrollY, maxOffset));
          expect(page.url()).not.toContain("Candidate");
        }

        // A selected person's eligibility can change while the owner edits.
        // This is a validation failure for the choice, not a loss of source Edit.
        // Hold scripts so a pre-hydration select-all cannot be collapsed by
        // React halfway through replacing the server-rendered Notes value.
        let releaseScripts!: () => void;
        const held = new Promise<void>((resolve) => {
          releaseScripts = resolve;
        });
        const chunks = /\/_next\/static\/.*\.js(?:\?|$)/;
        await page.route(chunks, async (route) => {
          await held;
          await route.continue();
        });
        await page.goto(path + "/" + sourceId + "/edit", {
          waitUntil: "commit",
        });
        const noteInput = page.getByLabel("Notes");
        try {
          await expect(noteInput).toHaveValue(sourceNotes);
          await expect(noteInput).toBeDisabled();
        } finally {
          releaseScripts();
        }
        await expect(noteInput).toBeEnabled();
        await page.unroute(chunks);
        const draftNotes = "Draft retained " + randomUUID();
        await noteInput.fill(draftNotes);
        await expect(noteInput).toHaveValue(draftNotes);
        await page.getByLabel("Fixture editor").check();
        await client.query(
          "update wedding_memberships set status='revoked', permission_scope_version=permission_scope_version+1 where id=$1",
          [identities[5].membershipId],
        );
        const rejected = page.waitForResponse(
          (r) =>
            r.url().endsWith("/contacts/" + sourceId) &&
            r.request().method() === "PUT",
        );
        await page.getByRole("button", { name: "Save contact" }).click();
        const validation = await rejected;
        expect(validation.request().postDataJSON().notes).toBe(draftNotes);
        expect(validation.status()).toBe(400);
        expect((await validation.json()).code).toBe(
          "CONTACT_APPOINTMENT_INVALID",
        );
        await expect(page.getByRole("main").getByRole("alert")).toContainText(
          "A selected person can no longer be appointed",
        );
        await expect(page.getByLabel("Notes")).toHaveValue(draftNotes);
        await page.getByLabel("Fixture editor").uncheck();
        await page.getByRole("button", { name: "Save contact" }).click();
        await expect(page.getByRole("heading", { name: marker })).toBeVisible();
        const saved = await (
          await owner.request.get(api + "/" + sourceId)
        ).json();
        expect(saved.data).toMatchObject({
          notes: draftNotes,
          appointedMembershipIds: [],
          version: 3,
        });
        await test.step("creation requires matching owner View and Edit as well as new-record Edit", async () => {
          for (const [actor, identity, scope] of [
            [helper, identities[2], "assigned"],
            [coordinator, identities[3], "explicitly_shared"],
          ] as const) {
            const memberPage = await actor.newPage();
            const grant = { area: "contacts", effect: "allow", scope };
            const setGrants = (actions: string[]) =>
              client.query(
                "update wedding_memberships set permission_overrides=$1::jsonb, permission_scope_version=permission_scope_version+1 where id=$2",
                [
                  JSON.stringify(
                    actions.map((action) => ({ ...grant, action })),
                  ),
                  identity.membershipId,
                ],
              );
            await setGrants(["edit"]);
            await memberPage.goto(path);
            await expect(
              memberPage.getByRole("link", { name: "Add contact" }),
            ).toHaveCount(0);
            await memberPage.goto(path + "/new");
            await expect(
              memberPage.getByRole("main").getByRole("alert"),
            ).toHaveText("These contacts are unavailable.");
            await expect(
              memberPage.getByRole("button", { name: "Save contact" }),
            ).toHaveCount(0);
            const requestId = randomUUID();
            const denied = await actor.request.post(api, {
              headers: { origin: base },
              data: { ...fields, appointedMembershipIds: [], requestId },
            });
            expect(denied.status()).toBe(403);
            expect(
              (
                await client.query(
                  "select id from wedding_contacts where request_id=$1",
                  [requestId],
                )
              ).rowCount,
            ).toBe(0);

            await setGrants(["view", "edit"]);
            await memberPage.goto(path);
            await memberPage.getByRole("link", { name: "Add contact" }).click();
            const createdName = "Created by " + identity.role;
            await memberPage
              .getByRole("textbox", { name: "Name", exact: true })
              .fill(createdName);
            const creating = memberPage.waitForResponse(
              (response) =>
                response.url().endsWith(api) &&
                response.request().method() === "POST",
            );
            await memberPage
              .getByRole("button", { name: "Save contact" })
              .click();
            const response = await creating;
            expect(response.status()).toBe(201);
            expect((await response.json()).data).toMatchObject({
              name: createdName,
              isOwner: true,
              editable: true,
            });
            await expect(
              memberPage.getByRole("heading", { name: createdName }),
            ).toBeVisible();
            await memberPage.close();
          }
        });

        await test.step("same-name appointees keep distinct visible and accessible labels across pages", async () => {
          // All names sort before the existing fixture members. The last person is
          // already selected, so the first editor response also includes that row.
          const sameName = "Avery Example";
          const roster = Array.from({ length: 27 }, () => ({
            id: createUuidV7(),
            actorId: createUuidV7(),
            weddingId,
            role: "helper",
          })).sort((a, b) => a.id.localeCompare(b.id));
          await db.insert(user).values(
            roster.map(({ actorId }) => ({
              id: actorId,
              name: sameName,
              email: actorId + "@picker.example.test",
              emailVerified: true,
            })),
          );
          await db.insert(weddingMemberships).values(roster);
          const first = roster[0],
            later = roster[25],
            selected = roster[26];
          const pickerId = await make({
            ...fields,
            name: "Picker fixture",
            appointedMembershipIds: [selected.id],
          });
          await page.goto(path + "/" + pickerId + "/edit");
          const choice = (id: string) =>
            page.getByRole("checkbox", {
              name: sameName + " Member reference " + id,
              exact: true,
            });
          await expect(choice(selected.id)).toBeChecked();
          await expect(choice(first.id)).not.toBeChecked();
          await expect(choice(later.id)).toHaveCount(0);
          await page.getByRole("button", { name: "Show more people" }).click();
          await expect(choice(later.id)).toBeVisible();
          await expect(choice(selected.id)).toBeChecked();
          for (const member of [first, later, selected]) {
            await expect(
              page.getByText("Member reference " + member.id, { exact: true }),
            ).toBeVisible();
          }
          await choice(later.id).check();
          await choice(selected.id).uncheck();
          await page.getByRole("button", { name: "Save contact" }).click();
          await expect(
            page.getByRole("heading", { name: "Picker fixture" }),
          ).toBeVisible();
          const persisted = await owner.request.get(
            api + "/" + pickerId + "?editing=true",
          );
          expect(persisted.status()).toBe(200);
          const detail = (await persisted.json()).data;
          expect(detail.appointedMembershipIds).toEqual([later.id]);
          expect(detail.appointmentOptions).toContainEqual({
            name: sameName,
            id: later.id,
          });
          expect(JSON.stringify(detail.appointmentOptions)).not.toContain(
            "@picker.example.test",
          );
        });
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
