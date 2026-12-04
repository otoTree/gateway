CREATE TABLE "config_change_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"sequence" bigserial NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"operation" text NOT NULL,
	"old_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"new_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_change_outbox_operation_valid" CHECK ("config_change_outbox"."operation" in ('create', 'update', 'delete'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "config_change_outbox_sequence_unique" ON "config_change_outbox" USING btree ("sequence");
--> statement-breakpoint
CREATE INDEX "config_change_outbox_pending_idx" ON "config_change_outbox" USING btree ("processed_at", "next_attempt_at", "sequence");
