CREATE TABLE "extracted_facts" (
  "tenant_id" uuid NOT NULL,
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "brain_id" text NOT NULL,
  "source_id" text NOT NULL,
  "ordinal" integer NOT NULL,
  "fact" jsonb NOT NULL,
  "embedding" vector(1536),
  "route_action" text,
  "page_id" text,
  CONSTRAINT "extracted_facts_route_action_check" CHECK (
    "route_action" IS NULL OR "route_action" IN ('place', 'review', 'new', 'split', 'applied')
  )
);
CREATE UNIQUE INDEX "extracted_facts_source_ordinal_unique" ON "extracted_facts" ("tenant_id", "source_id", "ordinal");
CREATE INDEX "extracted_facts_tenant_idx" ON "extracted_facts" ("tenant_id");
ALTER TABLE "extracted_facts" ADD CONSTRAINT "extracted_facts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "extracted_facts" ADD CONSTRAINT "extracted_facts_source_fk" FOREIGN KEY ("tenant_id", "brain_id", "source_id") REFERENCES "public"."ingest_sources"("tenant_id", "brain_id", "id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "extracted_facts" ADD CONSTRAINT "extracted_facts_page_fk" FOREIGN KEY ("tenant_id", "page_id") REFERENCES "public"."pages"("tenant_id", "id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "extracted_facts" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "extracted_facts"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "extracted_facts" TO memtavi_app;
