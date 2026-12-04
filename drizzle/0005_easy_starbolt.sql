ALTER TABLE "providers" ADD COLUMN "config" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
UPDATE "gateway_models"
SET "enabled" = false, "updated_at" = now()
WHERE "capability" = 'image';--> statement-breakpoint
UPDATE "model_adapters"
SET "enabled" = false, "updated_at" = now()
WHERE "capability" = 'image';--> statement-breakpoint
UPDATE "api_tokens"
SET
  "allowed_capabilities" = array_append("allowed_capabilities", 'image'),
  "updated_at" = now()
WHERE "status" = 'active'
  AND "model_access_mode" = 'all'
  AND NOT ('image' = ANY("allowed_capabilities"));--> statement-breakpoint
UPDATE "api_tokens"
SET
  "scopes" = array_append("scopes", 'image:generate'),
  "updated_at" = now()
WHERE "status" = 'active'
  AND "model_access_mode" = 'all'
  AND NOT ('image:generate' = ANY("scopes"));
