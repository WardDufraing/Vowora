CREATE TABLE "wedding_contacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL,
	"creator_actor_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"request_fingerprint" text NOT NULL,
	"name" text NOT NULL,
	"role" text,
	"company" text,
	"address" text,
	"notes" text,
	"types" text[] NOT NULL,
	"methods" jsonb NOT NULL,
	"visibility" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "wedding_contacts_shape" CHECK (length(btrim("wedding_contacts"."name")) between 1 and 200 and "wedding_contacts"."visibility" in ('shared','private') and "wedding_contacts"."version" > 0 and cardinality("wedding_contacts"."types") <= 32 and jsonb_typeof("wedding_contacts"."methods") = 'array' and jsonb_array_length("wedding_contacts"."methods") <= 40)
);
--> statement-breakpoint
ALTER TABLE "wedding_contacts" ADD CONSTRAINT "wedding_contacts_wedding_id_weddings_id_fk" FOREIGN KEY ("wedding_id") REFERENCES "weddings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wedding_contacts" ADD CONSTRAINT "wedding_contacts_wedding_id_creator_actor_id_wedding_memberships_wedding_id_actor_id_fk" FOREIGN KEY ("wedding_id","creator_actor_id") REFERENCES "wedding_memberships"("wedding_id","actor_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "wedding_contacts_create_request_idx" ON "wedding_contacts" USING btree ("wedding_id","creator_actor_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "wedding_contacts_wedding_id_idx" ON "wedding_contacts" USING btree ("wedding_id","id");