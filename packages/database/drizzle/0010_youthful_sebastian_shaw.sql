CREATE TABLE "planning_task_checklist_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"label" text NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "planning_task_checklist_items_label_length" CHECK (char_length(btrim("planning_task_checklist_items"."label")) BETWEEN 1 AND 500),
	CONSTRAINT "planning_task_checklist_items_position_nonnegative" CHECK ("planning_task_checklist_items"."position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "planning_task_collaborators" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"membership_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "planning_task_dependencies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"prerequisite_task_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "planning_task_dependencies_not_self" CHECK ("planning_task_dependencies"."task_id" <> "planning_task_dependencies"."prerequisite_task_id")
);
--> statement-breakpoint
ALTER TABLE "planning_tasks" ADD COLUMN "reminder_date" date;--> statement-breakpoint
CREATE INDEX "audit_events_task_activity_idx" ON "audit_events" USING btree ("wedding_id","subject_type","subject_id","occurred_at" DESC NULLS LAST,"event_id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "planning_tasks_wedding_id_unique_idx" ON "planning_tasks" USING btree ("wedding_id","id");--> statement-breakpoint
ALTER TABLE "planning_task_checklist_items" ADD CONSTRAINT "planning_task_checklist_items_task_same_wedding_fk" FOREIGN KEY ("wedding_id","task_id") REFERENCES "planning_tasks"("wedding_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_task_collaborators" ADD CONSTRAINT "planning_task_collaborators_task_same_wedding_fk" FOREIGN KEY ("wedding_id","task_id") REFERENCES "planning_tasks"("wedding_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_task_collaborators" ADD CONSTRAINT "planning_task_collaborators_member_same_wedding_fk" FOREIGN KEY ("wedding_id","membership_id") REFERENCES "wedding_memberships"("wedding_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_task_dependencies" ADD CONSTRAINT "planning_task_dependencies_task_same_wedding_fk" FOREIGN KEY ("wedding_id","task_id") REFERENCES "planning_tasks"("wedding_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_task_dependencies" ADD CONSTRAINT "planning_task_dependencies_prerequisite_same_wedding_fk" FOREIGN KEY ("wedding_id","prerequisite_task_id") REFERENCES "planning_tasks"("wedding_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "planning_task_checklist_items_task_position_unique_idx" ON "planning_task_checklist_items" USING btree ("task_id","position");--> statement-breakpoint
CREATE INDEX "planning_task_checklist_items_task_idx" ON "planning_task_checklist_items" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "planning_task_collaborators_task_member_unique_idx" ON "planning_task_collaborators" USING btree ("task_id","membership_id");--> statement-breakpoint
CREATE INDEX "planning_task_collaborators_member_idx" ON "planning_task_collaborators" USING btree ("membership_id");--> statement-breakpoint
CREATE UNIQUE INDEX "planning_task_dependencies_pair_unique_idx" ON "planning_task_dependencies" USING btree ("task_id","prerequisite_task_id");--> statement-breakpoint
CREATE INDEX "planning_task_dependencies_prerequisite_idx" ON "planning_task_dependencies" USING btree ("prerequisite_task_id");--> statement-breakpoint
CREATE OR REPLACE FUNCTION "vowora_guard_planning_task_lifecycle"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
	IF OLD.lifecycle = 'archived' THEN
		IF NEW.lifecycle <> 'active'
			OR NEW.archived_at IS NOT NULL
			OR NEW.phase_id IS DISTINCT FROM OLD.phase_id
			OR NEW.owner_membership_id IS DISTINCT FROM OLD.owner_membership_id
			OR NEW.title IS DISTINCT FROM OLD.title
			OR NEW.description IS DISTINCT FROM OLD.description
			OR NEW.due_date IS DISTINCT FROM OLD.due_date
			OR NEW.reminder_date IS DISTINCT FROM OLD.reminder_date
			OR NEW.status IS DISTINCT FROM OLD.status
			OR NEW.blocked_reason IS DISTINCT FROM OLD.blocked_reason
			OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
			OR NEW.version <> OLD.version + 1 THEN
			RAISE EXCEPTION 'archived planning task is immutable except for restore' USING ERRCODE = '23514';
		END IF;
	ELSIF NEW.lifecycle = 'archived' THEN
		IF NEW.archived_at IS NULL
			OR NEW.phase_id IS DISTINCT FROM OLD.phase_id
			OR NEW.owner_membership_id IS DISTINCT FROM OLD.owner_membership_id
			OR NEW.title IS DISTINCT FROM OLD.title
			OR NEW.description IS DISTINCT FROM OLD.description
			OR NEW.due_date IS DISTINCT FROM OLD.due_date
			OR NEW.reminder_date IS DISTINCT FROM OLD.reminder_date
			OR NEW.status IS DISTINCT FROM OLD.status
			OR NEW.blocked_reason IS DISTINCT FROM OLD.blocked_reason
			OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
			OR NEW.version <> OLD.version + 1 THEN
			RAISE EXCEPTION 'planning task archive must preserve task contents' USING ERRCODE = '23514';
		END IF;
	END IF;
	RETURN NEW;
END;
$function$;--> statement-breakpoint
CREATE FUNCTION "vowora_guard_planning_task_dependency_cycle"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
	has_cycle boolean;
	excluded_dependency_id uuid;
BEGIN
	PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.wedding_id::text, 808));
	IF TG_OP = 'UPDATE' THEN
		excluded_dependency_id := OLD.id;
	END IF;
	EXECUTE pg_catalog.format(
		'WITH RECURSIVE ancestors(id) AS (
			SELECT $1::uuid
			UNION
			SELECT dependency.prerequisite_task_id
			FROM %I.planning_task_dependencies AS dependency
			JOIN ancestors ON dependency.task_id = ancestors.id
			WHERE dependency.wedding_id = $2::uuid
			  AND ($3::uuid IS NULL OR dependency.id <> $3::uuid)
		)
		SELECT EXISTS(SELECT 1 FROM ancestors WHERE id = $4::uuid)',
		TG_TABLE_SCHEMA
	) INTO has_cycle USING NEW.prerequisite_task_id, NEW.wedding_id, excluded_dependency_id, NEW.task_id;
	IF has_cycle THEN
		RAISE EXCEPTION 'planning task dependency cycle is not allowed' USING ERRCODE = '23514';
	END IF;
	RETURN NEW;
END;
$function$;--> statement-breakpoint
CREATE TRIGGER "planning_task_dependencies_cycle_guard"
BEFORE INSERT OR UPDATE ON "planning_task_dependencies"
FOR EACH ROW
EXECUTE FUNCTION "vowora_guard_planning_task_dependency_cycle"();--> statement-breakpoint
REVOKE ALL ON FUNCTION "vowora_guard_planning_task_dependency_cycle"() FROM PUBLIC;--> statement-breakpoint
CREATE FUNCTION "vowora_guard_planning_task_interaction_lifecycle"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
	target_wedding_id uuid;
	target_task_id uuid;
	parent_lifecycle text;
BEGIN
	IF TG_OP = 'DELETE' THEN
		target_wedding_id := OLD.wedding_id;
		target_task_id := OLD.task_id;
	ELSE
		target_wedding_id := NEW.wedding_id;
		target_task_id := NEW.task_id;
	END IF;
	IF TG_OP = 'UPDATE' AND (
		NEW.wedding_id IS DISTINCT FROM OLD.wedding_id
		OR NEW.task_id IS DISTINCT FROM OLD.task_id
	) THEN
		RAISE EXCEPTION 'planning task interaction parent is immutable' USING ERRCODE = '23514';
	END IF;
	EXECUTE pg_catalog.format(
		'SELECT lifecycle FROM %I.planning_tasks WHERE wedding_id = $1 AND id = $2',
		TG_TABLE_SCHEMA
	) INTO parent_lifecycle USING target_wedding_id, target_task_id;
	IF parent_lifecycle IS DISTINCT FROM 'active' THEN
		RAISE EXCEPTION 'archived planning task interactions are immutable' USING ERRCODE = '23514';
	END IF;
	IF TG_OP = 'DELETE' THEN
		RETURN OLD;
	END IF;
	RETURN NEW;
END;
$function$;--> statement-breakpoint
CREATE TRIGGER "planning_task_checklist_items_lifecycle_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "planning_task_checklist_items"
FOR EACH ROW
EXECUTE FUNCTION "vowora_guard_planning_task_interaction_lifecycle"();--> statement-breakpoint
CREATE TRIGGER "planning_task_collaborators_lifecycle_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "planning_task_collaborators"
FOR EACH ROW
EXECUTE FUNCTION "vowora_guard_planning_task_interaction_lifecycle"();--> statement-breakpoint
CREATE TRIGGER "planning_task_dependencies_lifecycle_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "planning_task_dependencies"
FOR EACH ROW
EXECUTE FUNCTION "vowora_guard_planning_task_interaction_lifecycle"();--> statement-breakpoint
REVOKE ALL ON FUNCTION "vowora_guard_planning_task_interaction_lifecycle"() FROM PUBLIC;
