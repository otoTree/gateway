import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

describe("billing ledger migration", () => {
  it("backfills deltas, account versions, snapshots, opening balances, and monthly summaries", async () => {
    const database = new PGlite();
    try {
      for (const file of [
        "0000_known_triathlon.sql",
        "0001_powerful_doomsday.sql",
        "0002_military_multiple_man.sql",
        "0003_noisy_living_lightning.sql",
        "0004_repair_task_completion_time.sql",
        "0005_easy_starbolt.sql"
      ]) {
        await executeMigration(database, file);
      }
      await database.exec(`
        INSERT INTO accounts(id, name, type, status, billing_mode, metadata, created_at, updated_at)
        VALUES
          ('acct-history', 'History', 'customer', 'active', 'prepaid', '{}', '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z'),
          ('acct-opening', 'Opening', 'customer', 'active', 'prepaid', '{}', '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z'),
          ('acct-incomplete', 'Incomplete', 'customer', 'active', 'prepaid', '{}', '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z');
        INSERT INTO credit_accounts(id, account_id, balance_credits, reserved_credits, updated_at)
        VALUES
          ('credit-history', 'acct-history', 90, 10, '2026-07-01T00:00:03Z'),
          ('credit-opening', 'acct-opening', 50, 0, '2026-07-01T00:00:03Z'),
          ('credit-incomplete', 'acct-incomplete', 9, 0, '2026-07-01T00:00:03Z');
        INSERT INTO credit_ledger(
          id, account_id, entry_type, amount_credits, status, idempotency_key, reason, metadata, created_at, updated_at
        ) VALUES
          ('ledger-adjust', 'acct-history', 'adjustment', 100, 'applied', 'adjust:history', 'recharge', '{}', '2026-07-01T00:00:01Z', '2026-07-01T00:00:01Z'),
          ('ledger-reserve', 'acct-history', 'reserve', 20, 'applied', 'reserve:history', 'reserve', '{}', '2026-07-01T00:00:02Z', '2026-07-01T00:00:02Z'),
          ('ledger-capture', 'acct-history', 'capture', 10, 'applied', 'capture:history', 'capture', '{}', '2026-07-01T00:00:03Z', '2026-07-01T00:00:03Z'),
          ('ledger-incomplete-adjust', 'acct-incomplete', 'adjustment', 10, 'applied', 'adjust:incomplete', 'recharge', '{}', '2026-07-01T00:00:01Z', '2026-07-01T00:00:01Z'),
          ('ledger-incomplete-reserve', 'acct-incomplete', 'reserve', 5, 'applied', 'reserve:incomplete', 'reserve', '{}', '2026-07-01T00:00:02Z', '2026-07-01T00:00:02Z'),
          ('ledger-incomplete-capture', 'acct-incomplete', 'capture', 1, 'applied', 'capture:incomplete', 'capture', '{}', '2026-07-01T00:00:03Z', '2026-07-01T00:00:03Z');
      `);

      await executeMigration(database, "0006_wet_strong_guy.sql");
      await executeMigration(database, "0007_redis_billing_ledger.sql");

      const history = await database.query<{
        id: string;
        balance_delta_credits: string;
        reserved_delta_credits: string;
        balance_after_credits: string;
        reserved_after_credits: string;
        account_version: number;
      }>(`
        SELECT id, balance_delta_credits, reserved_delta_credits, balance_after_credits,
          reserved_after_credits, account_version
        FROM credit_ledger
        WHERE account_id = 'acct-history'
        ORDER BY account_version
      `);
      expect(history.rows).toEqual([
        expect.objectContaining({ id: "ledger-adjust", balance_delta_credits: "100.000000000", reserved_delta_credits: "0.000000000", balance_after_credits: "100.000000000", reserved_after_credits: "0.000000000", account_version: 1 }),
        expect.objectContaining({ id: "ledger-reserve", balance_delta_credits: "0.000000000", reserved_delta_credits: "20.000000000", balance_after_credits: "100.000000000", reserved_after_credits: "20.000000000", account_version: 2 }),
        expect.objectContaining({ id: "ledger-capture", balance_delta_credits: "-10.000000000", reserved_delta_credits: "-10.000000000", balance_after_credits: "90.000000000", reserved_after_credits: "10.000000000", account_version: 3 })
      ]);
      const opening = await database.query<{ amount_credits: string; balance_after_credits: string; account_version: number }>(`
        SELECT amount_credits, balance_after_credits, account_version
        FROM credit_ledger
        WHERE account_id = 'acct-opening'
      `);
      expect(opening.rows).toEqual([{ amount_credits: "50.000000000", balance_after_credits: "50.000000000", account_version: 1 }]);
      const reconciliation = await database.query<{ amount_credits: string; reserved_after_credits: string; account_version: number }>(`
        SELECT amount_credits, reserved_after_credits, account_version
        FROM credit_ledger
        WHERE account_id = 'acct-incomplete' AND reason = '迁移冻结差额校准'
      `);
      expect(reconciliation.rows).toEqual([{ amount_credits: "4.000000000", reserved_after_credits: "0.000000000", account_version: 4 }]);
      const accounts = await database.query<{ account_id: string; billing_version: number }>(`
        SELECT account_id, billing_version FROM credit_accounts ORDER BY account_id
      `);
      expect(accounts.rows).toEqual([
        { account_id: "acct-history", billing_version: 3 },
        { account_id: "acct-incomplete", billing_version: 4 },
        { account_id: "acct-opening", billing_version: 1 }
      ]);
      const summaries = await database.query<{ account_id: string; entry_count: number; captured_credits: string }>(`
        SELECT account_id, entry_count, captured_credits FROM billing_monthly_summaries ORDER BY account_id
      `);
      expect(summaries.rows).toEqual([
        { account_id: "acct-history", entry_count: 3, captured_credits: "10.000000000" },
        { account_id: "acct-incomplete", entry_count: 4, captured_credits: "1.000000000" },
        { account_id: "acct-opening", entry_count: 1, captured_credits: "0.000000000" }
      ]);
    } finally {
      await database.close();
    }
  });
});

async function executeMigration(database: PGlite, file: string): Promise<void> {
  const source = readFileSync(resolve(process.cwd(), "drizzle", file), "utf8");
  for (const statement of source.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean)) {
    await database.exec(statement);
  }
}
