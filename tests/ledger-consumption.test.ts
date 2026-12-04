import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client.js";
import { DatabaseStore } from "../src/repositories/database-store.js";
import { loadConfig } from "../src/config/env.js";
import { buildServer } from "../src/server.js";
import type { NewCreditLedgerEntry } from "../src/domain/types.js";

async function entry(store: DatabaseStore, accountId: string, amountCredits: number, at: string, patch: Partial<NewCreditLedgerEntry> = {}) {
  const key = randomUUID();
  return store.addLedger({ id: key, accountId, taskId: null, apiTokenId: null, apiRequestId: null,
    entryType: "capture", amountCredits, status: "applied", idempotencyKey: key, reason: "test consumption",
    metadata: {}, createdAt: at, updatedAt: at, ...patch });
}

for (const databaseUrl of ["pglite://memory", ...(process.env.TEST_LEDGER_DATABASE_URL ? [process.env.TEST_LEDGER_DATABASE_URL] : [])]) {
  describe(`ledger consumption (${databaseUrl.startsWith("pglite") ? "PGlite" : "PostgreSQL"})`, () => {
    it("sums exact applied captures by Shanghai settlement day/month and across all history", async () => {
      const db = await openDatabase({ databaseUrl, databaseMaxConnections: 2, autoMigrate: true });
      try {
        const store = new DatabaseStore(db.db, "test-pepper");
        const reference = new Date("2027-01-01T00:30:00+08:00");
        const baseline = await store.ledgerConsumptionSummary(undefined, reference);
        const customer = await store.createAccount({ name: "consumption", initialCredits: 0 });
        const other = await store.createAccount({ name: "other", initialCredits: 0 });
        await entry(store, customer.id, 1.1, "2026-12-31T15:59:59.999Z");
        await entry(store, customer.id, 0.1, "2026-12-31T16:00:00.000Z");
        await entry(store, customer.id, 0.2, "2027-01-01T15:59:59.999Z");
        await entry(store, customer.id, 0.3, "2027-01-01T16:00:00.000Z");
        await entry(store, customer.id, 0.4, "2027-01-31T16:00:00.000Z");
        await entry(store, customer.id, 12.345678901, "2026-11-01T00:00:00.000Z", { appliedAt: "2026-12-31T16:00:00.000Z" });
        await entry(store, customer.id, 0.000000009, "2026-12-31T16:00:00.000Z", { appliedAt: null });
        for (const entryType of ["adjustment", "reserve", "release"] as const) await entry(store, customer.id, 999, reference.toISOString(), { entryType });
        for (const status of ["pending", "failed", "ignored"] as const) await entry(store, customer.id, 999, reference.toISOString(), { status });
        await entry(store, other.id, 1000, reference.toISOString());
        expect(await store.ledgerConsumptionSummary(customer.id, reference)).toEqual({ timezone: "Asia/Shanghai", day: "2027-01-01", month: "2027-01",
          dailyCredits: 12.64567891, monthlyCredits: 12.94567891, lifetimeCredits: 14.44567891 });
        const global = await store.ledgerConsumptionSummary(undefined, reference);
        expect(global.dailyCredits).toBeCloseTo(baseline.dailyCredits + 1012.64567891, 8);
        expect(global.monthlyCredits).toBeCloseTo(baseline.monthlyCredits + 1012.94567891, 8);
        expect(global.lifetimeCredits).toBeCloseTo(baseline.lifetimeCredits + 1014.44567891, 8);
        expect(await store.ledgerConsumptionSummary("unknown", reference)).toMatchObject({ dailyCredits: 0, monthlyCredits: 0, lifetimeCredits: 0 });
      } finally { await db.close(); }
    });
  });
}

describe("ledger consumption API", () => {
  it("keeps account totals across pages and row filters, and isolates customer sessions", async () => {
    const built = await buildServer({ ...loadConfig(), nodeEnv: "test", databaseUrl: "pglite://memory", redisUrl: "memory://", autoMigrate: true });
    const { app, store } = built;
    try {
      const customer = await store.createAccount({ name: "customer", initialCredits: 0 });
      const other = await store.createAccount({ name: "other", initialCredits: 0 });
      const now = new Date().toISOString();
      for (const amount of [0.1, 0.2, 0.3]) await entry(store, customer.id, amount, now);
      await entry(store, other.id, 100, now);
      await entry(store, customer.id, 90, now, { status: "pending" });
      await store.createUser({ email: "ledger@example.com", password: "Ledger123!", name: "ledger", accountId: customer.id, role: "account_admin", status: "active" });
      const login = async (email: string, password: string) => {
        const response = await app.inject({ method: "POST", url: "/auth/login", payload: { email, password } });
        return { cookie: String(response.headers["set-cookie"]) };
      };
      const admin = await login("admin@example.com", "ChangeMe123!");
      const user = await login("ledger@example.com", "Ledger123!");
      const summary = { dailyCredits: 0.6, monthlyCredits: 0.6, lifetimeCredits: 0.6 };
      const first = await app.inject({ url: `/admin/api/billing-ledger?accountId=${customer.id}&limit=1`, headers: admin });
      expect(first.statusCode).toBe(200);
      expect(first.json().items).toHaveLength(1);
      expect(first.json().summary.consumption).toMatchObject(summary);
      const cursor = first.json().pageInfo.nextCursor;
      const next = await app.inject({ url: `/admin/api/billing-ledger?accountId=${customer.id}&limit=1&cursor=${encodeURIComponent(cursor)}`, headers: admin });
      expect(next.json().summary.consumption).toEqual(first.json().summary.consumption);
      const filtered = await app.inject({ url: `/admin/api/billing-ledger?accountId=${customer.id}&entryType=release&status=failed&search=missing`, headers: admin });
      expect(filtered.json()).toMatchObject({ items: [], summary: { consumption: summary } });
      const global = await app.inject({ url: "/admin/api/billing-ledger", headers: admin });
      expect(global.json().summary.consumption).toMatchObject({ dailyCredits: 100.6, monthlyCredits: 100.6, lifetimeCredits: 100.6 });
      const detail = await app.inject({ url: `/admin/api/customers/${customer.id}?ledgerLimit=1`, headers: admin });
      expect(detail.json().ledgerSummary.consumption).toMatchObject(summary);
      // A customer cannot expand the statistics to a different account using a query parameter.
      const console = await app.inject({ url: `/console/api/billing-ledger?accountId=${other.id}&entryType=release&limit=1`, headers: user });
      expect(console.statusCode).toBe(200);
      expect(console.json()).toMatchObject({ items: [], summary: { consumption: summary } });
    } finally { await app.close(); }
  });
});
