CREATE TABLE IF NOT EXISTS "material_groups" (id text PRIMARY KEY, account_id text REFERENCES accounts(id) ON DELETE RESTRICT, library_id text REFERENCES asset_libraries(id) ON DELETE RESTRICT, scope text NOT NULL, kind text NOT NULL, status text NOT NULL, dedup_key text, request_hash text, data jsonb NOT NULL DEFAULT '{}', lease_owner text, lease_until timestamptz, next_poll_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "material_groups_dedup_idx" ON "material_groups" (dedup_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "material_groups_owner_idx" ON "material_groups" (account_id,library_id,scope);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "material_groups_work_idx" ON "material_groups" (status,next_poll_at,lease_until);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "material_assets" (id text PRIMARY KEY, account_id text REFERENCES accounts(id) ON DELETE RESTRICT, library_id text REFERENCES asset_libraries(id) ON DELETE RESTRICT, scope text NOT NULL, kind text NOT NULL, status text NOT NULL, dedup_key text, request_hash text, data jsonb NOT NULL DEFAULT '{}', lease_owner text, lease_until timestamptz, next_poll_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "material_assets_dedup_idx" ON "material_assets" (dedup_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "material_assets_owner_idx" ON "material_assets" (account_id,library_id,scope);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "material_assets_work_idx" ON "material_assets" (status,next_poll_at,lease_until);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "validation_sessions" (id text PRIMARY KEY, account_id text REFERENCES accounts(id) ON DELETE RESTRICT, library_id text REFERENCES asset_libraries(id) ON DELETE RESTRICT, scope text NOT NULL, kind text NOT NULL, status text NOT NULL, dedup_key text, request_hash text, data jsonb NOT NULL DEFAULT '{}', lease_owner text, lease_until timestamptz, next_poll_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "validation_sessions_dedup_idx" ON "validation_sessions" (dedup_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "validation_sessions_owner_idx" ON "validation_sessions" (account_id,library_id,scope);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "validation_sessions_work_idx" ON "validation_sessions" (status,next_poll_at,lease_until);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "asset_operations" (id text PRIMARY KEY, account_id text REFERENCES accounts(id) ON DELETE RESTRICT, library_id text REFERENCES asset_libraries(id) ON DELETE RESTRICT, scope text NOT NULL, kind text NOT NULL, status text NOT NULL, dedup_key text, request_hash text, data jsonb NOT NULL DEFAULT '{}', lease_owner text, lease_until timestamptz, next_poll_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "asset_operations_dedup_idx" ON "asset_operations" (dedup_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "asset_operations_owner_idx" ON "asset_operations" (account_id,library_id,scope);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "asset_operations_work_idx" ON "asset_operations" (status,next_poll_at,lease_until);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "provider_event_inbox" (id text PRIMARY KEY, account_id text REFERENCES accounts(id) ON DELETE RESTRICT, library_id text REFERENCES asset_libraries(id) ON DELETE RESTRICT, scope text NOT NULL, kind text NOT NULL, status text NOT NULL, dedup_key text, request_hash text, data jsonb NOT NULL DEFAULT '{}', lease_owner text, lease_until timestamptz, next_poll_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_event_inbox_dedup_idx" ON "provider_event_inbox" (dedup_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_event_inbox_owner_idx" ON "provider_event_inbox" (account_id,library_id,scope);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_event_inbox_work_idx" ON "provider_event_inbox" (status,next_poll_at,lease_until);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "provider_cost_profiles" (id text PRIMARY KEY, account_id text REFERENCES accounts(id) ON DELETE RESTRICT, library_id text REFERENCES asset_libraries(id) ON DELETE RESTRICT, scope text NOT NULL, kind text NOT NULL, status text NOT NULL, dedup_key text, request_hash text, data jsonb NOT NULL DEFAULT '{}', lease_owner text, lease_until timestamptz, next_poll_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_cost_profiles_dedup_idx" ON "provider_cost_profiles" (dedup_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_cost_profiles_owner_idx" ON "provider_cost_profiles" (account_id,library_id,scope);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_cost_profiles_work_idx" ON "provider_cost_profiles" (status,next_poll_at,lease_until);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "asset_operation_prices" (id text PRIMARY KEY, account_id text REFERENCES accounts(id) ON DELETE RESTRICT, library_id text REFERENCES asset_libraries(id) ON DELETE RESTRICT, scope text NOT NULL, kind text NOT NULL, status text NOT NULL, dedup_key text, request_hash text, data jsonb NOT NULL DEFAULT '{}', lease_owner text, lease_until timestamptz, next_poll_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "asset_operation_prices_dedup_idx" ON "asset_operation_prices" (dedup_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "asset_operation_prices_owner_idx" ON "asset_operation_prices" (account_id,library_id,scope);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "asset_operation_prices_work_idx" ON "asset_operation_prices" (status,next_poll_at,lease_until);
--> statement-breakpoint
ALTER TABLE request_logs ALTER COLUMN api_token_id DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE request_logs ADD COLUMN asset_operation_id text;
--> statement-breakpoint
ALTER TABLE credit_ledger ADD COLUMN asset_operation_id text;
--> statement-breakpoint
ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_one_subject CHECK (task_id IS NULL OR asset_operation_id IS NULL);
--> statement-breakpoint
CREATE INDEX credit_ledger_asset_operation_idx ON credit_ledger(asset_operation_id);

--> statement-breakpoint
ALTER TABLE asset_libraries ALTER COLUMN upstream_project_name DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE asset_libraries ADD COLUMN provider_type text NOT NULL DEFAULT 'legacy';
--> statement-breakpoint
ALTER TABLE asset_libraries ADD COLUMN provider_scope text;
--> statement-breakpoint
ALTER TABLE asset_libraries ADD COLUMN config jsonb NOT NULL DEFAULT '{}';
