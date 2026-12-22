CREATE TABLE "guest_activity" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"actor_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"previous" jsonb NOT NULL,
	"current" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "guest_groups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL,
	"creator_actor_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"request_fingerprint" text NOT NULL,
	"name" text NOT NULL,
	"adults" integer NOT NULL,
	"children" integer NOT NULL,
	"confirmed" boolean NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "guest_groups_shape" CHECK (length(btrim("guest_groups"."name")) between 1 and 200 and "guest_groups"."adults" >= 0 and "guest_groups"."children" >= 0 and "guest_groups"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "guest_activity" ADD CONSTRAINT "guest_activity_actor_fk" FOREIGN KEY ("wedding_id","actor_id") REFERENCES "wedding_memberships"("wedding_id","actor_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_groups" ADD CONSTRAINT "guest_groups_creator_fk" FOREIGN KEY ("wedding_id","creator_actor_id") REFERENCES "wedding_memberships"("wedding_id","actor_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "guest_activity_version_idx" ON "guest_activity" USING btree ("wedding_id","group_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "guest_groups_request_idx" ON "guest_groups" USING btree ("wedding_id","creator_actor_id","request_id");--> statement-breakpoint
CREATE INDEX "guest_groups_directory_idx" ON "guest_groups" USING btree ("wedding_id",lower("name"),"id");