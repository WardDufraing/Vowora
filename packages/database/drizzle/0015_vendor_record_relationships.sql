CREATE TABLE "vendor_record_relationships" (
	"wedding_id" uuid NOT NULL,
	"vendor_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"relationship" text NOT NULL,
	CONSTRAINT "vendor_record_relationship_kind" CHECK ("vendor_record_relationships"."relationship" in ('assigned','explicitly_shared'))
);
--> statement-breakpoint
ALTER TABLE "wedding_vendors" ADD COLUMN "contact_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_record_relationships" ADD CONSTRAINT "vendor_record_relationships_vendor_fk" FOREIGN KEY ("wedding_id","vendor_id") REFERENCES "wedding_vendors"("wedding_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_record_relationships" ADD CONSTRAINT "vendor_record_relationships_member_fk" FOREIGN KEY ("wedding_id","actor_id") REFERENCES "wedding_memberships"("wedding_id","actor_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_record_relationships_identity_idx" ON "vendor_record_relationships" USING btree ("wedding_id","vendor_id","actor_id","relationship");
--> statement-breakpoint
-- Serialize the removal of an existing grant with relationship mutations
-- even when a future vendor workflow updates the grant directly.
CREATE FUNCTION vowora_lock_vendor_access_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  EXECUTE pg_catalog.format('SELECT id FROM %I.wedding_vendors WHERE wedding_id = $1 AND id = $2 FOR UPDATE', TG_TABLE_SCHEMA)
  USING OLD.wedding_id, OLD.vendor_id;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER vendor_record_relationships_access_lock BEFORE UPDATE OR DELETE
ON vendor_record_relationships FOR EACH ROW EXECUTE FUNCTION vowora_lock_vendor_access_change();
