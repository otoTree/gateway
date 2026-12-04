CREATE TABLE "billing_monthly_summaries" (
	"account_id" text NOT NULL,
	"period" text NOT NULL,
	"entry_count" bigint DEFAULT 0 NOT NULL,
	"captured_credits" numeric(24, 9) DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_monthly_summaries_pk" PRIMARY KEY("account_id","period")
);
--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "billing_version" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "billing_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "sequence" bigserial NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "transaction_id" text;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "balance_delta_credits" numeric(24, 9) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "reserved_delta_credits" numeric(24, 9) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "balance_after_credits" numeric(24, 9);--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "reserved_after_credits" numeric(24, 9);--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "account_version" bigint;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "applied_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "last_error" text;--> statement-breakpoint
UPDATE "credit_ledger" AS ledger
SET
	"transaction_id" = COALESCE(ledger."api_request_id", ledger."task_id", ledger."id"),
	"balance_delta_credits" = CASE
		WHEN ledger."entry_type" = 'adjustment' THEN ledger."amount_credits"
		WHEN ledger."entry_type" = 'capture' THEN -ledger."amount_credits"
		ELSE 0
	END,
	"reserved_delta_credits" = CASE
		WHEN ledger."entry_type" = 'reserve' THEN ledger."amount_credits"
		WHEN ledger."entry_type" = 'release' THEN -ledger."amount_credits"
		WHEN ledger."entry_type" = 'capture' THEN -COALESCE(
			(
				SELECT GREATEST(
					COALESCE(SUM(related."amount_credits") FILTER (WHERE related."entry_type" = 'reserve'), 0)
					- COALESCE(SUM(related."amount_credits") FILTER (WHERE related."entry_type" = 'release'), 0),
					0
				)
				FROM "credit_ledger" AS related
				WHERE COALESCE(related."api_request_id", related."task_id", related."id") = COALESCE(ledger."api_request_id", ledger."task_id", ledger."id")
				HAVING COUNT(*) FILTER (WHERE related."entry_type" = 'reserve') > 0
			),
			LEAST(
				ledger."amount_credits",
				COALESCE((SELECT task."estimated_credits" FROM "generation_tasks" AS task WHERE task."id" = ledger."task_id"), ledger."amount_credits")
			)
		)
		ELSE 0
	END,
	"applied_at" = ledger."created_at",
	"attempt_count" = 1;--> statement-breakpoint
WITH account_deltas AS (
	SELECT
		credit."account_id",
		credit."balance_credits" - COALESCE(SUM(ledger."balance_delta_credits"), 0) AS opening_balance,
		COALESCE(MIN(ledger."created_at"), credit."updated_at") - INTERVAL '1 microsecond' AS opening_at
	FROM "credit_accounts" AS credit
	LEFT JOIN "credit_ledger" AS ledger ON ledger."account_id" = credit."account_id" AND ledger."status" = 'applied'
	GROUP BY credit."account_id", credit."balance_credits", credit."updated_at"
)
INSERT INTO "credit_ledger" (
	"id", "transaction_id", "account_id", "entry_type", "amount_credits", "balance_delta_credits",
	"reserved_delta_credits", "status", "idempotency_key", "reason", "metadata", "applied_at",
	"attempt_count", "created_at", "updated_at"
)
SELECT
	'ledger_migration_opening_balance_' || account_deltas."account_id",
	'migration-opening:' || account_deltas."account_id",
	account_deltas."account_id",
	'adjustment',
	account_deltas.opening_balance,
	account_deltas.opening_balance,
	0,
	'applied',
	'migration:0006:opening-balance:' || account_deltas."account_id",
	'迁移期初余额',
	jsonb_build_object('source', 'migration_0006'),
	account_deltas.opening_at,
	1,
	account_deltas.opening_at,
	account_deltas.opening_at
FROM account_deltas
WHERE account_deltas.opening_balance <> 0;--> statement-breakpoint
WITH account_deltas AS (
	SELECT
		credit."account_id",
		credit."reserved_credits" - COALESCE(SUM(ledger."reserved_delta_credits"), 0) AS opening_reserved,
		COALESCE(MIN(ledger."created_at"), credit."updated_at") - INTERVAL '2 microseconds' AS opening_at
	FROM "credit_accounts" AS credit
	LEFT JOIN "credit_ledger" AS ledger ON ledger."account_id" = credit."account_id" AND ledger."status" = 'applied'
	GROUP BY credit."account_id", credit."reserved_credits", credit."updated_at"
)
INSERT INTO "credit_ledger" (
	"id", "transaction_id", "account_id", "entry_type", "amount_credits", "balance_delta_credits",
	"reserved_delta_credits", "status", "idempotency_key", "reason", "metadata", "applied_at",
	"attempt_count", "created_at", "updated_at"
)
SELECT
	'ledger_migration_opening_reserve_' || account_deltas."account_id",
	'migration-opening:' || account_deltas."account_id",
	account_deltas."account_id",
	'reserve',
	account_deltas.opening_reserved,
	0,
	account_deltas.opening_reserved,
	'applied',
	'migration:0006:opening-reserve:' || account_deltas."account_id",
	'迁移期初冻结',
	jsonb_build_object('source', 'migration_0006'),
	account_deltas.opening_at,
	1,
	account_deltas.opening_at,
	account_deltas.opening_at
FROM account_deltas
WHERE account_deltas.opening_reserved > 0;--> statement-breakpoint
WITH account_deltas AS (
	SELECT
		credit."account_id",
		credit."reserved_credits" - COALESCE(SUM(ledger."reserved_delta_credits"), 0) AS reserved_difference,
		COALESCE(MAX(ledger."created_at"), credit."updated_at") + INTERVAL '1 microsecond' AS reconciliation_at
	FROM "credit_accounts" AS credit
	LEFT JOIN "credit_ledger" AS ledger ON ledger."account_id" = credit."account_id" AND ledger."status" = 'applied'
	GROUP BY credit."account_id", credit."reserved_credits", credit."updated_at"
)
INSERT INTO "credit_ledger" (
	"id", "transaction_id", "account_id", "entry_type", "amount_credits", "balance_delta_credits",
	"reserved_delta_credits", "status", "idempotency_key", "reason", "metadata", "applied_at",
	"attempt_count", "created_at", "updated_at"
)
SELECT
	'ledger_migration_reserved_reconciliation_' || account_deltas."account_id",
	'migration-reconciliation:' || account_deltas."account_id",
	account_deltas."account_id",
	'release',
	-account_deltas.reserved_difference,
	0,
	account_deltas.reserved_difference,
	'applied',
	'migration:0006:reserved-reconciliation:' || account_deltas."account_id",
	'迁移冻结差额校准',
	jsonb_build_object('source', 'migration_0006'),
	account_deltas.reconciliation_at,
	1,
	account_deltas.reconciliation_at,
	account_deltas.reconciliation_at
FROM account_deltas
WHERE account_deltas.reserved_difference < 0;--> statement-breakpoint
WITH ranked AS (
	SELECT
		ledger."id",
		ROW_NUMBER() OVER (PARTITION BY ledger."account_id" ORDER BY ledger."created_at", ledger."sequence", ledger."id") AS account_version,
		SUM(ledger."balance_delta_credits") OVER (
			PARTITION BY ledger."account_id" ORDER BY ledger."created_at", ledger."sequence", ledger."id" ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
		) AS balance_after,
		SUM(ledger."reserved_delta_credits") OVER (
			PARTITION BY ledger."account_id" ORDER BY ledger."created_at", ledger."sequence", ledger."id" ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
		) AS reserved_after
	FROM "credit_ledger" AS ledger
	WHERE ledger."status" = 'applied'
)
UPDATE "credit_ledger" AS ledger
SET
	"account_version" = ranked.account_version,
	"balance_after_credits" = ranked.balance_after,
	"reserved_after_credits" = ranked.reserved_after
FROM ranked
WHERE ledger."id" = ranked."id";--> statement-breakpoint
UPDATE "credit_accounts" AS credit
SET
	"billing_version" = COALESCE((
		SELECT MAX(ledger."account_version") FROM "credit_ledger" AS ledger
		WHERE ledger."account_id" = credit."account_id" AND ledger."status" = 'applied'
	), 0),
	"billing_synced_at" = now();--> statement-breakpoint
INSERT INTO "billing_monthly_summaries" ("account_id", "period", "entry_count", "captured_credits", "created_at", "updated_at")
SELECT
	ledger."account_id",
	to_char(ledger."applied_at" AT TIME ZONE 'UTC', 'YYYY-MM'),
	COUNT(*),
	COALESCE(SUM(ledger."amount_credits") FILTER (WHERE ledger."entry_type" = 'capture'), 0),
	now(),
	now()
FROM "credit_ledger" AS ledger
WHERE ledger."status" = 'applied'
GROUP BY ledger."account_id", to_char(ledger."applied_at" AT TIME ZONE 'UTC', 'YYYY-MM');--> statement-breakpoint
DO $$
BEGIN
	IF EXISTS (
		SELECT 1
		FROM "credit_accounts" AS credit
		LEFT JOIN LATERAL (
			SELECT ledger."balance_after_credits", ledger."reserved_after_credits"
			FROM "credit_ledger" AS ledger
			WHERE ledger."account_id" = credit."account_id" AND ledger."status" = 'applied'
			ORDER BY ledger."account_version" DESC
			LIMIT 1
		) AS latest ON true
		WHERE COALESCE(latest."balance_after_credits", 0) <> credit."balance_credits"
			OR COALESCE(latest."reserved_after_credits", 0) <> credit."reserved_credits"
	) THEN
		RAISE EXCEPTION 'billing ledger backfill does not match credit account snapshots';
	END IF;
	IF EXISTS (
		SELECT 1 FROM "credit_ledger"
		WHERE "status" = 'applied' AND "reserved_after_credits" < 0
	) THEN
		RAISE EXCEPTION 'billing ledger backfill produced a negative reserved balance';
	END IF;
END $$;--> statement-breakpoint
ALTER TABLE "credit_ledger" ALTER COLUMN "transaction_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_monthly_summaries" ADD CONSTRAINT "billing_monthly_summaries_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_monthly_summaries_period_idx" ON "billing_monthly_summaries" USING btree ("period");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_ledger_sequence_unique" ON "credit_ledger" USING btree ("sequence");--> statement-breakpoint
CREATE INDEX "credit_ledger_api_request_idx" ON "credit_ledger" USING btree ("api_request_id");--> statement-breakpoint
CREATE INDEX "credit_ledger_applied_cursor_idx" ON "credit_ledger" USING btree ("applied_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "credit_ledger"."status" = 'applied';--> statement-breakpoint
CREATE INDEX "credit_ledger_account_applied_cursor_idx" ON "credit_ledger" USING btree ("account_id","applied_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "credit_ledger"."status" = 'applied';--> statement-breakpoint
CREATE INDEX "credit_ledger_type_applied_cursor_idx" ON "credit_ledger" USING btree ("entry_type","applied_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "credit_ledger"."status" = 'applied';--> statement-breakpoint
CREATE INDEX "credit_ledger_pending_sequence_idx" ON "credit_ledger" USING btree ("sequence") WHERE "credit_ledger"."status" = 'pending';
