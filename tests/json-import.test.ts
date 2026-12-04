import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadAndNormalize } from "../scripts/import-json-to-database.js";
import { openDatabase } from "../src/db/client.js";
import { DatabaseStore } from "../src/repositories/database-store.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("legacy JSON billing import", () => {
  it("rebuilds generated sequences, deltas, snapshots, account versions, and monthly summaries", async () => {
    const directory = mkdtempSync(join(tmpdir(), "gateway-old-json-test-"));
    temporaryDirectories.push(directory);
    const sourceFile = join(directory, "gateway-store.json");
    const createdAt = "2026-07-01T00:00:00.000Z";
    writeFileSync(
      sourceFile,
      JSON.stringify({
        customerGroups: [],
        accounts: [
          oldAccount("acct-history", "History", createdAt),
          oldAccount("acct-opening", "Opening", createdAt),
          oldAccount("acct-incomplete", "Incomplete", createdAt)
        ],
        creditAccounts: [
          oldCreditAccount("credit-history", "acct-history", 90, 0, "2026-07-01T00:00:03.000Z"),
          oldCreditAccount("credit-opening", "acct-opening", 50, 0, "2026-07-01T00:00:03.000Z"),
          oldCreditAccount("credit-incomplete", "acct-incomplete", 9, 0, "2026-07-01T00:00:03.000Z")
        ],
        users: [],
        sessions: [],
        providers: [],
        models: [],
        modelAdapters: [],
        pricingRules: [],
        apiTokens: [],
        requestLogs: [],
        generationTasks: [],
        creditLedger: [
          oldLedger("ledger-adjust", "acct-history", "adjustment", 100, "adjust:history", "2026-07-01T00:00:01.000Z"),
          oldLedger("ledger-reserve", "acct-history", "reserve", 20, "reserve:history", "2026-07-01T00:00:02.000Z", "request-history"),
          oldLedger("ledger-capture", "acct-history", "capture", 10, "capture:history", "2026-07-01T00:00:03.000Z", "request-history"),
          oldLedger("ledger-incomplete-adjust", "acct-incomplete", "adjustment", 10, "adjust:incomplete", "2026-07-01T00:00:01.000Z"),
          oldLedger("ledger-incomplete-reserve", "acct-incomplete", "reserve", 5, "reserve:incomplete", "2026-07-01T00:00:02.000Z"),
          oldLedger("ledger-incomplete-capture", "acct-incomplete", "capture", 1, "capture:incomplete", "2026-07-01T00:00:03.000Z")
        ],
        usageBuckets: []
      })
    );

    const normalized = loadAndNormalize(sourceFile, "test-token-pepper");
    expect(normalized.snapshot.creditLedger.every((entry) => !("sequence" in entry))).toBe(true);
    expect(normalized.snapshot.creditLedger.every((entry) => Boolean(entry.transactionId))).toBe(true);
    expect(normalized.snapshot.creditLedger).toContainEqual(
      expect.objectContaining({
        id: "ledger-capture",
        balanceDeltaCredits: -10,
        reservedDeltaCredits: -20,
        balanceAfterCredits: 90,
        reservedAfterCredits: 0,
        accountVersion: 3
      })
    );
    expect(normalized.snapshot.creditLedger).toContainEqual(
      expect.objectContaining({
        accountId: "acct-incomplete",
        entryType: "release",
        amountCredits: 4,
        reason: "JSON 导入冻结差额校准",
        accountVersion: 4
      })
    );

    const connection = await openDatabase({ databaseUrl: "pglite://memory", databaseMaxConnections: 1, autoMigrate: true });
    try {
      const store = new DatabaseStore(connection.db, "test-token-pepper");
      await store.importSnapshot(normalized.snapshot);

      const history = (await store.listLedger("acct-history")).sort(
        (left, right) => (left.accountVersion ?? 0) - (right.accountVersion ?? 0)
      );
      expect(history.every((entry) => entry.sequence > 0)).toBe(true);
      expect(history.map((entry) => entry.sequence)).toEqual(
        [...history.map((entry) => entry.sequence)].sort((left, right) => left - right)
      );
      expect(new Set(history.map((entry) => entry.sequence)).size).toBe(history.length);
      expect(history.map((entry) => [entry.balanceAfterCredits, entry.reservedAfterCredits])).toEqual([
        [100, 0],
        [100, 20],
        [90, 0]
      ]);

      const opening = await store.listLedger("acct-opening");
      expect(opening).toHaveLength(1);
      expect(opening[0]).toMatchObject({
        entryType: "adjustment",
        amountCredits: 50,
        balanceAfterCredits: 50,
        reservedAfterCredits: 0,
        accountVersion: 1
      });

      const credits = await store.listCreditAccounts();
      expect(credits.map((credit) => [credit.accountId, credit.billingVersion]).sort()).toEqual([
        ["acct-history", 3],
        ["acct-incomplete", 4],
        ["acct-opening", 1]
      ]);
      expect(await store.getBillingMonthlySummary("acct-history", "2026-07")).toMatchObject({
        entryCount: 3,
        capturedCredits: 10
      });
      expect(await store.getBillingMonthlySummary("acct-incomplete", "2026-07")).toMatchObject({
        entryCount: 4,
        capturedCredits: 1
      });
      expect(await store.getBillingMonthlySummary("acct-opening", "2026-07")).toMatchObject({
        entryCount: 1,
        capturedCredits: 0
      });
    } finally {
      await connection.close();
    }
  });
});

function oldAccount(id: string, name: string, timestamp: string) {
  return {
    id,
    name,
    type: "customer",
    status: "active",
    billingMode: "prepaid",
    metadata: {},
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function oldCreditAccount(id: string, accountId: string, balanceCredits: number, reservedCredits: number, updatedAt: string) {
  return { id, accountId, balanceCredits, reservedCredits, updatedAt };
}

function oldLedger(
  id: string,
  accountId: string,
  entryType: "reserve" | "capture" | "release" | "adjustment",
  amountCredits: number,
  idempotencyKey: string,
  timestamp: string,
  apiRequestId: string | null = null
) {
  return {
    id,
    accountId,
    taskId: null,
    apiTokenId: null,
    apiRequestId,
    entryType,
    amountCredits,
    status: "applied",
    idempotencyKey,
    reason: entryType,
    metadata: {},
    createdAt: timestamp,
    updatedAt: timestamp
  };
}
