CREATE TABLE "milestone_task_links" (
	"wedding_id" uuid NOT NULL,
	"milestone_id" uuid NOT NULL,
	"task_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "planning_deletion_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL,
	"target" text NOT NULL,
	"record_id" uuid NOT NULL,
	"record_version" integer NOT NULL,
	CONSTRAINT "planning_deletion_requests_target" CHECK ("planning_deletion_requests"."target" IN ('milestone','milestone_phase'))
);
--> statement-breakpoint
CREATE TABLE "planning_starter_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL,
	"entry_key" text NOT NULL,
	"record_id" uuid NOT NULL,
	"template_version" integer NOT NULL,
	"offset_days" integer,
	"suggested_date" date,
	"custom_date" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "timeline_day_orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL,
	"day" date NOT NULL,
	"record_ids" uuid[] NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "timeline_day_orders_version_positive" CHECK ("timeline_day_orders"."version" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "planning_milestones_wedding_id_unique_idx" ON "planning_milestones" USING btree ("wedding_id","id");--> statement-breakpoint
ALTER TABLE "milestone_task_links" ADD CONSTRAINT "milestone_task_links_milestone_fk" FOREIGN KEY ("wedding_id","milestone_id") REFERENCES "planning_milestones"("wedding_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milestone_task_links" ADD CONSTRAINT "milestone_task_links_task_fk" FOREIGN KEY ("wedding_id","task_id") REFERENCES "planning_tasks"("wedding_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_deletion_requests" ADD CONSTRAINT "planning_deletion_requests_wedding_id_weddings_id_fk" FOREIGN KEY ("wedding_id") REFERENCES "weddings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planning_starter_entries" ADD CONSTRAINT "planning_starter_entries_wedding_id_weddings_id_fk" FOREIGN KEY ("wedding_id") REFERENCES "weddings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timeline_day_orders" ADD CONSTRAINT "timeline_day_orders_wedding_id_weddings_id_fk" FOREIGN KEY ("wedding_id") REFERENCES "weddings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "milestone_task_links_wedding_pair_idx" ON "milestone_task_links" USING btree ("wedding_id","milestone_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "planning_deletion_requests_wedding_record_version_idx" ON "planning_deletion_requests" USING btree ("wedding_id","target","record_id","record_version");--> statement-breakpoint
CREATE UNIQUE INDEX "planning_starter_entries_wedding_key_idx" ON "planning_starter_entries" USING btree ("wedding_id","entry_key");--> statement-breakpoint
CREATE UNIQUE INDEX "planning_starter_entries_wedding_record_idx" ON "planning_starter_entries" USING btree ("wedding_id","record_id");--> statement-breakpoint
CREATE UNIQUE INDEX "timeline_day_orders_wedding_day_idx" ON "timeline_day_orders" USING btree ("wedding_id","day");--> statement-breakpoint
