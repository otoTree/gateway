CREATE TABLE "media_artifacts" (
	"id" text PRIMARY KEY NOT NULL,
	"task_id" text NOT NULL,
	"account_id" text NOT NULL,
	"storage_key" text NOT NULL,
	"mime_type" text NOT NULL,
	"bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_artifacts_storage_key_unique" UNIQUE("storage_key")
);
--> statement-breakpoint
ALTER TABLE "media_artifacts" ADD CONSTRAINT "media_artifacts_task_id_generation_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."generation_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_artifacts" ADD CONSTRAINT "media_artifacts_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "media_artifacts_task_idx" ON "media_artifacts" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "media_artifacts_account_idx" ON "media_artifacts" USING btree ("account_id");
--> statement-breakpoint
ALTER TABLE "generation_tasks" DROP CONSTRAINT IF EXISTS "generation_tasks_stage_valid";
--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD CONSTRAINT "generation_tasks_stage_valid" CHECK ("generation_tasks"."stage" in ('direct', 'asset_preparing', 'submitting', 'provider_processing', 'materializing', 'completed', 'failed', 'expired'));
