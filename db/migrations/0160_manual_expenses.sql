-- Expenses the owner enters by hand for the platforms' P&L (ads paid outside Amazon, salaries, packaging, rent…).
-- channel = the platform code it belongs to; NULL = shared → the P&L splits it equally between the platforms.
CREATE TABLE IF NOT EXISTS "manual_expenses" (
  "id" text PRIMARY KEY DEFAULT (gen_random_uuid())::text,
  "organization_id" text NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "date" date NOT NULL,
  "amount" numeric(18,4) NOT NULL CHECK ("amount" <> 0),
  "channel" text,
  "description" text NOT NULL DEFAULT '',
  "created_by" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "manual_expenses_org_date_idx" ON "manual_expenses" ("organization_id", "date");
--> statement-breakpoint
ALTER TABLE "manual_expenses" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "manual_expenses" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS org_isolation ON "manual_expenses";
--> statement-breakpoint
CREATE POLICY org_isolation ON "manual_expenses" FOR ALL
  USING (organization_id = current_setting('app.current_org', true) OR current_setting('app.is_platform_admin', true) = 'on')
  WITH CHECK (organization_id = current_setting('app.current_org', true) OR current_setting('app.is_platform_admin', true) = 'on');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "manual_expenses" TO appuser;
