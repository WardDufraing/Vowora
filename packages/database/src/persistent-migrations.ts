import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import pg from "pg";

import type { PersistentMigrationConfig } from "./persistent-migration-config.js";
import * as schema from "./schema.js";

const { Client } = pg;
const lockName = "vowora:persistent-migrations:v1";
const journalSchema = "drizzle";
const journalTable = "__drizzle_migrations";
const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

const authTables = [
  "auth_user",
  "auth_account",
  "auth_session",
  "auth_verification",
] as const;
const appendOnlyTables = ["audit_events", "outbox_events"] as const;
const weddingMutableTables = ["weddings"] as const;
const weddingMembershipTables = ["wedding_memberships"] as const;
const weddingInvitationTables = ["wedding_invitations"] as const;
const organizationTables = ["organizations"] as const;
const organizationMembershipTables = ["organization_memberships"] as const;
const organizationInvitationTables = ["organization_invitations"] as const;
const plannerAssignmentTables = [
  "wedding_organization_invitations",
  "wedding_organization_accesses",
  "wedding_organization_staff_assignments",
  "wedding_organization_staff_restrictions",
] as const;
const plannerPrivateTables = [
  "wedding_organization_handovers",
  "organization_private_notes",
] as const;
const planningTables = [
  "planning_deletion_requests",
  "milestone_task_links",
  "timeline_day_orders",
  "planning_starter_entries",
  "task_phases",
  "milestone_phases",
  "planning_tasks",
  "planning_milestones",
  "planning_task_checklist_items",
  "planning_task_collaborators",
  "planning_task_dependencies",
] as const;
const planningInteractionTables = [
  "milestone_task_links",
  "planning_task_checklist_items",
  "planning_task_collaborators",
  "planning_task_dependencies",
] as const;
const decisionColumns: Record<string, string[]> = {
  decision_shares: ["version", "shared"],
  decisions: [
    "title",
    "status",
    "due_date",
    "reminder_date",
    "options",
    "outcome",
    "category_id",
    "restorable_category_id",
    "guest_group_id",
    "version",
  ],
  decision_categories: ["name", "hidden", "position", "expires_at", "version"],
  decision_history: [],
};
const guestMutableColumns = [
  "details",
  "name",
  "adults",
  "children",
  "confirmed",
  "version",
];
const contactMutableColumns = [
  "name",
  "role",
  "company",
  "address",
  "notes",
  "types",
  "methods",
  "visibility",
  "archived",
  "emergency_selected",
  "version",
] as const;
const allApplicationTables = [
  "schema_metadata",
  "decisions",
  "decision_categories",
  "decision_history",
  "decision_shares",
  "guest_groups",
  "guest_activity",
  "guest_catalogs",
  "wedding_contacts",
  "contact_appointments",
  "wedding_vendors",
  "vendor_contact_links",
  "vendor_record_relationships",
  ...appendOnlyTables,
  ...authTables,
  ...weddingMutableTables,
  ...weddingMembershipTables,
  ...weddingInvitationTables,
  ...organizationTables,
  ...organizationMembershipTables,
  ...organizationInvitationTables,
  ...plannerAssignmentTables,
  ...plannerPrivateTables,
  ...planningTables,
] as const;
const tablePrivileges = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
  "MAINTAIN",
] as const;
const columnPrivileges = ["SELECT", "INSERT", "UPDATE", "REFERENCES"] as const;
const sequencePrivileges = ["USAGE", "SELECT", "UPDATE"] as const;
const archivedPrivateNoteGuardBody =
  "BEGIN IF OLD.status = 'archived' THEN RAISE EXCEPTION 'archived organization private notes are immutable' USING ERRCODE = '55000'; END IF; RETURN NEW; END;";
const planningLifecycleGuardBodies = {
  vowora_apply_milestone_phase_lifecycle:
    "BEGIN IF OLD.kind = 'custom' AND OLD.status IS DISTINCT FROM NEW.status THEN IF NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'milestone phase lifecycle change requires the next version' USING ERRCODE = '23514'; END IF; IF NEW.status = 'trashed' THEN EXECUTE pg_catalog.format( 'UPDATE %I.planning_milestones SET phase_id = NULL, restorable_phase_id = $2, version = version + 1, updated_at = $3 WHERE wedding_id = $1 AND phase_id = $2', TG_TABLE_SCHEMA ) USING OLD.wedding_id, OLD.id, NEW.updated_at; ELSIF OLD.status = 'trashed' AND NEW.status = 'active' THEN EXECUTE pg_catalog.format( 'UPDATE %I.planning_milestones SET phase_id = $2, restorable_phase_id = NULL, version = version + 1, updated_at = $3 WHERE wedding_id = $1 AND restorable_phase_id = $2 AND phase_id IS NULL', TG_TABLE_SCHEMA ) USING OLD.wedding_id, OLD.id, NEW.updated_at; EXECUTE pg_catalog.format( 'UPDATE %I.planning_milestones SET restorable_phase_id = NULL, updated_at = $3 WHERE wedding_id = $1 AND restorable_phase_id = $2', TG_TABLE_SCHEMA ) USING OLD.wedding_id, OLD.id, NEW.updated_at; END IF; END IF; RETURN NULL; END;",
  vowora_guard_planning_milestone_lifecycle:
    "BEGIN IF OLD.lifecycle = 'trashed' THEN IF pg_catalog.pg_trigger_depth() > 1 AND NEW.lifecycle = 'trashed' THEN IF NEW.trashed_at IS DISTINCT FROM OLD.trashed_at OR NEW.title IS DISTINCT FROM OLD.title OR NEW.description IS DISTINCT FROM OLD.description OR NEW.planned_date IS DISTINCT FROM OLD.planned_date OR NEW.status IS DISTINCT FROM OLD.status OR NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'phase lifecycle must preserve trashed planning milestone contents' USING ERRCODE = '23514'; END IF; ELSIF NEW.lifecycle <> 'active' OR NEW.trashed_at IS NOT NULL OR NEW.phase_id IS DISTINCT FROM OLD.phase_id OR NEW.restorable_phase_id IS DISTINCT FROM OLD.restorable_phase_id OR NEW.title IS DISTINCT FROM OLD.title OR NEW.description IS DISTINCT FROM OLD.description OR NEW.planned_date IS DISTINCT FROM OLD.planned_date OR NEW.status IS DISTINCT FROM OLD.status OR NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'trashed planning milestone is immutable except for restore' USING ERRCODE = '23514'; END IF; ELSIF NEW.lifecycle = 'trashed' THEN IF NEW.trashed_at IS NULL OR NEW.phase_id IS DISTINCT FROM OLD.phase_id OR NEW.restorable_phase_id IS DISTINCT FROM OLD.restorable_phase_id OR NEW.title IS DISTINCT FROM OLD.title OR NEW.description IS DISTINCT FROM OLD.description OR NEW.planned_date IS DISTINCT FROM OLD.planned_date OR NEW.status IS DISTINCT FROM OLD.status OR NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'planning milestone trash must preserve milestone contents' USING ERRCODE = '23514'; END IF; END IF; RETURN NEW; END;",
  vowora_guard_planning_task_lifecycle:
    "BEGIN IF OLD.lifecycle = 'archived' THEN IF NEW.lifecycle <> 'active' OR NEW.archived_at IS NOT NULL OR NEW.phase_id IS DISTINCT FROM OLD.phase_id OR NEW.owner_membership_id IS DISTINCT FROM OLD.owner_membership_id OR NEW.title IS DISTINCT FROM OLD.title OR NEW.description IS DISTINCT FROM OLD.description OR NEW.due_date IS DISTINCT FROM OLD.due_date OR NEW.reminder_date IS DISTINCT FROM OLD.reminder_date OR NEW.status IS DISTINCT FROM OLD.status OR NEW.blocked_reason IS DISTINCT FROM OLD.blocked_reason OR NEW.completed_at IS DISTINCT FROM OLD.completed_at OR NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'archived planning task is immutable except for restore' USING ERRCODE = '23514'; END IF; ELSIF NEW.lifecycle = 'archived' THEN IF NEW.archived_at IS NULL OR NEW.phase_id IS DISTINCT FROM OLD.phase_id OR NEW.owner_membership_id IS DISTINCT FROM OLD.owner_membership_id OR NEW.title IS DISTINCT FROM OLD.title OR NEW.description IS DISTINCT FROM OLD.description OR NEW.due_date IS DISTINCT FROM OLD.due_date OR NEW.reminder_date IS DISTINCT FROM OLD.reminder_date OR NEW.status IS DISTINCT FROM OLD.status OR NEW.blocked_reason IS DISTINCT FROM OLD.blocked_reason OR NEW.completed_at IS DISTINCT FROM OLD.completed_at OR NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'planning task archive must preserve task contents' USING ERRCODE = '23514'; END IF; END IF; RETURN NEW; END;",
  vowora_guard_planning_task_dependency_cycle:
    "DECLARE has_cycle boolean; excluded_dependency_id uuid; BEGIN PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.wedding_id::text, 808)); IF TG_OP = 'UPDATE' THEN excluded_dependency_id := OLD.id; END IF; EXECUTE pg_catalog.format( 'WITH RECURSIVE ancestors(id) AS ( SELECT $1::uuid UNION SELECT dependency.prerequisite_task_id FROM %I.planning_task_dependencies AS dependency JOIN ancestors ON dependency.task_id = ancestors.id WHERE dependency.wedding_id = $2::uuid AND ($3::uuid IS NULL OR dependency.id <> $3::uuid) ) SELECT EXISTS(SELECT 1 FROM ancestors WHERE id = $4::uuid)', TG_TABLE_SCHEMA ) INTO has_cycle USING NEW.prerequisite_task_id, NEW.wedding_id, excluded_dependency_id, NEW.task_id; IF has_cycle THEN RAISE EXCEPTION 'planning task dependency cycle is not allowed' USING ERRCODE = '23514'; END IF; RETURN NEW; END;",
  vowora_guard_planning_task_interaction_lifecycle:
    "DECLARE target_wedding_id uuid; target_task_id uuid; parent_lifecycle text; BEGIN IF TG_OP = 'DELETE' THEN target_wedding_id := OLD.wedding_id; target_task_id := OLD.task_id; ELSE target_wedding_id := NEW.wedding_id; target_task_id := NEW.task_id; END IF; IF TG_OP = 'UPDATE' AND ( NEW.wedding_id IS DISTINCT FROM OLD.wedding_id OR NEW.task_id IS DISTINCT FROM OLD.task_id ) THEN RAISE EXCEPTION 'planning task interaction parent is immutable' USING ERRCODE = '23514'; END IF; EXECUTE pg_catalog.format( 'SELECT lifecycle FROM %I.planning_tasks WHERE wedding_id = $1 AND id = $2', TG_TABLE_SCHEMA ) INTO parent_lifecycle USING target_wedding_id, target_task_id; IF parent_lifecycle IS DISTINCT FROM 'active' THEN RAISE EXCEPTION 'archived planning task interactions are immutable' USING ERRCODE = '23514'; END IF; IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW; END;",
} as const;

export class PersistentMigrationError extends Error {
  constructor(readonly reason: string) {
    super(`Persistent migration failed: ${reason}`);
    this.name = "PersistentMigrationError";
  }
}

function quoteIdentifier(identifier: string): string {
  if (!identifier || identifier.includes("\0")) {
    throw new PersistentMigrationError("invalid runtime identity");
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

function expectedTablePrivileges(schemaName: string, tableName: string) {
  if (schemaName !== "public") return new Set<string>();
  if ((authTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT", "UPDATE", "DELETE"]);
  }
  if ((appendOnlyTables as readonly string[]).includes(tableName)) {
    return new Set(["INSERT"]);
  }
  if ((weddingMutableTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT", "UPDATE"]);
  }
  if ((weddingMembershipTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT"]);
  }
  if ((weddingInvitationTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT"]);
  }
  if ((organizationTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT"]);
  }
  if ((organizationMembershipTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT"]);
  }
  if ((organizationInvitationTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT"]);
  }
  if ((plannerAssignmentTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT"]);
  }
  if ((plannerPrivateTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT"]);
  }
  if (tableName === "vendor_contact_links")
    return new Set(["SELECT", "INSERT"]);
  if (
    tableName === "wedding_vendors" ||
    tableName === "vendor_record_relationships"
  )
    return new Set(["SELECT"]);
  if (tableName === "contact_appointments")
    return new Set(["SELECT", "INSERT", "DELETE"]);
  if (Object.hasOwn(decisionColumns, tableName))
    return new Set([
      "SELECT",
      "INSERT",
      ...(tableName === "decision_categories" ? ["DELETE"] : []),
    ]);
  if (
    tableName === "guest_groups" ||
    tableName === "guest_activity" ||
    tableName === "guest_catalogs"
  )
    return new Set(["SELECT", "INSERT"]);
  if (tableName === "wedding_contacts") return new Set(["SELECT", "INSERT"]);
  if ((planningTables as readonly string[]).includes(tableName)) {
    return new Set([
      "SELECT",
      "INSERT",
      ...((planningInteractionTables as readonly string[]).includes(tableName)
        ? ["DELETE"]
        : []),
    ]);
  }
  return new Set<string>();
}

function expectedColumnPrivileges(
  schemaName: string,
  tableName: string,
  columnName: string,
) {
  if (schemaName !== "public") return new Set<string>();
  if ((authTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT", "UPDATE"]);
  }
  if ((appendOnlyTables as readonly string[]).includes(tableName)) {
    return new Set(["INSERT"]);
  }
  if ((weddingMutableTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT", "UPDATE"]);
  }
  if ((weddingMembershipTables as readonly string[]).includes(tableName)) {
    return new Set([
      "SELECT",
      "INSERT",
      ...(["last_opened_at", "updated_at"].includes(columnName)
        ? ["UPDATE"]
        : []),
    ]);
  }
  if ((weddingInvitationTables as readonly string[]).includes(tableName)) {
    return new Set([
      "SELECT",
      "INSERT",
      ...([
        "status",
        "accepted_by_actor_id",
        "accepted_at",
        "revoked_at",
        "replaced_by_invitation_id",
        "updated_at",
      ].includes(columnName)
        ? ["UPDATE"]
        : []),
    ]);
  }
  if ((organizationTables as readonly string[]).includes(tableName)) {
    return new Set(["SELECT", "INSERT"]);
  }
  if ((organizationMembershipTables as readonly string[]).includes(tableName)) {
    return new Set([
      "SELECT",
      "INSERT",
      ...([
        "status",
        "permission_scope_version",
        "deactivated_at",
        "updated_at",
      ].includes(columnName)
        ? ["UPDATE"]
        : []),
    ]);
  }
  if ((organizationInvitationTables as readonly string[]).includes(tableName)) {
    return new Set([
      "SELECT",
      "INSERT",
      ...([
        "status",
        "accepted_by_actor_id",
        "accepted_at",
        "revoked_at",
        "replaced_by_invitation_id",
        "updated_at",
      ].includes(columnName)
        ? ["UPDATE"]
        : []),
    ]);
  }
  if ((plannerAssignmentTables as readonly string[]).includes(tableName)) {
    const mutable: Readonly<Record<string, readonly string[]>> = {
      wedding_organization_invitations: [
        "status",
        "accepted_by_actor_id",
        "rejected_by_actor_id",
        "revoked_by_actor_id",
        "accepted_at",
        "rejected_at",
        "revoked_at",
        "replaced_by_invitation_id",
        "updated_at",
      ],
      wedding_organization_accesses: [
        "status",
        "permission_scope_version",
        "revoked_by_actor_id",
        "revoked_at",
        "updated_at",
      ],
      wedding_organization_staff_assignments: [
        "status",
        "is_lead",
        "permission_overrides",
        "permission_scope_version",
        "revoked_at",
        "absence_starts_at",
        "absence_ends_at",
        "updated_at",
      ],
      wedding_organization_staff_restrictions: [
        "status",
        "changed_by_actor_id",
        "blocked_at",
        "lifted_at",
        "updated_at",
      ],
    };
    return new Set([
      "SELECT",
      "INSERT",
      ...((mutable[tableName] ?? []).includes(columnName) ? ["UPDATE"] : []),
    ]);
  }
  if ((plannerPrivateTables as readonly string[]).includes(tableName)) {
    const mutable = ["title", "body", "status", "archived_at", "updated_at"];
    return new Set([
      "SELECT",
      "INSERT",
      ...(tableName === "organization_private_notes" &&
      mutable.includes(columnName)
        ? ["UPDATE"]
        : []),
    ]);
  }
  if (tableName === "vendor_contact_links")
    return new Set([
      "SELECT",
      "INSERT",
      ...(["role", "linked", "is_primary", "is_wedding_day"].includes(
        columnName,
      )
        ? ["UPDATE"]
        : []),
    ]);
  if (tableName === "wedding_vendors" && columnName === "contact_version")
    return new Set(["SELECT", "UPDATE"]);
  if (
    tableName === "wedding_vendors" ||
    tableName === "vendor_record_relationships"
  )
    return new Set(["SELECT"]);
  if (tableName === "contact_appointments")
    return new Set(["SELECT", "INSERT"]);
  if (Object.hasOwn(decisionColumns, tableName))
    return new Set([
      "SELECT",
      "INSERT",
      ...(decisionColumns[tableName]!.includes(columnName) ? ["UPDATE"] : []),
    ]);
  if (tableName === "guest_catalogs")
    return new Set([
      "SELECT",
      "INSERT",
      ...(columnName === "wedding_id" ? [] : ["UPDATE"]),
    ]);
  if (tableName === "guest_activity") return new Set(["SELECT", "INSERT"]);
  if (tableName === "guest_groups")
    return new Set([
      "SELECT",
      "INSERT",
      ...(guestMutableColumns.includes(columnName) ? ["UPDATE"] : []),
    ]);
  if (tableName === "wedding_contacts")
    return new Set([
      "SELECT",
      "INSERT",
      ...((contactMutableColumns as readonly string[]).includes(columnName)
        ? ["UPDATE"]
        : []),
    ]);
  if ((planningTables as readonly string[]).includes(tableName)) {
    const mutable: Readonly<Record<string, readonly string[]>> = {
      timeline_day_orders: ["record_ids", "version"],
      planning_starter_entries: ["suggested_date", "custom_date"],
      task_phases: ["name", "position", "version", "updated_at"],
      milestone_phases: [
        "name",
        "status",
        "trashed_at",
        "position",
        "version",
        "updated_at",
      ],
      planning_tasks: [
        "phase_id",
        "owner_membership_id",
        "title",
        "description",
        "due_date",
        "reminder_date",
        "status",
        "blocked_reason",
        "lifecycle",
        "archived_at",
        "completed_at",
        "version",
        "updated_at",
      ],
      planning_milestones: [
        "phase_id",
        "restorable_phase_id",
        "title",
        "description",
        "planned_date",
        "status",
        "lifecycle",
        "trashed_at",
        "version",
        "updated_at",
      ],
    };
    return new Set([
      "SELECT",
      "INSERT",
      ...((mutable[tableName] ?? []).includes(columnName) ? ["UPDATE"] : []),
    ]);
  }
  return new Set<string>();
}

async function revokeColumnPrivileges(
  client: InstanceType<typeof Client>,
  grantee: string,
): Promise<void> {
  const relations = await client.query<{
    schema_name: string;
    relation_name: string;
    columns: string[];
  }>(
    `SELECT namespace.nspname AS schema_name,
            relation.relname AS relation_name,
            json_agg(attribute.attname ORDER BY attribute.attnum) AS columns
       FROM pg_class relation
       JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
       JOIN pg_attribute attribute ON attribute.attrelid = relation.oid
      WHERE namespace.nspname IN ('public', $1)
        AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND attribute.attnum > 0
        AND NOT attribute.attisdropped
      GROUP BY namespace.nspname, relation.relname`,
    [journalSchema],
  );
  const quotedGrantee =
    grantee === "PUBLIC" ? grantee : quoteIdentifier(grantee);
  for (const relation of relations.rows) {
    const columns = relation.columns.map(quoteIdentifier).join(", ");
    await client.query(
      `REVOKE ALL PRIVILEGES (${columns}) ON TABLE ${quoteIdentifier(relation.schema_name)}.${quoteIdentifier(relation.relation_name)} FROM ${quotedGrantee}`,
    );
  }
}

function clientFor(config: PersistentMigrationConfig) {
  return new Client({
    connectionString: config.migrationConnectionString,
    connectionTimeoutMillis: config.connectionTimeoutMs,
    statement_timeout: config.statementTimeoutMs,
    query_timeout: config.statementTimeoutMs,
    application_name: `vowora_migrate_${config.target}`,
  });
}

function runtimeClientFor(config: PersistentMigrationConfig) {
  return new Client({
    connectionString: config.runtimeConnectionString,
    connectionTimeoutMillis: config.connectionTimeoutMs,
    statement_timeout: config.statementTimeoutMs,
    query_timeout: config.statementTimeoutMs,
    application_name: `vowora_runtime_preflight_${config.target}`,
  });
}

async function verifyRuntimeConnection(
  config: PersistentMigrationConfig,
): Promise<void> {
  const runtime = runtimeClientFor(config);
  let connected = false;
  try {
    await runtime.connect();
    connected = true;
    await runtime.query("SET search_path TO public, pg_catalog");
    const identity = await runtime.query<{
      current_user: string;
      current_database: string;
    }>("SELECT current_user, current_database()");
    if (
      identity.rows[0]?.current_user !== config.runtimeUsername ||
      identity.rows[0]?.current_database !== config.databaseName
    ) {
      throw new PersistentMigrationError(
        "runtime connection identity mismatch",
      );
    }
  } catch (error) {
    if (error instanceof PersistentMigrationError) throw error;
    throw new PersistentMigrationError("runtime connection failed");
  } finally {
    if (connected) await runtime.end();
  }
}

export async function readDatabaseEnvironmentMarker(
  client: InstanceType<typeof Client>,
): Promise<string | undefined> {
  // Neon restricts custom database GUCs, including ALTER DATABASE SET.
  // Store the environment identity in the database's owner-controlled comment.
  // An uninitialized database deliberately fails closed.
  const result = await client.query<{ marker: string | null }>(
    `SELECT shobj_description(oid, 'pg_database') AS marker
       FROM pg_database
      WHERE datname = current_database()`,
  );
  const marker = result.rows[0]?.marker;
  return marker === "vowora:staging"
    ? "staging"
    : marker === "vowora:production"
      ? "production"
      : undefined;
}

async function assertRuntimeRoleIsRestricted(
  client: InstanceType<typeof Client>,
  runtimeUsername: string,
): Promise<void> {
  const role = await client.query<{
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    rolreplication: boolean;
    rolbypassrls: boolean;
  }>(
    `SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
            rolreplication, rolbypassrls
       FROM pg_roles WHERE rolname = $1`,
    [runtimeUsername],
  );
  const attributes = role.rows[0];
  if (
    !attributes?.rolcanlogin ||
    attributes.rolsuper ||
    attributes.rolcreatedb ||
    attributes.rolcreaterole ||
    attributes.rolreplication ||
    attributes.rolbypassrls
  ) {
    throw new PersistentMigrationError("runtime identity is not restricted");
  }
  const memberships = await client.query(
    `SELECT 1
       FROM pg_auth_members membership
       JOIN pg_roles member ON member.oid = membership.member
      WHERE member.rolname = $1
      LIMIT 1`,
    [runtimeUsername],
  );
  if (memberships.rowCount !== 0) {
    throw new PersistentMigrationError("runtime identity has role memberships");
  }
}

async function reconcileRuntimeGrants(
  client: InstanceType<typeof Client>,
  config: PersistentMigrationConfig,
): Promise<void> {
  await assertRuntimeRoleIsRestricted(client, config.runtimeUsername);
  const role = quoteIdentifier(config.runtimeUsername);
  const database = quoteIdentifier(config.databaseName);
  const auth = authTables.map(quoteIdentifier).join(", ");
  const appendOnly = appendOnlyTables.map(quoteIdentifier).join(", ");
  const wedding = weddingMutableTables.map(quoteIdentifier).join(", ");
  const memberships = weddingMembershipTables.map(quoteIdentifier).join(", ");
  const invitations = weddingInvitationTables.map(quoteIdentifier).join(", ");
  const organizations = organizationTables.map(quoteIdentifier).join(", ");
  const organizationMemberships = organizationMembershipTables
    .map(quoteIdentifier)
    .join(", ");
  const organizationInvitations = organizationInvitationTables
    .map(quoteIdentifier)
    .join(", ");
  const plannerAssignments = plannerAssignmentTables
    .map(quoteIdentifier)
    .join(", ");
  const plannerPrivate = plannerPrivateTables.map(quoteIdentifier).join(", ");
  const planning = planningTables.map(quoteIdentifier).join(", ");

  await client.query("BEGIN");
  try {
    await client.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
    await client.query(`REVOKE ALL ON DATABASE ${database} FROM ${role}`);
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
    await client.query('REVOKE ALL ON SCHEMA "public" FROM PUBLIC');
    await client.query(`REVOKE ALL ON SCHEMA "public" FROM ${role}`);
    await client.query(`GRANT USAGE ON SCHEMA "public" TO ${role}`);
    await client.query(`REVOKE ALL ON SCHEMA "${journalSchema}" FROM PUBLIC`);
    await client.query(`REVOKE ALL ON SCHEMA "${journalSchema}" FROM ${role}`);
    await client.query(
      'REVOKE ALL ON ALL TABLES IN SCHEMA "public" FROM PUBLIC',
    );
    await client.query(
      `REVOKE ALL ON ALL TABLES IN SCHEMA "public" FROM ${role}`,
    );
    await client.query(
      `REVOKE ALL ON ALL SEQUENCES IN SCHEMA "public" FROM PUBLIC`,
    );
    await client.query(
      `REVOKE ALL ON ALL SEQUENCES IN SCHEMA "public" FROM ${role}`,
    );
    await client.query(
      `REVOKE ALL ON ALL ROUTINES IN SCHEMA "public" FROM PUBLIC`,
    );
    await client.query(
      `REVOKE ALL ON ALL ROUTINES IN SCHEMA "public" FROM ${role}`,
    );
    await client.query(
      `REVOKE ALL ON ALL TABLES IN SCHEMA "${journalSchema}" FROM PUBLIC`,
    );
    await client.query(
      `REVOKE ALL ON ALL TABLES IN SCHEMA "${journalSchema}" FROM ${role}`,
    );
    await revokeColumnPrivileges(client, "PUBLIC");
    await revokeColumnPrivileges(client, config.runtimeUsername);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${auth} TO ${role}`,
    );
    await client.query(`GRANT INSERT ON TABLE ${appendOnly} TO ${role}`);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE ON TABLE ${wedding} TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE ${memberships} TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("last_opened_at", "updated_at") ON TABLE ${memberships} TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE ${invitations} TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("status", "accepted_by_actor_id", "accepted_at", "revoked_at", "replaced_by_invitation_id", "updated_at") ON TABLE ${invitations} TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE ${organizations} TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE ${organizationMemberships} TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("status", "permission_scope_version", "deactivated_at", "updated_at") ON TABLE ${organizationMemberships} TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE ${organizationInvitations} TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("status", "accepted_by_actor_id", "accepted_at", "revoked_at", "replaced_by_invitation_id", "updated_at") ON TABLE ${organizationInvitations} TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE ${plannerAssignments} TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE ${plannerPrivate} TO ${role}`,
    );
    await client.query(
      `GRANT SELECT ON TABLE "wedding_vendors", "vendor_record_relationships" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("contact_version") ON TABLE "wedding_vendors" TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE "vendor_contact_links" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("role","linked","is_primary","is_wedding_day") ON TABLE "vendor_contact_links" TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT, DELETE ON TABLE "contact_appointments" TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE "decisions","decision_categories","decision_history","decision_shares" TO ${role}`,
    );
    await client.query(
      `GRANT DELETE ON TABLE "decision_categories" TO ${role}`,
    );
    for (const [table, columns] of Object.entries(decisionColumns)) {
      if (columns.length)
        await client.query(
          `GRANT UPDATE (${columns.map(quoteIdentifier).join(", ")}) ON TABLE ${quoteIdentifier(table)} TO ${role}`,
        );
    }
    await client.query(
      `GRANT UPDATE ("version","labels","planner_management") ON TABLE "guest_catalogs" TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE "guest_groups", "guest_activity", "guest_catalogs" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE (${guestMutableColumns.map(quoteIdentifier).join(", ")}) ON TABLE "guest_groups" TO ${role}`,
    );
    await client.query(
      `GRANT SELECT, INSERT ON TABLE "wedding_contacts" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE (${contactMutableColumns.map(quoteIdentifier).join(", ")}) ON TABLE "wedding_contacts" TO ${role}`,
    );
    await client.query(`GRANT SELECT, INSERT ON TABLE ${planning} TO ${role}`);
    await client.query(
      `GRANT DELETE ON TABLE ${planningInteractionTables.map(quoteIdentifier).join(", ")} TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("status", "accepted_by_actor_id", "rejected_by_actor_id", "revoked_by_actor_id", "accepted_at", "rejected_at", "revoked_at", "replaced_by_invitation_id", "updated_at") ON TABLE "wedding_organization_invitations" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("status", "permission_scope_version", "revoked_by_actor_id", "revoked_at", "updated_at") ON TABLE "wedding_organization_accesses" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("status", "is_lead", "permission_overrides", "permission_scope_version", "revoked_at", "absence_starts_at", "absence_ends_at", "updated_at") ON TABLE "wedding_organization_staff_assignments" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("status", "changed_by_actor_id", "blocked_at", "lifted_at", "updated_at") ON TABLE "wedding_organization_staff_restrictions" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("title", "body", "status", "archived_at", "updated_at") ON TABLE "organization_private_notes" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("record_ids", "version") ON TABLE "timeline_day_orders" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("suggested_date", "custom_date") ON TABLE "planning_starter_entries" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("name", "position", "version", "updated_at") ON TABLE "task_phases" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("name", "status", "trashed_at", "position", "version", "updated_at") ON TABLE "milestone_phases" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("phase_id", "owner_membership_id", "title", "description", "due_date", "reminder_date", "status", "blocked_reason", "lifecycle", "archived_at", "completed_at", "version", "updated_at") ON TABLE "planning_tasks" TO ${role}`,
    );
    await client.query(
      `GRANT UPDATE ("phase_id", "restorable_phase_id", "title", "description", "planned_date", "status", "lifecycle", "trashed_at", "version", "updated_at") ON TABLE "planning_milestones" TO ${role}`,
    );
    await client.query(
      "ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM PUBLIC",
    );
    await client.query(
      "ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM PUBLIC",
    );
    await client.query(
      "ALTER DEFAULT PRIVILEGES REVOKE ALL ON ROUTINES FROM PUBLIC",
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM ${role}`,
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM ${role}`,
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES REVOKE ALL ON ROUTINES FROM ${role}`,
    );
    await client.query(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA "public" REVOKE ALL ON TABLES FROM PUBLIC',
    );
    await client.query(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA "public" REVOKE ALL ON SEQUENCES FROM PUBLIC',
    );
    await client.query(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA "public" REVOKE ALL ON ROUTINES FROM PUBLIC',
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA "public" REVOKE ALL ON TABLES FROM ${role}`,
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA "public" REVOKE ALL ON SEQUENCES FROM ${role}`,
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA "public" REVOKE ALL ON ROUTINES FROM ${role}`,
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function verifyMigrationJournal(
  client: InstanceType<typeof Client>,
): Promise<void> {
  const expected = readMigrationFiles({ migrationsFolder });
  const journal = await client.query<{ hash: string; created_at: string }>(
    `SELECT hash, created_at::text
       FROM "${journalSchema}"."${journalTable}"
      ORDER BY created_at, id`,
  );
  if (
    journal.rows.length !== expected.length ||
    expected.some(
      (migration, index) =>
        journal.rows[index]?.hash !== migration.hash ||
        Number(journal.rows[index]?.created_at) !== migration.folderMillis,
    )
  ) {
    throw new PersistentMigrationError("migration journal mismatch");
  }
}

async function hasTablePrivilege(
  client: InstanceType<typeof Client>,
  role: string,
  table: number,
  privilege: string,
): Promise<boolean> {
  const result = await client.query<{ allowed: boolean }>(
    "SELECT has_table_privilege($1, $2::oid, $3) AS allowed",
    [role, table, privilege],
  );
  return result.rows[0]?.allowed === true;
}

async function verifyRuntimeGrants(
  client: InstanceType<typeof Client>,
  config: PersistentMigrationConfig,
): Promise<void> {
  await assertRuntimeRoleIsRestricted(client, config.runtimeUsername);
  const databasePrivileges = await client.query<{
    can_connect: boolean;
    can_create: boolean;
    can_temp: boolean;
  }>(
    `SELECT has_database_privilege($1, $2, 'CONNECT') AS can_connect,
            has_database_privilege($1, $2, 'CREATE') AS can_create,
            has_database_privilege($1, $2, 'TEMP') AS can_temp`,
    [config.runtimeUsername, config.databaseName],
  );
  const database = databasePrivileges.rows[0];
  if (!database?.can_connect || database.can_create || database.can_temp) {
    throw new PersistentMigrationError("runtime database privileges mismatch");
  }

  const schemas = await client.query<{ oid: number; schema_name: string }>(
    `SELECT oid, nspname AS schema_name
       FROM pg_namespace
      WHERE nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
        AND nspname <> 'information_schema'`,
  );
  for (const schema of schemas.rows) {
    for (const privilege of ["USAGE", "CREATE"]) {
      const result = await client.query<{ allowed: boolean }>(
        "SELECT has_schema_privilege($1, $2::oid, $3) AS allowed",
        [config.runtimeUsername, schema.oid, privilege],
      );
      const expected = schema.schema_name === "public" && privilege === "USAGE";
      if (result.rows[0]?.allowed !== expected) {
        throw new PersistentMigrationError(
          "runtime schema privileges mismatch",
        );
      }
    }
  }

  const relations = await client.query<{
    oid: number;
    schema_name: string;
    relation_name: string;
  }>(
    `SELECT relation.oid, namespace.nspname AS schema_name,
            relation.relname AS relation_name
       FROM pg_class relation
       JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
        AND namespace.nspname <> 'information_schema'
        AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')`,
  );
  for (const relation of relations.rows) {
    const expected = expectedTablePrivileges(
      relation.schema_name,
      relation.relation_name,
    );
    for (const privilege of tablePrivileges) {
      const allowed = await hasTablePrivilege(
        client,
        config.runtimeUsername,
        relation.oid,
        privilege,
      );
      if (allowed !== expected.has(privilege)) {
        throw new PersistentMigrationError("runtime table privileges mismatch");
      }
    }
  }

  const columns = await client.query<{
    relation_oid: number;
    attribute_number: number;
    column_name: string;
    schema_name: string;
    relation_name: string;
  }>(
    `SELECT relation.oid AS relation_oid,
            attribute.attnum AS attribute_number,
            attribute.attname AS column_name,
            namespace.nspname AS schema_name,
            relation.relname AS relation_name
       FROM pg_class relation
       JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
       JOIN pg_attribute attribute ON attribute.attrelid = relation.oid
      WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
        AND namespace.nspname <> 'information_schema'
        AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND attribute.attnum > 0
        AND NOT attribute.attisdropped`,
  );
  for (const column of columns.rows) {
    const expected = expectedColumnPrivileges(
      column.schema_name,
      column.relation_name,
      column.column_name,
    );
    for (const privilege of columnPrivileges) {
      const result = await client.query<{ allowed: boolean }>(
        "SELECT has_column_privilege($1, $2::oid, $3::smallint, $4) AS allowed",
        [
          config.runtimeUsername,
          column.relation_oid,
          column.attribute_number,
          privilege,
        ],
      );
      if (result.rows[0]?.allowed !== expected.has(privilege)) {
        throw new PersistentMigrationError(
          "runtime column privileges mismatch",
        );
      }
    }
  }

  const sequences = await client.query<{ oid: number }>(
    `SELECT relation.oid
       FROM pg_class relation
       JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
        AND namespace.nspname <> 'information_schema'
        AND relation.relkind = 'S'`,
  );
  for (const sequence of sequences.rows) {
    for (const privilege of sequencePrivileges) {
      const result = await client.query<{ allowed: boolean }>(
        "SELECT has_sequence_privilege($1, $2::oid, $3) AS allowed",
        [config.runtimeUsername, sequence.oid, privilege],
      );
      if (result.rows[0]?.allowed) {
        throw new PersistentMigrationError(
          "runtime sequence privileges mismatch",
        );
      }
    }
  }

  const routines = await client.query<{ oid: number }>(
    `SELECT routine.oid
       FROM pg_proc routine
       JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
      WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
        AND namespace.nspname <> 'information_schema'`,
  );
  for (const routine of routines.rows) {
    const result = await client.query<{ allowed: boolean }>(
      "SELECT has_function_privilege($1, $2::oid, 'EXECUTE') AS allowed",
      [config.runtimeUsername, routine.oid],
    );
    if (result.rows[0]?.allowed) {
      throw new PersistentMigrationError("runtime routine privileges mismatch");
    }
  }

  const archiveGuard = await client.query<{
    function_owner: string;
    is_security_definer: boolean;
    function_settings: string[] | null;
    function_body: string;
    trigger_enabled: string;
    trigger_type: number;
    trigger_column_count: number;
    trigger_condition: string | null;
  }>(
    `SELECT function_owner.rolname AS function_owner,
            routine.prosecdef AS is_security_definer,
            routine.proconfig AS function_settings,
            btrim(regexp_replace(routine.prosrc, '\\s+', ' ', 'g')) AS function_body,
            trigger.tgenabled AS trigger_enabled,
            trigger.tgtype::integer AS trigger_type,
            cardinality(trigger.tgattr::smallint[]) AS trigger_column_count,
            pg_get_expr(trigger.tgqual, trigger.tgrelid) AS trigger_condition
       FROM pg_proc routine
       JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
       JOIN pg_roles function_owner ON function_owner.oid = routine.proowner
       JOIN pg_trigger trigger ON trigger.tgfoid = routine.oid
      WHERE namespace.nspname = 'public'
        AND routine.proname = 'reject_archived_organization_private_note_update'
        AND routine.pronargs = 0
        AND routine.prorettype = 'trigger'::regtype
        AND routine.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
        AND trigger.tgrelid = 'organization_private_notes'::regclass
        AND trigger.tgname = 'organization_private_notes_archived_immutable'
        AND NOT trigger.tgisinternal`,
  );
  const guard = archiveGuard.rows[0];
  if (
    archiveGuard.rowCount !== 1 ||
    guard?.function_owner !== config.migrationUsername ||
    guard.is_security_definer ||
    JSON.stringify(guard.function_settings) !==
      JSON.stringify(["search_path=pg_catalog"]) ||
    guard.function_body !== archivedPrivateNoteGuardBody ||
    guard.trigger_enabled !== "O" ||
    guard.trigger_type !== 19 ||
    guard.trigger_column_count !== 0 ||
    guard.trigger_condition !== null
  ) {
    throw new PersistentMigrationError("archived private note guard mismatch");
  }

  const lifecycleGuards = await client.query<{
    function_name: string;
    function_owner: string;
    is_security_definer: boolean;
    function_settings: string[] | null;
    function_body: string;
    trigger_name: string;
    trigger_enabled: string;
    trigger_type: number;
    trigger_column_count: number;
    trigger_condition: string | null;
  }>(
    `SELECT routine.proname AS function_name,
            function_owner.rolname AS function_owner,
            routine.prosecdef AS is_security_definer,
            routine.proconfig AS function_settings,
            btrim(regexp_replace(routine.prosrc, '\\s+', ' ', 'g')) AS function_body,
            trigger.tgname AS trigger_name,
            trigger.tgenabled AS trigger_enabled,
            trigger.tgtype::integer AS trigger_type,
            cardinality(trigger.tgattr::smallint[]) AS trigger_column_count,
            pg_get_expr(trigger.tgqual, trigger.tgrelid) AS trigger_condition
       FROM pg_proc routine
       JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
       JOIN pg_roles function_owner ON function_owner.oid = routine.proowner
       JOIN pg_trigger trigger ON trigger.tgfoid = routine.oid
      WHERE namespace.nspname = 'public'
        AND routine.proname IN (
          'vowora_apply_milestone_phase_lifecycle',
          'vowora_guard_planning_milestone_lifecycle',
          'vowora_guard_planning_task_lifecycle',
          'vowora_guard_planning_task_dependency_cycle',
          'vowora_guard_planning_task_interaction_lifecycle',
          'vowora_lock_vendor_access_change'
        )
        AND (routine.proname <> 'vowora_lock_vendor_access_change'
             OR trigger.tgrelid = 'public.vendor_record_relationships'::regclass)
        AND routine.pronargs = 0
        AND routine.prorettype = 'trigger'::regtype
        AND routine.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
        AND NOT trigger.tgisinternal
      ORDER BY routine.proname, trigger.tgname`,
  );
  const vendorGuardName = "vowora_lock_vendor_access_change";
  const vendorGuards = lifecycleGuards.rows.filter(
    (row) => row.function_name === vendorGuardName,
  );
  const expectedVendorGuard = {
    function_name: vendorGuardName,
    function_owner: config.migrationUsername,
    is_security_definer: false,
    function_settings: ["search_path=pg_catalog"],
    function_body:
      "BEGIN EXECUTE pg_catalog.format('SELECT id FROM %I.wedding_vendors WHERE wedding_id = $1 AND id = $2 FOR UPDATE', TG_TABLE_SCHEMA) USING OLD.wedding_id, OLD.vendor_id; RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END; END;",
    trigger_name: "vendor_record_relationships_access_lock",
    trigger_enabled: "O",
    trigger_type: 27,
    trigger_column_count: 0,
    trigger_condition: null,
  };
  if (JSON.stringify(vendorGuards) !== JSON.stringify([expectedVendorGuard]))
    throw new PersistentMigrationError("vendor access guard mismatch");
  const expectedPlanningGuards = [
    {
      function_name: "vowora_apply_milestone_phase_lifecycle",
      function_owner: config.migrationUsername,
      is_security_definer: false,
      function_settings: ["search_path=pg_catalog"],
      function_body:
        planningLifecycleGuardBodies.vowora_apply_milestone_phase_lifecycle,
      trigger_name: "milestone_phases_lifecycle_apply",
      trigger_enabled: "O",
      trigger_type: 17,
      trigger_column_count: 1,
      trigger_condition: null,
    },
    {
      function_name: "vowora_guard_planning_milestone_lifecycle",
      function_owner: config.migrationUsername,
      is_security_definer: false,
      function_settings: ["search_path=pg_catalog"],
      function_body:
        planningLifecycleGuardBodies.vowora_guard_planning_milestone_lifecycle,
      trigger_name: "planning_milestones_lifecycle_guard",
      trigger_enabled: "O",
      trigger_type: 19,
      trigger_column_count: 0,
      trigger_condition: null,
    },
    {
      function_name: "vowora_guard_planning_task_dependency_cycle",
      function_owner: config.migrationUsername,
      is_security_definer: false,
      function_settings: ["search_path=pg_catalog"],
      function_body:
        planningLifecycleGuardBodies.vowora_guard_planning_task_dependency_cycle,
      trigger_name: "planning_task_dependencies_cycle_guard",
      trigger_enabled: "O",
      trigger_type: 23,
      trigger_column_count: 0,
      trigger_condition: null,
    },
    ...[
      "planning_task_checklist_items_lifecycle_guard",
      "planning_task_collaborators_lifecycle_guard",
      "planning_task_dependencies_lifecycle_guard",
    ].map((trigger_name) => ({
      function_name: "vowora_guard_planning_task_interaction_lifecycle",
      function_owner: config.migrationUsername,
      is_security_definer: false,
      function_settings: ["search_path=pg_catalog"],
      function_body:
        planningLifecycleGuardBodies.vowora_guard_planning_task_interaction_lifecycle,
      trigger_name,
      trigger_enabled: "O",
      trigger_type: 31,
      trigger_column_count: 0,
      trigger_condition: null,
    })),
    {
      function_name: "vowora_guard_planning_task_lifecycle",
      function_owner: config.migrationUsername,
      is_security_definer: false,
      function_settings: ["search_path=pg_catalog"],
      function_body:
        planningLifecycleGuardBodies.vowora_guard_planning_task_lifecycle,
      trigger_name: "planning_tasks_lifecycle_guard",
      trigger_enabled: "O",
      trigger_type: 19,
      trigger_column_count: 0,
      trigger_condition: null,
    },
  ];
  if (
    JSON.stringify(
      lifecycleGuards.rows.filter(
        (row) => row.function_name !== vendorGuardName,
      ),
    ) !== JSON.stringify(expectedPlanningGuards)
  )
    throw new PersistentMigrationError("planning lifecycle guards mismatch");

  const exposedPrivileges = await client.query<{ exposed: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_database database,
         LATERAL aclexplode(COALESCE(database.datacl, acldefault('d', database.datdba))) acl
       WHERE database.datname = current_database() AND acl.grantee = 0
     ) OR EXISTS (
       SELECT 1 FROM pg_namespace namespace,
         LATERAL aclexplode(COALESCE(namespace.nspacl, acldefault('n', namespace.nspowner))) acl
       WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
         AND namespace.nspname <> 'information_schema' AND acl.grantee = 0
     ) OR EXISTS (
       SELECT 1 FROM pg_class relation
       JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace,
         LATERAL aclexplode(COALESCE(
           relation.relacl,
           acldefault(CASE WHEN relation.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, relation.relowner)
         )) acl
       WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
         AND namespace.nspname <> 'information_schema' AND acl.grantee = 0
     ) OR EXISTS (
       SELECT 1 FROM pg_attribute attribute
       JOIN pg_class relation ON relation.oid = attribute.attrelid
       JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace,
         LATERAL aclexplode(COALESCE(attribute.attacl, acldefault('c', relation.relowner))) acl
       WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
         AND namespace.nspname <> 'information_schema'
         AND attribute.attnum > 0 AND NOT attribute.attisdropped AND acl.grantee = 0
     ) OR EXISTS (
       SELECT 1 FROM pg_proc routine
       JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace,
         LATERAL aclexplode(COALESCE(routine.proacl, acldefault('f', routine.proowner))) acl
       WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
         AND namespace.nspname <> 'information_schema' AND acl.grantee = 0
     ) AS exposed`,
  );
  if (exposedPrivileges.rows[0]?.exposed) {
    throw new PersistentMigrationError("public database privileges remain");
  }

  const defaultPrivileges = await client.query<{ exposed: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM pg_default_acl defaults
         CROSS JOIN LATERAL aclexplode(defaults.defaclacl) acl
         JOIN pg_roles runtime ON runtime.rolname = $1
        WHERE acl.grantee IN (0, runtime.oid)
          AND (defaults.defaclnamespace = 0 OR defaults.defaclnamespace IN (
            SELECT oid FROM pg_namespace
             WHERE nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
               AND nspname <> 'information_schema'
          ))
     ) AS exposed`,
    [config.runtimeUsername],
  );
  if (defaultPrivileges.rows[0]?.exposed) {
    throw new PersistentMigrationError("runtime default privileges mismatch");
  }
  if (allApplicationTables.length !== 42) {
    throw new PersistentMigrationError("runtime grant manifest mismatch");
  }
}

export async function runPersistentMigration(
  config: PersistentMigrationConfig,
): Promise<void> {
  const client = clientFor(config);
  let connected = false;
  let locked = false;
  try {
    await client.connect();
    connected = true;
    await client.query("SET search_path TO public, pg_catalog");
    const identity = await client.query<{
      current_user: string;
      current_database: string;
    }>("SELECT current_user, current_database()");
    if (
      identity.rows[0]?.current_user !== config.migrationUsername ||
      identity.rows[0]?.current_database !== config.databaseName
    ) {
      throw new PersistentMigrationError(
        "connected database identity mismatch",
      );
    }
    if ((await readDatabaseEnvironmentMarker(client)) !== config.target) {
      throw new PersistentMigrationError(
        "database environment marker mismatch",
      );
    }
    await verifyRuntimeConnection(config);
    const lock = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired",
      [lockName],
    );
    locked = lock.rows[0]?.acquired === true;
    if (!locked)
      throw new PersistentMigrationError("another migration is running");
    await assertRuntimeRoleIsRestricted(client, config.runtimeUsername);
    if (config.mode === "apply") {
      await migrate(drizzle(client, { casing: "snake_case", schema }), {
        migrationsFolder,
        migrationsSchema: journalSchema,
        migrationsTable: journalTable,
      });
      await reconcileRuntimeGrants(client, config);
    }
    await verifyMigrationJournal(client);
    await verifyRuntimeGrants(client, config);
  } catch (error) {
    if (error instanceof PersistentMigrationError) throw error;
    throw new PersistentMigrationError("database operation failed");
  } finally {
    if (connected && locked) {
      try {
        await client.query(
          "SELECT pg_advisory_unlock(hashtextextended($1, 0))",
          [lockName],
        );
      } catch {
        // Closing the session releases the lock even if explicit unlock fails.
      }
    }
    if (connected) await client.end();
  }
}
