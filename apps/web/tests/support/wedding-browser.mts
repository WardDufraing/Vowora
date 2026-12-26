import { createHmac, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";

import { expect, type Browser } from "@playwright/test";
import {
  createUuidV7,
  user,
  session,
  weddings,
  weddingMemberships,
} from "@vowora/database";
import { createTestDatabase } from "@vowora/database/testing";

export const base = "http://127.0.0.1:3104";
const secret = "synthetic-auth-secret-for-contact-browser-fixture";
export async function weddingBrowser(
  browser: Browser,
  connectionString: string,
  client: Parameters<typeof createTestDatabase>[0],
  schemaName: string,
) {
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
  const target = new URL(connectionString);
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
    return { db, identities, contexts, weddingId, foreignWeddingId, close };
  } catch (error) {
    await close();
    throw error;
  }
  async function close() {
    await Promise.all(contexts.map((context) => context.close()));
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
  }
}
