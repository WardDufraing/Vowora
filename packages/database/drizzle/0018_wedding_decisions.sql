CREATE TABLE "decision_categories" (
	"wedding_id" uuid NOT NULL,
	"id" text NOT NULL,
	"name" text,
	"position" integer,
	"hidden" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "decision_categories_shape" CHECK ("decision_categories"."version">0 and
    ("decision_categories"."name" is null or length(btrim("decision_categories"."name")) between 1 and 200) and
    (case when "decision_categories"."id" in ('venue','budget','attire')
      then "decision_categories"."expires_at" is null and "decision_categories"."position" is not null and "decision_categories"."position" between 0 and 2
      else "decision_categories"."name" is not null and "decision_categories"."position" is null and not "decision_categories"."hidden" end))
);
--> statement-breakpoint
CREATE TABLE "decision_history" (
	"wedding_id" uuid NOT NULL,
	"decision_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"actor_had_view" boolean NOT NULL,
	"previous" jsonb,
	"current" jsonb NOT NULL,
	CONSTRAINT "decision_history_shape" CHECK ("decision_history"."version">0 and ("decision_history"."version"=1)=("decision_history"."previous" is null) and jsonb_typeof("decision_history"."current")='object')
);
--> statement-breakpoint
CREATE TABLE "decision_shares" (
	"wedding_id" uuid NOT NULL,
	"decision_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"shared" boolean NOT NULL,
	"version" integer NOT NULL,
	CONSTRAINT "decision_shares_version" CHECK ("decision_shares"."version">0)
);
--> statement-breakpoint
CREATE TABLE "decisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL,
	"creator_actor_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"request_fingerprint" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"title" text NOT NULL,
	"status" text NOT NULL,
	"due_date" date,
	"reminder_date" date,
	"options" jsonb NOT NULL,
	"outcome" jsonb,
	"category_id" text,
	"restorable_category_id" text,
	"guest_group_id" uuid,
	CONSTRAINT "decisions_shape" CHECK ("decisions"."version">0 and length(btrim("decisions"."title")) between 1 and 200 and
    "decisions"."status" in ('open','deferred','decided','cancelled') and
    ("decisions"."status" in ('open','deferred') or "decisions"."reminder_date" is null) and
    ("decisions"."category_id" is null or "decisions"."restorable_category_id" is null) and
    jsonb_typeof("decisions"."options")='array' and jsonb_array_length("decisions"."options")<=100 and
    ("decisions"."status"='decided')=("decisions"."outcome" is not null) and
    ("decisions"."outcome" is null or (jsonb_typeof("decisions"."outcome")='object' and "decisions"."outcome" ?& array['kind','value','rationale']
    and jsonb_typeof("decisions"."outcome"->'kind')='string' and jsonb_typeof("decisions"."outcome"->'value')='string'
    and (jsonb_typeof("decisions"."outcome"->'rationale')='null' or (jsonb_typeof("decisions"."outcome"->'rationale')='string' and length(btrim("decisions"."outcome"->>'rationale')) between 1 and 4000))
    and length(btrim("decisions"."outcome"->>'value')) between 1 and 200
    and (("decisions"."outcome"->>'kind')='custom' or (("decisions"."outcome"->>'kind')='option' and "decisions"."options" ? ("decisions"."outcome"->>'value'))))))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "decision_categories_identity_idx" ON "decision_categories" USING btree ("wedding_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "decision_history_version_idx" ON "decision_history" USING btree ("wedding_id","decision_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "decision_shares_identity_idx" ON "decision_shares" USING btree ("wedding_id","actor_id","decision_id");--> statement-breakpoint
CREATE UNIQUE INDEX "decisions_identity_idx" ON "decisions" USING btree ("wedding_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "decisions_request_idx" ON "decisions" USING btree ("wedding_id","creator_actor_id","request_id");--> statement-breakpoint
CREATE INDEX "decisions_category_idx" ON "decisions" USING btree ("wedding_id","category_id");--> statement-breakpoint
CREATE UNIQUE INDEX "guest_groups_wedding_id_idx" ON "guest_groups" USING btree ("wedding_id","id");--> statement-breakpoint
ALTER TABLE "decision_categories" ADD CONSTRAINT "decision_categories_wedding_id_weddings_id_fk" FOREIGN KEY ("wedding_id") REFERENCES "weddings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_history" ADD CONSTRAINT "decision_history_actor_fk" FOREIGN KEY ("wedding_id","actor_id") REFERENCES "wedding_memberships"("wedding_id","actor_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_history" ADD CONSTRAINT "decision_history_record_fk" FOREIGN KEY ("wedding_id","decision_id") REFERENCES "decisions"("wedding_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_shares" ADD CONSTRAINT "decision_shares_actor_fk" FOREIGN KEY ("wedding_id","actor_id") REFERENCES "wedding_memberships"("wedding_id","actor_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_shares" ADD CONSTRAINT "decision_shares_record_fk" FOREIGN KEY ("wedding_id","decision_id") REFERENCES "decisions"("wedding_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_creator_fk" FOREIGN KEY ("wedding_id","creator_actor_id") REFERENCES "wedding_memberships"("wedding_id","actor_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_guest_fk" FOREIGN KEY ("wedding_id","guest_group_id") REFERENCES "guest_groups"("wedding_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_category_fk" FOREIGN KEY ("wedding_id","category_id") REFERENCES "decision_categories"("wedding_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_restore_fk" FOREIGN KEY ("wedding_id","restorable_category_id") REFERENCES "decision_categories"("wedding_id","id") ON DELETE restrict ON UPDATE no action;