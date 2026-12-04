ALTER TABLE "asset_conversions" ADD COLUMN "failure_records" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD COLUMN "failure_records" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "request_logs" ADD COLUMN "failure_records" jsonb DEFAULT '[]'::jsonb NOT NULL;