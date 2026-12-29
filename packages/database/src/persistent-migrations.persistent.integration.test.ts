import { randomUUID } from "node:crypto";

import pg from "pg";
import { authorizeWeddingServerOperation } from "@vowora/domain";
import { createTestDatabase } from "./migrations.js";
import { createUuidV7 } from "./uuid.js";
import { DecisionAuthorizationState } from "./decision-access.js";
import { createDecision, updateDecision } from "./decisions.js";
import { decisionShares } from "./decision-shares.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parsePersistentMigrationConfig } from "./persistent-migration-config.js";
import {
  readDatabaseEnvironmentMarker,
  runPersistentMigration,
} from "./persistent-migrations.js";

const { Client } = pg;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const runtimeRole = "vowora_runtime_persistent_test";
const runtimePassword = "synthetic-runtime-password";
const lockName = "vowora:persistent-migrations:v1";

function runtimeUrl(): string {
  if (!migrationUrl) throw new Error("DATABASE_MIGRATION_URL is required");
  const url = new URL(migrationUrl);
  url.username = runtimeRole;
  url.password = runtimePassword;
  return url.toString();
}

function assertDisposableDatabase(): void {
  if (
    process.env.DATABASE_MIGRATION_TARGET !== "test" ||
    !migrationUrl ||
    !new Set(["127.0.0.1", "localhost", "::1", "[::1]"]).has(
      new URL(migrationUrl).hostname,
    ) ||
    !new URL(migrationUrl).pathname.replace(/^\/+/, "").endsWith("_test")
  ) {
    throw new Error(
      "Persistent migration integration tests require a disposable local *_test database",
    );
  }
}

function config(mode: "apply" | "verify" = "apply") {
  return parsePersistentMigrationConfig({
    target: "staging",
    mode,
    environment: {
      DATABASE_MIGRATION_URL: migrationUrl,
      DATABASE_URL: runtimeUrl(),
    },
  });
}

async function administrator(): Promise<InstanceType<typeof Client>> {
  if (!migrationUrl) throw new Error("DATABASE_MIGRATION_URL is required");
  const client = new Client({ connectionString: migrationUrl });
  await client.connect();
  return client;
}

async function dropRuntimeRole(client: InstanceType<typeof Client>) {
  const exists = await client.query(
    "SELECT 1 FROM pg_roles WHERE rolname = $1",
    [runtimeRole],
  );
  if (exists.rowCount) {
    await client.query(`DROP OWNED BY "${runtimeRole}"`);
    await client.query(`DROP ROLE "${runtimeRole}"`);
  }
}

describe("persistent migration workflow", () => {
  beforeAll(async () => {
    assertDisposableDatabase();
    const client = await administrator();
    try {
      await dropRuntimeRole(client);
      await client.query("DROP TABLE IF EXISTS future_runtime_table");
      const database = new URL(migrationUrl!).pathname.replace(/^\/+/, "");
      await client.query(
        `COMMENT ON DATABASE "${database.replaceAll('"', '""')}" IS 'vowora:production'`,
      );
    } finally {
      await client.end();
    }
  });

  it("rejects endpoint and TLS query overrides before opening a connection", () => {
    const overriddenMigration = new URL(migrationUrl!);
    overriddenMigration.port = "1";
    overriddenMigration.searchParams.set("host", "127.0.0.1");
    overriddenMigration.searchParams.set("port", new URL(migrationUrl!).port);
    const unsafeRuntime = new URL(runtimeUrl());
    unsafeRuntime.searchParams.set("sslmode", "require");
    unsafeRuntime.searchParams.set("uselibpqcompat", "true");

    expect(() =>
      parsePersistentMigrationConfig({
        target: "staging",
        mode: "apply",
        environment: {
          DATABASE_MIGRATION_URL: overriddenMigration.toString(),
          DATABASE_URL: runtimeUrl(),
        },
      }),
    ).toThrow("DATABASE_MIGRATION_URL");
    expect(() =>
      parsePersistentMigrationConfig({
        target: "staging",
        mode: "apply",
        environment: {
          DATABASE_MIGRATION_URL: migrationUrl,
          DATABASE_URL: unsafeRuntime.toString(),
        },
      }),
    ).toThrow("DATABASE_URL");
  });

  it("binds the selected target to the database-resident marker", async () => {
    const priorOptions = process.env.PGOPTIONS;
    process.env.PGOPTIONS = "-c vowora.environment=staging";
    try {
      await expect(runPersistentMigration(config())).rejects.toThrow(
        "database environment marker mismatch",
      );
    } finally {
      if (priorOptions === undefined) delete process.env.PGOPTIONS;
      else process.env.PGOPTIONS = priorOptions;
    }
    const client = await administrator();
    try {
      await client.query("SET \"vowora.environment\" TO 'staging'");
      expect(await readDatabaseEnvironmentMarker(client)).toBe("production");
      const journal = await client.query(
        "SELECT to_regclass('drizzle.__drizzle_migrations') AS journal",
      );
      expect(journal.rows[0]?.journal).toBeNull();
      const database = new URL(migrationUrl!).pathname.replace(/^\/+/, "");
      await client.query(
        `COMMENT ON DATABASE "${database.replaceAll('"', '""')}" IS 'vowora:staging'`,
      );
    } finally {
      await client.end();
    }
  });

  it("fails before schema changes when the runtime identity cannot authenticate", async () => {
    await expect(runPersistentMigration(config())).rejects.toThrow(
      "runtime connection failed",
    );
    const client = await administrator();
    try {
      const journal = await client.query(
        "SELECT to_regclass('drizzle.__drizzle_migrations') AS journal",
      );
      expect(journal.rows[0]?.journal).toBeNull();
      await client.query(
        `CREATE ROLE "${runtimeRole}" LOGIN PASSWORD '${runtimePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
      );
    } finally {
      await client.end();
    }
  });

  afterAll(async () => {
    const client = await administrator();
    try {
      await dropRuntimeRole(client);
    } finally {
      await client.end();
    }
  });

  it("applies the committed journal once and reconciles exact runtime grants", async () => {
    await runPersistentMigration(config());
    await runPersistentMigration(config());
    await expect(
      runPersistentMigration(config("verify")),
    ).resolves.toBeUndefined();

    const admin = await administrator();
    try {
      const journal = await admin.query(
        'SELECT hash FROM "drizzle"."__drizzle_migrations"',
      );
      expect(journal.rowCount).toBe(19);
      const archiveGuard = await admin.query<{
        function_owner: string;
        is_security_definer: boolean;
        function_settings: string[] | null;
        public_can_execute: boolean;
        runtime_can_execute: boolean;
        trigger_enabled: string;
      }>(
        `SELECT function_owner.rolname AS function_owner,
                routine.prosecdef AS is_security_definer,
                routine.proconfig AS function_settings,
                EXISTS (
                  SELECT 1
                    FROM aclexplode(COALESCE(
                      routine.proacl,
                      acldefault('f', routine.proowner)
                    )) acl
                   WHERE acl.grantee = 0
                     AND acl.privilege_type = 'EXECUTE'
                ) AS public_can_execute,
                has_function_privilege($1, routine.oid, 'EXECUTE') AS runtime_can_execute,
                trigger.tgenabled AS trigger_enabled
           FROM pg_proc routine
           JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
           JOIN pg_roles function_owner ON function_owner.oid = routine.proowner
           JOIN pg_trigger trigger ON trigger.tgfoid = routine.oid
          WHERE namespace.nspname = 'public'
            AND routine.proname = 'reject_archived_organization_private_note_update'
            AND trigger.tgrelid = 'organization_private_notes'::regclass
            AND trigger.tgname = 'organization_private_notes_archived_immutable'
            AND NOT trigger.tgisinternal`,
        [runtimeRole],
      );
      expect(archiveGuard.rows).toEqual([
        {
          function_owner: new URL(migrationUrl!).username,
          is_security_definer: false,
          function_settings: ["search_path=pg_catalog"],
          public_can_execute: false,
          runtime_can_execute: false,
          trigger_enabled: "O",
        },
      ]);
      await admin.query(
        "CREATE TABLE future_runtime_table (id uuid PRIMARY KEY)",
      );
    } finally {
      await admin.end();
    }

    const runtime = new Client({ connectionString: runtimeUrl() });
    await runtime.connect();
    try {
      const userId = "019a27f0-67b7-7000-8000-000000000001";
      await runtime.query(
        `INSERT INTO auth_user
          (id, name, email, email_verified, created_at, updated_at)
         VALUES ($1, 'Synthetic', 'synthetic@example.invalid', false, now(), now())`,
        [userId],
      );
      await runtime.query("DELETE FROM auth_user WHERE id = $1", [userId]);
      await runtime.query(
        `INSERT INTO auth_user
          (id, name, email, email_verified, created_at, updated_at)
         VALUES ($1, 'Wedding creator', 'creator@example.invalid', false, now(), now())`,
        [userId],
      );
      const weddingId = "019a27f0-67b7-7000-8000-000000000002";
      await runtime.query(
        `INSERT INTO weddings
          (id, name, wedding_date, time_zone, creation_mode, creator_actor_id,
           creation_request_id, creation_request_fingerprint)
         VALUES ($1, 'Synthetic wedding', '2027-06-12', 'Europe/Brussels',
           'couple', $2, $3, $4)`,
        [weddingId, userId, randomUUID(), "a".repeat(64)],
      );
      await runtime.query(
        `INSERT INTO wedding_memberships
          (id, wedding_id, actor_id, role, status, permission_overrides)
         VALUES ($1, $2, $3, 'partner', 'active', '[]'::jsonb)`,
        ["019a27f0-67b7-7000-8000-000000000007", weddingId, userId],
      );
      await runtime.query(
        "INSERT INTO guest_catalogs VALUES ($1,1,'[]',false)",
        [weddingId],
      );
      await runtime.query(
        "UPDATE guest_catalogs SET version=2,labels='[]',planner_management=true WHERE wedding_id=$1",
        [weddingId],
      );
      await expect(
        runtime.query(
          "UPDATE guest_catalogs SET version=0 WHERE wedding_id=$1",
          [weddingId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      const groupId = randomUUID();
      await runtime.query(
        `INSERT INTO guest_groups (id,wedding_id,creator_actor_id,request_id,request_fingerprint,name,adults,children,confirmed)
         VALUES ($1,$2,$3,$4,$5,'Family',2,1,false)`,
        [groupId, weddingId, userId, randomUUID(), "a".repeat(64)],
      );
      await runtime.query(
        "UPDATE guest_groups SET details='{}',name='Updated', adults=1,children=0,confirmed=true,version=2 WHERE id=$1",
        [groupId],
      );
      await runtime.query(
        `INSERT INTO guest_activity (id,wedding_id,group_id,version,actor_id,occurred_at,previous,current)
         VALUES ($1,$2,$3,2,$4,now(),'{"confirmed":false}','{"confirmed":true}')`,
        [randomUUID(), weddingId, groupId, userId],
      );
      await expect(
        runtime.query("UPDATE guest_groups SET children=-1 WHERE id=$1", [
          groupId,
        ]),
      ).rejects.toMatchObject({ code: "23514" });
      for (const sql of [
        "UPDATE guest_groups SET creator_actor_id=creator_actor_id WHERE id=$1",
        "UPDATE guest_groups SET wedding_id=wedding_id WHERE id=$1",
        "UPDATE guest_groups SET request_id=request_id WHERE id=$1",
        "UPDATE guest_groups SET request_fingerprint='changed' WHERE id=$1",
        "DELETE FROM guest_groups WHERE id=$1",
        "DELETE FROM guest_catalogs WHERE wedding_id=$1",
        "UPDATE guest_catalogs SET wedding_id=wedding_id WHERE wedding_id=$1",
        "UPDATE guest_activity SET current='{}' WHERE group_id=$1",
        "DELETE FROM guest_activity WHERE group_id=$1",
      ])
        await expect(runtime.query(sql, [groupId])).rejects.toMatchObject({
          code: "42501",
        });
      const decisionId = randomUUID();
      await runtime.query(
        "INSERT INTO decision_categories (wedding_id,id,position) VALUES ($1,'venue',0)",
        [weddingId],
      );
      await runtime.query(
        `INSERT INTO decisions (id,wedding_id,creator_actor_id,request_id,request_fingerprint,title,status,options,category_id,guest_group_id)
        VALUES ($1,$2,$3,$4,$5,'Synthetic','open','[]','venue',$6)`,
        [decisionId, weddingId, userId, randomUUID(), "a".repeat(64), groupId],
      );
      await runtime.query(
        `INSERT INTO decision_history (wedding_id,decision_id,actor_id,version,occurred_at,actor_had_view,current) VALUES ($1,$2,$3,1,now(),true,'{"status":"open"}')`,
        [weddingId, decisionId, userId],
      );
      await runtime.query(
        "UPDATE decisions SET status='deferred',version=2 WHERE id=$1",
        [decisionId],
      );
      await expect(
        runtime.query("UPDATE decisions SET status='decided' WHERE id=$1", [
          decisionId,
        ]),
      ).rejects.toMatchObject({ code: "23514" });
      for (const sql of [
        "UPDATE decision_shares SET actor_id=actor_id WHERE wedding_id=$1",
        "DELETE FROM decision_shares WHERE wedding_id=$1",
        "UPDATE decision_categories SET wedding_id=wedding_id WHERE wedding_id=$1",
        "UPDATE decisions SET creator_actor_id=creator_actor_id WHERE wedding_id=$1",
        "UPDATE decisions SET request_fingerprint='x' WHERE wedding_id=$1",
        "DELETE FROM decisions WHERE wedding_id=$1",
        "UPDATE decision_history SET current='{}' WHERE wedding_id=$1",
        "DELETE FROM decision_history WHERE wedding_id=$1",
      ])
        await expect(runtime.query(sql, [weddingId])).rejects.toMatchObject({
          code: "42501",
        });
      // Exercise the runtime role's actual scoped writes and invalidation,
      // including ON CONFLICT UPDATE, without granting membership mutation.
      const helperId = createUuidV7();
      await runtime.query(
        `INSERT INTO auth_user (id,name,email,email_verified,created_at,updated_at)
       VALUES ($1,'Helper','decision-helper@example.invalid',false,now(),now())`,
        [helperId],
      );
      await runtime.query(
        `INSERT INTO wedding_memberships(id,wedding_id,actor_id,role,permission_overrides)
        VALUES ($1,$2,$3,'helper','[{"area":"decisions","action":"edit","scope":"explicitly_shared","effect":"allow"}]')`,
        [createUuidV7(), weddingId, helperId],
      );
      const db = createTestDatabase(runtime);
      const authorize = (actorId: string, id?: string) =>
        authorizeWeddingServerOperation(
          { actorId },
          {
            action: "edit",
            weddingId,
            correlationId: randomUUID(),
            ...(id
              ? { resource: "existing", recordId: id }
              : { resource: "new", area: "decisions" }),
          },
          new DecisionAuthorizationState(db, weddingId),
        );
      const created = await createDecision(db, await authorize(userId), {
        requestId: randomUUID(),
        title: "Runtime role",
      });
      const share = async (shared: boolean, expectedVersion: number) =>
        decisionShares(db, await authorize(userId, created.id), created.id, {
          actorId: helperId,
          shared,
          expectedVersion,
        });
      await share(true, 0);
      expect(
        await updateDecision(
          db,
          await authorize(helperId, created.id),
          created.id,
          { expectedVersion: 1, status: "deferred" },
        ),
      ).toMatchObject({ version: 2 });
      await share(false, 1);
      await expect(authorize(helperId, created.id)).rejects.toThrow();
      const contactId = "019a27f0-67b7-7000-8000-000000000050";
      await runtime.query(
        `INSERT INTO wedding_contacts (id,wedding_id,creator_actor_id,request_id,request_fingerprint,name,types,methods,visibility)
         VALUES ($1,$2,$3,$4,$5,'Synthetic contact',ARRAY['vendor'],'[]'::jsonb,'shared')`,
        [contactId, weddingId, userId, randomUUID(), "a".repeat(64)],
      );
      await runtime.query(
        "UPDATE wedding_contacts SET name = 'Changed', emergency_selected = true, version = 2 WHERE id = $1",
        [contactId],
      );
      for (const statement of [
        "UPDATE wedding_contacts SET creator_actor_id = creator_actor_id WHERE id = $1",
        "UPDATE wedding_contacts SET wedding_id = wedding_id WHERE id = $1",
        "UPDATE wedding_contacts SET request_id = request_id WHERE id = $1",
        "DELETE FROM wedding_contacts WHERE id = $1",
        "INSERT INTO wedding_vendors (id,wedding_id) VALUES ($1,$1)",
        "UPDATE vendor_contact_links SET vendor_id=$1",
        "INSERT INTO vendor_record_relationships (wedding_id,vendor_id,actor_id,relationship) VALUES ($1,$1,$1,'assigned')",
      ])
        await expect(runtime.query(statement, [contactId])).rejects.toThrow(
          /permission denied/,
        );
      await expect(
        runtime.query(
          "UPDATE wedding_memberships SET role = 'planner' WHERE wedding_id = $1",
          [weddingId],
        ),
      ).rejects.toThrow(/permission denied/);
      await runtime.query(
        `UPDATE wedding_memberships
            SET last_opened_at = now(), updated_at = now()
          WHERE wedding_id = $1`,
        [weddingId],
      );
      for (const statement of [
        "UPDATE wedding_memberships SET status = 'revoked' WHERE wedding_id = $1",
        "UPDATE wedding_memberships SET permission_overrides = '[]'::jsonb WHERE wedding_id = $1",
        "UPDATE wedding_memberships SET permission_scope_version = permission_scope_version + 1 WHERE wedding_id = $1",
      ]) {
        await expect(runtime.query(statement, [weddingId])).rejects.toThrow(
          /permission denied/,
        );
      }
      const plannerId = "019a27f0-67b7-7000-8000-000000000014";
      await runtime.query(
        `INSERT INTO auth_user
          (id, name, email, email_verified, created_at, updated_at)
         VALUES ($1, 'Planner', 'planner@example.invalid', true, now(), now())`,
        [plannerId],
      );
      await runtime.query(
        `INSERT INTO wedding_memberships
          (id, wedding_id, actor_id, role, status, permission_overrides)
         VALUES ($1, $2, $3, 'planner', 'active', '[]'::jsonb)`,
        ["019a27f0-67b7-7000-8000-000000000015", weddingId, plannerId],
      );
      await expect(
        runtime.query(
          "UPDATE wedding_memberships SET status = 'revoked' WHERE actor_id = $1",
          [plannerId],
        ),
      ).rejects.toThrow(/permission denied/);
      await runtime.query(
        "UPDATE weddings SET name = 'Updated wedding', settings_version = 2 WHERE id = $1",
        [weddingId],
      );
      const invitationId = "019a27f0-67b7-7000-8000-000000000008";
      await runtime.query(
        `INSERT INTO wedding_invitations
          (id, wedding_id, invited_email, role, token_digest, status,
           issued_by_actor_id, expires_at, reminder_at)
         VALUES ($1, $2, 'partner@example.invalid', 'partner', $3, 'pending',
           $4, now() + interval '14 days', now() + interval '11 days')`,
        [invitationId, weddingId, "b".repeat(64), userId],
      );
      await runtime.query(
        `UPDATE wedding_invitations
            SET status = 'accepted', accepted_by_actor_id = $2,
                accepted_at = now(), updated_at = now()
          WHERE id = $1`,
        [invitationId, userId],
      );
      await expect(
        runtime.query(
          "UPDATE wedding_invitations SET invited_email = 'attacker@example.invalid' WHERE id = $1",
          [invitationId],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query("DELETE FROM wedding_invitations WHERE id = $1", [
          invitationId,
        ]),
      ).rejects.toThrow(/permission denied/);
      expect(
        (
          await runtime.query("SELECT name FROM weddings WHERE id = $1", [
            weddingId,
          ])
        ).rows[0]?.name,
      ).toBe("Updated wedding");
      await expect(
        runtime.query("DELETE FROM weddings WHERE id = $1", [weddingId]),
      ).rejects.toThrow(/permission denied/);
      const milestonePhaseId = "019a27f0-67b7-7000-8000-000000000016";
      const milestoneId = "019a27f0-67b7-7000-8000-000000000017";
      const alreadyTrashedMilestoneId = "019a27f0-67b7-7000-8000-000000000019";
      await runtime.query(
        `INSERT INTO milestone_phases
          (id, wedding_id, name, kind, status, position)
         VALUES ($1, $2, 'Venue', 'custom', 'active', 0)`,
        [milestonePhaseId, weddingId],
      );
      await runtime.query(
        `INSERT INTO planning_milestones
          (id, wedding_id, phase_id, title, planned_date, status, lifecycle)
         VALUES
           ($1, $3, $4, 'Venue confirmed', '2027-03-01',
             'in_progress', 'active'),
           ($2, $3, $4, 'Already trashed milestone', '2027-03-02',
             'not_started', 'active')`,
        [milestoneId, alreadyTrashedMilestoneId, weddingId, milestonePhaseId],
      );
      await runtime.query(
        `UPDATE planning_milestones
            SET lifecycle = 'trashed', trashed_at = now(), version = 2,
                updated_at = now()
          WHERE id = $1`,
        [alreadyTrashedMilestoneId],
      );
      await runtime.query(
        `UPDATE milestone_phases
            SET status = 'trashed', trashed_at = now(), version = 2,
                updated_at = now()
          WHERE id = $1`,
        [milestonePhaseId],
      );
      expect(
        (
          await runtime.query(
            `SELECT phase_id, restorable_phase_id, version
               FROM planning_milestones WHERE id = $1`,
            [milestoneId],
          )
        ).rows[0],
      ).toEqual({
        phase_id: null,
        restorable_phase_id: milestonePhaseId,
        version: 2,
      });
      expect(
        (
          await runtime.query(
            `SELECT lifecycle, phase_id, restorable_phase_id, version
               FROM planning_milestones WHERE id = $1`,
            [alreadyTrashedMilestoneId],
          )
        ).rows[0],
      ).toEqual({
        lifecycle: "trashed",
        phase_id: null,
        restorable_phase_id: milestonePhaseId,
        version: 3,
      });
      await runtime.query(
        `UPDATE planning_milestones
            SET lifecycle = 'trashed', trashed_at = now(), version = 3,
                updated_at = now()
          WHERE id = $1`,
        [milestoneId],
      );
      await expect(
        runtime.query(
          `UPDATE planning_milestones
              SET title = 'Mutated in trash', version = 4, updated_at = now()
            WHERE id = $1`,
          [milestoneId],
        ),
      ).rejects.toThrow(/trashed planning milestone is immutable/);
      await runtime.query(
        `UPDATE milestone_phases
            SET status = 'active', trashed_at = NULL, version = 3,
                updated_at = now()
          WHERE id = $1`,
        [milestonePhaseId],
      );
      expect(
        (
          await runtime.query(
            `SELECT lifecycle, phase_id, restorable_phase_id, version
               FROM planning_milestones
              WHERE id IN ($1, $2)
              ORDER BY id`,
            [milestoneId, alreadyTrashedMilestoneId],
          )
        ).rows,
      ).toEqual([
        {
          lifecycle: "trashed",
          phase_id: milestonePhaseId,
          restorable_phase_id: null,
          version: 4,
        },
        {
          lifecycle: "trashed",
          phase_id: milestonePhaseId,
          restorable_phase_id: null,
          version: 4,
        },
      ]);
      await runtime.query(
        `UPDATE planning_milestones
            SET lifecycle = 'active', trashed_at = NULL, version = 5,
                updated_at = now()
          WHERE id = $1`,
        [milestoneId],
      );
      expect(
        (
          await runtime.query(
            `SELECT phase_id, restorable_phase_id, title, status, version
               FROM planning_milestones WHERE id = $1`,
            [milestoneId],
          )
        ).rows[0],
      ).toEqual({
        phase_id: milestonePhaseId,
        restorable_phase_id: null,
        title: "Venue confirmed",
        status: "in_progress",
        version: 5,
      });
      const taskId = "019a27f0-67b7-7000-8000-000000000018";
      await runtime.query(
        `INSERT INTO planning_tasks
          (id, wedding_id, title, status, lifecycle)
         VALUES ($1, $2, 'Preserved task', 'in_progress', 'active')`,
        [taskId, weddingId],
      );
      const checklistItemId = "019a27f0-67b7-7000-8000-000000000019";
      await runtime.query(
        `INSERT INTO planning_task_checklist_items
          (id, wedding_id, task_id, label, completed, position)
         VALUES ($1, $2, $3, 'Preserved checklist item', false, 0)`,
        [checklistItemId, weddingId, taskId],
      );
      await runtime.query(
        `UPDATE planning_tasks
            SET lifecycle = 'archived', archived_at = now(), version = 2,
                updated_at = now()
          WHERE id = $1`,
        [taskId],
      );
      await expect(
        runtime.query(
          `UPDATE planning_tasks
              SET title = 'Mutated in archive', version = 3,
                  updated_at = now()
            WHERE id = $1`,
          [taskId],
        ),
      ).rejects.toThrow(/archived planning task is immutable/);
      await expect(
        runtime.query(
          "DELETE FROM planning_task_checklist_items WHERE id = $1",
          [checklistItemId],
        ),
      ).rejects.toThrow(/archived planning task interactions are immutable/);
      await expect(
        runtime.query(
          `INSERT INTO planning_task_checklist_items
            (id, wedding_id, task_id, label, completed, position)
           VALUES ($1, $2, $3, 'Injected after archive', false, 1)`,
          [randomUUID(), weddingId, taskId],
        ),
      ).rejects.toThrow(/archived planning task interactions are immutable/);
      const organizationId = "019a27f0-67b7-7000-8000-000000000009";
      await runtime.query(
        `INSERT INTO organizations
          (id, name, creator_actor_id, creation_request_id,
           creation_request_fingerprint)
         VALUES ($1, 'Synthetic organization', $2, $3, $4)`,
        [organizationId, userId, randomUUID(), "c".repeat(64)],
      );
      const organizationMembershipId = "019a27f0-67b7-7000-8000-000000000010";
      await runtime.query(
        `INSERT INTO organization_memberships
          (id, organization_id, actor_id, role, status, permission_overrides)
         VALUES ($1, $2, $3, 'owner', 'active', '[]'::jsonb)`,
        [organizationMembershipId, organizationId, userId],
      );
      await expect(
        runtime.query(
          `UPDATE organization_memberships
              SET status = 'revoked', deactivated_at = now(),
                  permission_scope_version = 2, updated_at = now()
            WHERE id = $1`,
          [organizationMembershipId],
        ),
      ).rejects.toThrow(/organization_memberships_owner_immutable/);
      const managerId = "019a27f0-67b7-7000-8000-000000000012";
      await runtime.query(
        `INSERT INTO auth_user
          (id, name, email, email_verified, created_at, updated_at)
         VALUES ($1, 'Organization manager', 'manager@example.invalid', true, now(), now())`,
        [managerId],
      );
      const managerMembershipId = "019a27f0-67b7-7000-8000-000000000013";
      await expect(
        runtime.query(
          `INSERT INTO organization_memberships
            (id, organization_id, actor_id, role, status, permission_overrides)
           VALUES ($1, $2, $3, 'owner', 'active', '[]'::jsonb)`,
          [managerMembershipId, organizationId, managerId],
        ),
      ).rejects.toThrow(/organization_memberships_owner_unique_idx/);
      await runtime.query(
        `INSERT INTO organization_memberships
          (id, organization_id, actor_id, role, status, permission_overrides)
         VALUES ($1, $2, $3, 'manager', 'active', '[]'::jsonb)`,
        [managerMembershipId, organizationId, managerId],
      );
      await runtime.query(
        `UPDATE organization_memberships
            SET status = 'revoked', deactivated_at = now(),
                permission_scope_version = 2, updated_at = now()
          WHERE id = $1`,
        [managerMembershipId],
      );
      await expect(
        runtime.query(
          "UPDATE organization_memberships SET role = 'manager' WHERE id = $1",
          [organizationMembershipId],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query(
          "UPDATE organization_memberships SET actor_id = $2 WHERE id = $1",
          [organizationMembershipId, randomUUID()],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query(
          "UPDATE organization_memberships SET permission_overrides = '[]'::jsonb WHERE id = $1",
          [organizationMembershipId],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query("DELETE FROM organization_memberships WHERE id = $1", [
          organizationMembershipId,
        ]),
      ).rejects.toThrow(/permission denied/);
      const organizationInvitationId = "019a27f0-67b7-7000-8000-000000000011";
      await runtime.query(
        `INSERT INTO organization_invitations
          (id, organization_id, invited_email, role, token_digest, status,
           issued_by_actor_id, issuance_request_id,
           issuance_request_fingerprint, expires_at, reminder_at)
         VALUES ($1, $2, 'staff@example.invalid', 'employee', $3, 'pending',
           $4, $5, $6, now() + interval '14 days', now() + interval '11 days')`,
        [
          organizationInvitationId,
          organizationId,
          "d".repeat(64),
          userId,
          randomUUID(),
          "e".repeat(64),
        ],
      );
      await runtime.query(
        `UPDATE organization_invitations
            SET status = 'accepted', accepted_by_actor_id = $2,
                accepted_at = now(), updated_at = now()
          WHERE id = $1`,
        [organizationInvitationId, userId],
      );
      await expect(
        runtime.query(
          "UPDATE organization_invitations SET invited_email = 'attacker@example.invalid' WHERE id = $1",
          [organizationInvitationId],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query(
          "UPDATE organization_invitations SET expires_at = now() + interval '1 year' WHERE id = $1",
          [organizationInvitationId],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query(
          "UPDATE organization_invitations SET issuance_request_id = $2 WHERE id = $1",
          [organizationInvitationId, randomUUID()],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query(
          "UPDATE organization_invitations SET issuance_request_fingerprint = $2 WHERE id = $1",
          [organizationInvitationId, "f".repeat(64)],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query("DELETE FROM organization_invitations WHERE id = $1", [
          organizationInvitationId,
        ]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query(
          "UPDATE organizations SET name = 'Attacker organization' WHERE id = $1",
          [organizationId],
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        runtime.query("DELETE FROM organizations WHERE id = $1", [
          organizationId,
        ]),
      ).rejects.toThrow(/permission denied/);
      const privateNoteId = "019a27f0-67b7-7000-8000-000000000016";
      await runtime.query(
        `INSERT INTO organization_private_notes
          (id, organization_id, wedding_id, created_by_membership_id,
           title, body)
         VALUES ($1, $2, $3, $4, 'Active note', 'Private body')`,
        [privateNoteId, organizationId, weddingId, organizationMembershipId],
      );
      await runtime.query(
        `UPDATE organization_private_notes
            SET title = 'Edited active note', body = 'Edited private body',
                updated_at = now()
          WHERE id = $1`,
        [privateNoteId],
      );
      await runtime.query(
        `UPDATE organization_private_notes
            SET status = 'archived', archived_at = now(), updated_at = now()
          WHERE id = $1`,
        [privateNoteId],
      );
      for (const statement of [
        "UPDATE organization_private_notes SET title = 'Changed after archive' WHERE id = $1",
        "UPDATE organization_private_notes SET body = 'Changed after archive' WHERE id = $1",
        "UPDATE organization_private_notes SET status = 'active', archived_at = NULL WHERE id = $1",
        "UPDATE organization_private_notes SET archived_at = now() + interval '1 day' WHERE id = $1",
        "UPDATE organization_private_notes SET updated_at = now() + interval '1 day' WHERE id = $1",
      ]) {
        await expect(runtime.query(statement, [privateNoteId])).rejects.toThrow(
          /archived organization private notes are immutable/,
        );
      }
      for (const [statement, immutableValue] of [
        [
          "UPDATE organization_private_notes SET organization_id = $2 WHERE id = $1",
          organizationId,
        ],
        [
          "UPDATE organization_private_notes SET wedding_id = $2 WHERE id = $1",
          weddingId,
        ],
        [
          "UPDATE organization_private_notes SET created_by_membership_id = $2 WHERE id = $1",
          organizationMembershipId,
        ],
      ] as const) {
        await expect(
          runtime.query(statement, [privateNoteId, immutableValue]),
        ).rejects.toThrow(/permission denied/);
      }
      await expect(
        runtime.query("DELETE FROM organization_private_notes WHERE id = $1", [
          privateNoteId,
        ]),
      ).rejects.toThrow(/permission denied/);
      await runtime.query(
        `INSERT INTO audit_events
          (event_id, event_type, schema_version, occurred_at, actor_id,
           wedding_id, correlation_id, subject_type, subject_id, metadata)
         VALUES
          ($1, 'test.created', 1, now(),
           '019a27f0-67b7-7000-8000-000000000003',
           '019a27f0-67b7-7000-8000-000000000004',
           '019a27f0-67b7-7000-8000-000000000005', 'test',
           '019a27f0-67b7-7000-8000-000000000006', '{}'::jsonb)`,
        [randomUUID()],
      );
      await expect(runtime.query("SELECT * FROM audit_events")).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await runtime.end();
    }

    const denied = new Client({ connectionString: runtimeUrl() });
    await denied.connect();
    try {
      await expect(
        denied.query("SELECT * FROM schema_metadata"),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await denied.end();
    }
    const journalDenied = new Client({ connectionString: runtimeUrl() });
    await journalDenied.connect();
    try {
      await expect(
        journalDenied.query('SELECT * FROM "drizzle"."__drizzle_migrations"'),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await journalDenied.end();
    }
    const futureDenied = new Client({ connectionString: runtimeUrl() });
    await futureDenied.connect();
    try {
      await expect(
        futureDenied.query(
          "INSERT INTO future_runtime_table (id) VALUES ($1)",
          [randomUUID()],
        ),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await futureDenied.end();
    }
  });

  it("fails verification when the archived-note guard drifts", async () => {
    const admin = await administrator();
    try {
      await admin.query(
        'ALTER FUNCTION "reject_archived_organization_private_note_update"() RESET search_path',
      );
    } finally {
      await admin.end();
    }
    await expect(runPersistentMigration(config("verify"))).rejects.toThrow(
      "archived private note guard mismatch",
    );
    const restore = await administrator();
    try {
      await restore.query(
        'ALTER FUNCTION "reject_archived_organization_private_note_update"() SET search_path TO pg_catalog',
      );
    } finally {
      await restore.end();
    }
    await expect(
      runPersistentMigration(config("verify")),
    ).resolves.toBeUndefined();
  });

  it("rejects a disabled vendor access lock until the trigger is restored", async () => {
    const admin = await administrator();
    try {
      await admin.query(
        "ALTER TABLE vendor_record_relationships DISABLE TRIGGER vendor_record_relationships_access_lock",
      );
      await expect(runPersistentMigration(config("verify"))).rejects.toThrow(
        "vendor access guard mismatch",
      );
    } finally {
      await admin.query(
        "ALTER TABLE vendor_record_relationships ENABLE TRIGGER vendor_record_relationships_access_lock",
      );
      await admin.end();
    }
    await expect(
      runPersistentMigration(config("verify")),
    ).resolves.toBeUndefined();
  });

  it("fails verification when a planning lifecycle guard drifts", async () => {
    const admin = await administrator();
    try {
      await admin.query(
        'ALTER FUNCTION "vowora_guard_planning_milestone_lifecycle"() RESET search_path',
      );
    } finally {
      await admin.end();
    }
    await expect(runPersistentMigration(config("verify"))).rejects.toThrow(
      "planning lifecycle guards mismatch",
    );
    const restore = await administrator();
    try {
      await restore.query(
        'ALTER FUNCTION "vowora_guard_planning_milestone_lifecycle"() SET search_path TO pg_catalog',
      );
    } finally {
      await restore.end();
    }
    await expect(
      runPersistentMigration(config("verify")),
    ).resolves.toBeUndefined();
  });

  it("detects and reconciles privilege drift on every supported object class", async () => {
    const admin = await administrator();
    try {
      await admin.query(
        `CREATE SEQUENCE IF NOT EXISTS future_runtime_sequence`,
      );
      await admin.query(
        `CREATE OR REPLACE FUNCTION future_runtime_function() RETURNS integer
         LANGUAGE sql AS 'SELECT 1'`,
      );
      await admin.query(
        `CREATE OR REPLACE PROCEDURE future_runtime_procedure()
         LANGUAGE sql AS 'SELECT 1'`,
      );
    } finally {
      await admin.end();
    }
    await expect(
      runPersistentMigration(config("verify")),
    ).resolves.toBeUndefined();

    const driftCases: ReadonlyArray<{
      readonly grant: string;
      readonly reason: string;
    }> = [
      {
        grant: `GRANT SELECT ON future_runtime_table TO "${runtimeRole}"`,
        reason: "runtime table privileges mismatch",
      },
      {
        grant: `GRANT UPDATE (id) ON future_runtime_table TO "${runtimeRole}"`,
        reason: "runtime column privileges mismatch",
      },
      {
        grant: `GRANT MAINTAIN ON future_runtime_table TO "${runtimeRole}"`,
        reason: "runtime table privileges mismatch",
      },
      {
        grant: `GRANT USAGE ON SEQUENCE future_runtime_sequence TO "${runtimeRole}"`,
        reason: "runtime sequence privileges mismatch",
      },
      {
        grant: `GRANT EXECUTE ON FUNCTION future_runtime_function() TO "${runtimeRole}"`,
        reason: "runtime routine privileges mismatch",
      },
      {
        grant: `GRANT EXECUTE ON PROCEDURE future_runtime_procedure() TO "${runtimeRole}"`,
        reason: "runtime routine privileges mismatch",
      },
      {
        grant: "GRANT SELECT ON future_runtime_table TO PUBLIC",
        reason: "runtime table privileges mismatch",
      },
      {
        grant: `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO "${runtimeRole}"`,
        reason: "runtime default privileges mismatch",
      },
      {
        grant: `ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO "${runtimeRole}"`,
        reason: "runtime default privileges mismatch",
      },
      {
        grant: `ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON ROUTINES TO "${runtimeRole}"`,
        reason: "runtime default privileges mismatch",
      },
    ];

    for (const drift of driftCases) {
      const grant = await administrator();
      try {
        await grant.query(drift.grant);
      } finally {
        await grant.end();
      }
      await expect(runPersistentMigration(config("verify"))).rejects.toThrow(
        drift.reason,
      );
      await expect(
        runPersistentMigration(config("apply")),
      ).resolves.toBeUndefined();
    }
  });

  it("fails closed while another persistent migration owns the lock", async () => {
    const client = await administrator();
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
        lockName,
      ]);
      await expect(runPersistentMigration(config("verify"))).rejects.toThrow(
        "another migration is running",
      );
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [
        lockName,
      ]);
      await client.end();
    }
  });

  it("authenticates the runtime credential during verification", async () => {
    const wrongRuntime = new URL(runtimeUrl());
    wrongRuntime.password = "wrong-synthetic-password";
    const wrongPassword = parsePersistentMigrationConfig({
      target: "staging",
      mode: "verify",
      environment: {
        DATABASE_MIGRATION_URL: migrationUrl,
        DATABASE_URL: wrongRuntime.toString(),
      },
    });
    await expect(runPersistentMigration(wrongPassword)).rejects.toThrow(
      "runtime connection failed",
    );
  });
});
