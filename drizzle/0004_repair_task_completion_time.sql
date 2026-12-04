UPDATE "generation_tasks" AS "task"
SET "finished_at" = "ledger"."created_at"
FROM "credit_ledger" AS "ledger"
WHERE "task"."billing_ledger_id" = "ledger"."id"
  AND "task"."status" = 'completed'
  AND "task"."billing_status" = 'captured'
  AND "ledger"."entry_type" = 'capture'
  AND (
    "task"."finished_at" IS NULL
    OR "task"."finished_at" > "ledger"."created_at" + INTERVAL '1 second'
  );
