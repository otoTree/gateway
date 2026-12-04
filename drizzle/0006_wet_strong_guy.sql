ALTER TABLE "credit_ledger" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
CREATE TYPE "public"."ledger_status_next" AS ENUM('pending', 'applied', 'ignored', 'failed');--> statement-breakpoint
ALTER TABLE "credit_ledger" ALTER COLUMN "status" TYPE "public"."ledger_status_next" USING "status"::text::"public"."ledger_status_next";--> statement-breakpoint
DROP TYPE "public"."ledger_status";--> statement-breakpoint
ALTER TYPE "public"."ledger_status_next" RENAME TO "ledger_status";--> statement-breakpoint
ALTER TABLE "credit_ledger" ALTER COLUMN "status" SET DEFAULT 'applied';
