CREATE TYPE "public"."account_status" AS ENUM('active', 'suspended', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."admin_role" AS ENUM('super_admin', 'ops_admin', 'account_admin');--> statement-breakpoint
CREATE TYPE "public"."billing_mode" AS ENUM('prepaid', 'postpaid');--> statement-breakpoint
CREATE TYPE "public"."billing_status" AS ENUM('none', 'reserved', 'captured', 'released');--> statement-breakpoint
CREATE TYPE "public"."billing_unit" AS ENUM('request', 'image', 'second', 'minute', 'text_1k');--> statement-breakpoint
CREATE TYPE "public"."capability" AS ENUM('text', 'image', 'video');--> statement-breakpoint
CREATE TYPE "public"."customer_group_status" AS ENUM('active', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."http_method" AS ENUM('GET', 'POST');--> statement-breakpoint
CREATE TYPE "public"."ledger_entry_type" AS ENUM('reserve', 'capture', 'release', 'adjustment');--> statement-breakpoint
CREATE TYPE "public"."ledger_status" AS ENUM('applied', 'ignored');--> statement-breakpoint
CREATE TYPE "public"."model_access_mode" AS ENUM('all', 'selected');--> statement-breakpoint
CREATE TYPE "public"."pricing_mode" AS ENUM('token', 'unit');--> statement-breakpoint
CREATE TYPE "public"."pricing_status" AS ENUM('active', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."provider_auth_mode" AS ENUM('bearer', 'api_key_header', 'api_key_query', 'basic', 'custom_headers', 'tencent_tc3', 'none');--> statement-breakpoint
CREATE TYPE "public"."provider_status" AS ENUM('available', 'degraded', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."request_protocol" AS ENUM('openai', 'anthropic', 'gateway');--> statement-breakpoint
CREATE TYPE "public"."request_status" AS ENUM('received', 'processing', 'completed', 'failed', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."task_status" AS ENUM('queued', 'processing', 'completed', 'failed', 'expired');--> statement-breakpoint
CREATE TYPE "public"."token_status" AS ENUM('active', 'revoked', 'expired');--> statement-breakpoint
CREATE TYPE "public"."usage_bucket_type" AS ENUM('minute', 'day', 'month');--> statement-breakpoint
CREATE TYPE "public"."usage_source" AS ENUM('provider', 'estimated');--> statement-breakpoint
CREATE TYPE "public"."user_status" AS ENUM('active', 'disabled');--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"type" text DEFAULT 'customer' NOT NULL,
	"status" "account_status" DEFAULT 'active' NOT NULL,
	"billing_mode" "billing_mode" DEFAULT 'prepaid' NOT NULL,
	"billing_group_id" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "api_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"created_by_admin_id" text,
	"name" text NOT NULL,
	"token_prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_by_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"scopes" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"model_access_mode" "model_access_mode" DEFAULT 'selected' NOT NULL,
	"allowed_adapter_keys" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"allowed_capabilities" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"rate_limit" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"budget" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ip_allowlist" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"status" "token_status" DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "credit_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"balance_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"reserved_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_accounts_reserved_nonnegative" CHECK ("credit_accounts"."reserved_credits" >= 0)
);
--> statement-breakpoint
CREATE TABLE "credit_ledger" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"task_id" text,
	"api_token_id" text,
	"api_request_id" text,
	"entry_type" "ledger_entry_type" NOT NULL,
	"amount_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"status" "ledger_status" DEFAULT 'applied' NOT NULL,
	"idempotency_key" text NOT NULL,
	"reason" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "customer_groups" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"billing_multiplier" numeric(12, 6) DEFAULT 1 NOT NULL,
	"status" "customer_group_status" DEFAULT 'active' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_groups_multiplier_positive" CHECK ("customer_groups"."billing_multiplier" > 0)
);
--> statement-breakpoint
CREATE TABLE "gateway_models" (
	"id" text PRIMARY KEY NOT NULL,
	"model_key" text NOT NULL,
	"display_name" text NOT NULL,
	"capability" "capability" NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_models_key_unique" UNIQUE("model_key")
);
--> statement-breakpoint
CREATE TABLE "generation_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"api_token_id" text,
	"api_request_id" text,
	"request_id" text NOT NULL,
	"task_type" "capability" NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"model_adapter_key" text,
	"status" "task_status" NOT NULL,
	"provider_task_id" text,
	"request_payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"response_payload" jsonb,
	"outputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error_code" text,
	"error_message" text,
	"estimated_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"captured_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cached_input_tokens" bigint DEFAULT 0 NOT NULL,
	"usage_source" "usage_source",
	"pricing_rule_id" text,
	"billing_group_id" text,
	"billing_multiplier" numeric(12, 6) DEFAULT 1 NOT NULL,
	"billing_status" "billing_status" DEFAULT 'none' NOT NULL,
	"billing_ledger_id" text,
	"poll_count" integer DEFAULT 0 NOT NULL,
	"next_poll_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_adapters" (
	"id" text PRIMARY KEY NOT NULL,
	"gateway_model_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"adapter_key" text NOT NULL,
	"model_key" text NOT NULL,
	"display_name" text NOT NULL,
	"capability" "capability" NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"endpoint" text NOT NULL,
	"method" "http_method" DEFAULT 'POST' NOT NULL,
	"parameter_schema" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"request_mapping" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"response_mapping" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"poll" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"streaming" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rate_limit" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"fallback" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pricing_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"model" text NOT NULL,
	"capability" "capability" NOT NULL,
	"pricing_mode" "pricing_mode" NOT NULL,
	"input_credits_per_million_tokens" numeric(24, 9) DEFAULT 0 NOT NULL,
	"output_credits_per_million_tokens" numeric(24, 9) DEFAULT 0 NOT NULL,
	"cached_input_credits_per_million_tokens" numeric(24, 9) DEFAULT 0 NOT NULL,
	"minimum_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"billing_unit" "billing_unit" NOT NULL,
	"base_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"unit_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"setting_multipliers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"currency_cost" numeric(24, 9) DEFAULT 0 NOT NULL,
	"margin_percent" numeric(12, 6) DEFAULT 0 NOT NULL,
	"status" "pricing_status" DEFAULT 'active' NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "providers" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"base_url" text NOT NULL,
	"auth_mode" "provider_auth_mode" NOT NULL,
	"secret_ref" text DEFAULT '' NOT NULL,
	"common_headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"common_query" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "provider_status" DEFAULT 'available' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"request_id" text NOT NULL,
	"client_request_id" text,
	"idempotency_key" text,
	"account_id" text NOT NULL,
	"api_token_id" text NOT NULL,
	"api_token_name_snapshot" text NOT NULL,
	"protocol" "request_protocol" NOT NULL,
	"endpoint" text NOT NULL,
	"method" text NOT NULL,
	"model" text,
	"provider" text,
	"capability" "capability",
	"status" "request_status" NOT NULL,
	"status_code" integer NOT NULL,
	"generation_task_id" text,
	"estimated_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"captured_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cached_input_tokens" bigint DEFAULT 0 NOT NULL,
	"usage_source" "usage_source",
	"pricing_rule_id" text,
	"billing_group_id" text,
	"billing_multiplier" numeric(12, 6) DEFAULT 1 NOT NULL,
	"request_bytes" bigint DEFAULT 0 NOT NULL,
	"response_bytes" bigint DEFAULT 0 NOT NULL,
	"duration_ms" bigint DEFAULT 0 NOT NULL,
	"source_ip" text NOT NULL,
	"user_agent" text,
	"error_code" text,
	"error_message" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_buckets" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"api_token_id" text NOT NULL,
	"bucket_type" "usage_bucket_type" NOT NULL,
	"bucket_key" text NOT NULL,
	"request_count" bigint DEFAULT 0 NOT NULL,
	"reserved_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"captured_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" "admin_role" NOT NULL,
	"account_id" text,
	"status" "user_status" DEFAULT 'active' NOT NULL,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_customer_account_required" CHECK ("users"."role" <> 'account_admin' OR "users"."account_id" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_billing_group_id_customer_groups_id_fk" FOREIGN KEY ("billing_group_id") REFERENCES "public"."customer_groups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_created_by_admin_id_users_id_fk" FOREIGN KEY ("created_by_admin_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD CONSTRAINT "credit_accounts_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_task_id_generation_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."generation_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_api_token_id_api_tokens_id_fk" FOREIGN KEY ("api_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_api_request_id_request_logs_id_fk" FOREIGN KEY ("api_request_id") REFERENCES "public"."request_logs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD CONSTRAINT "generation_tasks_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD CONSTRAINT "generation_tasks_api_token_id_api_tokens_id_fk" FOREIGN KEY ("api_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD CONSTRAINT "generation_tasks_api_request_id_request_logs_id_fk" FOREIGN KEY ("api_request_id") REFERENCES "public"."request_logs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD CONSTRAINT "generation_tasks_pricing_rule_id_pricing_rules_id_fk" FOREIGN KEY ("pricing_rule_id") REFERENCES "public"."pricing_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_tasks" ADD CONSTRAINT "generation_tasks_billing_group_id_customer_groups_id_fk" FOREIGN KEY ("billing_group_id") REFERENCES "public"."customer_groups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_adapters" ADD CONSTRAINT "model_adapters_gateway_model_id_gateway_models_id_fk" FOREIGN KEY ("gateway_model_id") REFERENCES "public"."gateway_models"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_adapters" ADD CONSTRAINT "model_adapters_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pricing_rules" ADD CONSTRAINT "pricing_rules_model_gateway_models_model_key_fk" FOREIGN KEY ("model") REFERENCES "public"."gateway_models"("model_key") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "request_logs" ADD CONSTRAINT "request_logs_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_logs" ADD CONSTRAINT "request_logs_api_token_id_api_tokens_id_fk" FOREIGN KEY ("api_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_logs" ADD CONSTRAINT "request_logs_pricing_rule_id_pricing_rules_id_fk" FOREIGN KEY ("pricing_rule_id") REFERENCES "public"."pricing_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_logs" ADD CONSTRAINT "request_logs_billing_group_id_customer_groups_id_fk" FOREIGN KEY ("billing_group_id") REFERENCES "public"."customer_groups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_buckets" ADD CONSTRAINT "usage_buckets_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_buckets" ADD CONSTRAINT "usage_buckets_api_token_id_api_tokens_id_fk" FOREIGN KEY ("api_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "accounts_status_idx" ON "accounts" USING btree ("status");--> statement-breakpoint
CREATE INDEX "accounts_billing_group_idx" ON "accounts" USING btree ("billing_group_id");--> statement-breakpoint
CREATE UNIQUE INDEX "api_tokens_hash_unique" ON "api_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "api_tokens_account_idx" ON "api_tokens" USING btree ("account_id","status");--> statement-breakpoint
CREATE INDEX "api_tokens_prefix_idx" ON "api_tokens" USING btree ("token_prefix");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_accounts_account_unique" ON "credit_accounts" USING btree ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_ledger_idempotency_unique" ON "credit_ledger" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "credit_ledger_account_created_idx" ON "credit_ledger" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "credit_ledger_task_idx" ON "credit_ledger" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_groups_name_unique" ON "customer_groups" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "gateway_models_catalog_idx" ON "gateway_models" USING btree ("capability","enabled");--> statement-breakpoint
CREATE INDEX "generation_tasks_account_created_idx" ON "generation_tasks" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "generation_tasks_provider_task_idx" ON "generation_tasks" USING btree ("provider_task_id");--> statement-breakpoint
CREATE INDEX "generation_tasks_due_idx" ON "generation_tasks" USING btree ("status","next_poll_at");--> statement-breakpoint
CREATE UNIQUE INDEX "model_adapters_gateway_model_unique" ON "model_adapters" USING btree ("gateway_model_id");--> statement-breakpoint
CREATE UNIQUE INDEX "model_adapters_key_unique" ON "model_adapters" USING btree ("adapter_key");--> statement-breakpoint
CREATE INDEX "model_adapters_provider_idx" ON "model_adapters" USING btree ("provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pricing_rules_one_active_unique" ON "pricing_rules" USING btree ("model","capability") WHERE "pricing_rules"."status" = 'active';--> statement-breakpoint
CREATE INDEX "pricing_rules_model_idx" ON "pricing_rules" USING btree ("model","capability","status");--> statement-breakpoint
CREATE UNIQUE INDEX "providers_slug_unique" ON "providers" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "providers_status_idx" ON "providers" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "request_logs_request_id_unique" ON "request_logs" USING btree ("request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "request_logs_idempotency_unique" ON "request_logs" USING btree ("api_token_id","idempotency_key") WHERE "request_logs"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "request_logs_account_created_idx" ON "request_logs" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "request_logs_token_created_idx" ON "request_logs" USING btree ("api_token_id","created_at");--> statement-breakpoint
CREATE INDEX "request_logs_status_created_idx" ON "request_logs" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_token_hash_unique" ON "sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expiry_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "usage_buckets_token_type_key_unique" ON "usage_buckets" USING btree ("api_token_id","bucket_type","bucket_key");--> statement-breakpoint
CREATE INDEX "usage_buckets_account_type_key_idx" ON "usage_buckets" USING btree ("account_id","bucket_type","bucket_key");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_unique" ON "users" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "users_one_customer_login_unique" ON "users" USING btree ("account_id") WHERE "users"."role" = 'account_admin';--> statement-breakpoint
CREATE INDEX "users_account_idx" ON "users" USING btree ("account_id");