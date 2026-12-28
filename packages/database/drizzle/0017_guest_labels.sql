CREATE TABLE "guest_catalogs" (
	"wedding_id" uuid PRIMARY KEY NOT NULL,
	"version" integer NOT NULL,
	"labels" jsonb NOT NULL,
	"planner_management" boolean NOT NULL,
	CONSTRAINT "guest_catalogs_shape" CHECK ("guest_catalogs"."version" > 0 and jsonb_typeof("guest_catalogs"."labels") = 'array')
);
--> statement-breakpoint
ALTER TABLE "guest_groups" ADD COLUMN "details" jsonb;--> statement-breakpoint
ALTER TABLE "guest_catalogs" ADD CONSTRAINT "guest_catalogs_wedding_id_weddings_id_fk" FOREIGN KEY ("wedding_id") REFERENCES "weddings"("id") ON DELETE restrict ON UPDATE no action;