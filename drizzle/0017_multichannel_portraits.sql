DROP INDEX IF EXISTS "model_adapters_single_media_model_unique";
--> statement-breakpoint
ALTER TABLE "model_adapters" ADD COLUMN "priority" integer NOT NULL DEFAULT 100;
--> statement-breakpoint
WITH ordered AS (SELECT id, row_number() OVER (PARTITION BY gateway_model_id ORDER BY created_at, id) * 10 AS p FROM model_adapters) UPDATE model_adapters a SET priority = ordered.p FROM ordered WHERE a.id = ordered.id;
--> statement-breakpoint
ALTER TABLE "pricing_rules" ADD COLUMN "model_adapter_key" text;
--> statement-breakpoint
DROP INDEX IF EXISTS "pricing_rules_one_active_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX "pricing_rules_one_active_unique" ON "pricing_rules" ("model", "capability") WHERE status = 'active' AND model_adapter_key IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "pricing_rules_route_active_unique" ON "pricing_rules" ("model_adapter_key") WHERE status = 'active' AND model_adapter_key IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD COLUMN "route_snapshot" jsonb;
--> statement-breakpoint
ALTER TABLE "generation_tasks" DROP CONSTRAINT IF EXISTS "generation_tasks_stage_valid";
--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD CONSTRAINT "generation_tasks_stage_valid" CHECK (stage IN ('direct','asset_preparing','submitting','provider_processing','materializing','submission_unknown','completed','failed','expired'));
--> statement-breakpoint
CREATE TABLE "portrait_objects" (id text PRIMARY KEY, account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, kind text NOT NULL, data jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE INDEX "portrait_objects_account_kind_idx" ON "portrait_objects" (account_id, kind);
