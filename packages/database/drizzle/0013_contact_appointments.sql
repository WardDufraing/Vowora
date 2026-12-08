CREATE TABLE "contact_appointments" (
	"wedding_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"membership_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "contact_appointments" ADD CONSTRAINT "contact_appointments_contact_fk" FOREIGN KEY ("wedding_id","contact_id") REFERENCES "wedding_contacts"("wedding_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_appointments" ADD CONSTRAINT "contact_appointments_member_fk" FOREIGN KEY ("wedding_id","membership_id") REFERENCES "wedding_memberships"("wedding_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_appointments_record_member_idx" ON "contact_appointments" USING btree ("wedding_id","contact_id","membership_id");