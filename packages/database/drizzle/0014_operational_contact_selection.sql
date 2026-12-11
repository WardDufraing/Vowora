CREATE TABLE "vendor_contact_links" (
	"wedding_id" uuid NOT NULL,
	"vendor_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"role" text,
	"linked" boolean DEFAULT true NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"is_wedding_day" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wedding_vendors" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wedding_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "wedding_contacts" ADD COLUMN "emergency_selected" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "wedding_vendors_wedding_id_idx" ON "wedding_vendors" USING btree ("wedding_id","id");--> statement-breakpoint
ALTER TABLE "vendor_contact_links" ADD CONSTRAINT "vendor_contact_links_vendor_fk" FOREIGN KEY ("wedding_id","vendor_id") REFERENCES "wedding_vendors"("wedding_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_contact_links" ADD CONSTRAINT "vendor_contact_links_contact_fk" FOREIGN KEY ("wedding_id","contact_id") REFERENCES "wedding_contacts"("wedding_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wedding_vendors" ADD CONSTRAINT "wedding_vendors_wedding_id_weddings_id_fk" FOREIGN KEY ("wedding_id") REFERENCES "weddings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_contact_links_identity_idx" ON "vendor_contact_links" USING btree ("wedding_id","vendor_id","contact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_contact_links_primary_idx" ON "vendor_contact_links" USING btree ("wedding_id","vendor_id") WHERE "vendor_contact_links"."is_primary";--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_contact_links_wedding_day_idx" ON "vendor_contact_links" USING btree ("wedding_id","vendor_id") WHERE "vendor_contact_links"."is_wedding_day";
