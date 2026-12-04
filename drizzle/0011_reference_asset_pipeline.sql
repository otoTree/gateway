ALTER TYPE "public"."provider_auth_mode" ADD VALUE 'volcengine_ak' BEFORE 'none';--> statement-breakpoint
CREATE TABLE "asset_conversions" (
	"id" text PRIMARY KEY NOT NULL,
	"asset_library_id" text NOT NULL,
	"asset_type" text NOT NULL,
	"source_url" text NOT NULL,
	"source_fingerprint" text NOT NULL,
	"upstream_asset_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_code" text,
	"error_message" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "asset_conversions_type_valid" CHECK ("asset_conversions"."asset_type" in ('Image', 'Video', 'Audio')),
	CONSTRAINT "asset_conversions_status_valid" CHECK ("asset_conversions"."status" in ('pending', 'processing', 'active', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "asset_libraries" ADD COLUMN "upstream_group_id" text;--> statement-breakpoint
ALTER TABLE "asset_libraries" ADD COLUMN "readiness" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "asset_libraries" ADD COLUMN "readiness_error" text;--> statement-breakpoint
ALTER TABLE "asset_libraries" ADD COLUMN "last_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD COLUMN "stage" text DEFAULT 'direct' NOT NULL;--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD COLUMN "asset_preparation" jsonb;--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD COLUMN "worker_lease_owner" text;--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD COLUMN "worker_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "model_adapters" ADD COLUMN "asset_library_id" text;--> statement-breakpoint
ALTER TABLE "asset_conversions" ADD CONSTRAINT "asset_conversions_asset_library_id_asset_libraries_id_fk" FOREIGN KEY ("asset_library_id") REFERENCES "public"."asset_libraries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "asset_conversions_source_unique" ON "asset_conversions" USING btree ("asset_library_id","asset_type","source_fingerprint");--> statement-breakpoint
CREATE INDEX "asset_conversions_status_lease_idx" ON "asset_conversions" USING btree ("status","lease_until");--> statement-breakpoint
CREATE INDEX "asset_conversions_upstream_asset_idx" ON "asset_conversions" USING btree ("upstream_asset_id");--> statement-breakpoint
ALTER TABLE "model_adapters" ADD CONSTRAINT "model_adapters_asset_library_id_asset_libraries_id_fk" FOREIGN KEY ("asset_library_id") REFERENCES "public"."asset_libraries"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "asset_libraries_readiness_idx" ON "asset_libraries" USING btree ("readiness");--> statement-breakpoint
CREATE INDEX "generation_tasks_asset_worker_idx" ON "generation_tasks" USING btree ("stage","next_poll_at","worker_lease_until") WHERE "generation_tasks"."task_type" = 'video' AND "generation_tasks"."status" = 'processing' AND "generation_tasks"."stage" in ('asset_preparing', 'submitting');--> statement-breakpoint
CREATE INDEX "model_adapters_asset_library_idx" ON "model_adapters" USING btree ("asset_library_id");--> statement-breakpoint
ALTER TABLE "asset_libraries" ADD CONSTRAINT "asset_libraries_readiness_valid" CHECK ("asset_libraries"."readiness" in ('pending', 'ready', 'error', 'disabled'));--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD CONSTRAINT "generation_tasks_stage_valid" CHECK ("generation_tasks"."stage" in ('direct', 'asset_preparing', 'submitting', 'provider_processing', 'completed', 'failed', 'expired'));