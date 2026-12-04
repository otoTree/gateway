ALTER TYPE "public"."request_protocol" ADD VALUE 'asset';--> statement-breakpoint
CREATE TABLE "asset_libraries" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"project_key" text NOT NULL,
	"provider_id" text NOT NULL,
	"upstream_project_name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "asset_library_access_mode" "model_access_mode" DEFAULT 'all' NOT NULL;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "allowed_asset_library_keys" text[] DEFAULT ARRAY[]::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "request_logs" ADD COLUMN "asset_library_id" text;--> statement-breakpoint
ALTER TABLE "request_logs" ADD COLUMN "asset_library_key" text;--> statement-breakpoint
ALTER TABLE "request_logs" ADD COLUMN "asset_action" text;--> statement-breakpoint
ALTER TABLE "asset_libraries" ADD CONSTRAINT "asset_libraries_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "asset_libraries_project_key_unique" ON "asset_libraries" USING btree ("project_key");--> statement-breakpoint
CREATE INDEX "asset_libraries_provider_idx" ON "asset_libraries" USING btree ("provider_id");--> statement-breakpoint
CREATE INDEX "asset_libraries_enabled_idx" ON "asset_libraries" USING btree ("enabled");--> statement-breakpoint
ALTER TABLE "request_logs" ADD CONSTRAINT "request_logs_asset_library_id_asset_libraries_id_fk" FOREIGN KEY ("asset_library_id") REFERENCES "public"."asset_libraries"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "request_logs_asset_library_created_idx" ON "request_logs" USING btree ("asset_library_id","created_at");
--> statement-breakpoint
UPDATE "api_tokens"
SET "scopes" = array_append("scopes", 'assets:access'), "updated_at" = now()
WHERE NOT ('assets:access' = ANY("scopes"));
