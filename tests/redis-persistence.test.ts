import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RedisService } from "../src/redis/redis-service.js";

// Only start our own disposable server; never restart the configured application Redis.
const executable = process.env.TEST_REDIS_SERVER;
const describePersistence = executable ? describe : describe.skip;

describePersistence("Redis AOF ledger persistence", () => {
  it("retains the budget journal, money and unfinished projection through a graceful restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-ledger-aof-"));
    const socket = createServer();
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
    let server: ChildProcess | undefined;
    let redis: RedisService | undefined;
    const connect = () => RedisService.connect({ redisUrl: `redis://127.0.0.1:${port}`, redisKeyPrefix: "aof-test", redisCacheTtlSeconds: 60 });
    try {
      server = await startServer(directory, port);
      redis = await connect();
      const day = new Date().toISOString().slice(0, 10);
      await redis.initializeBillingAccount("account", { balanceNanos: "100000000000", reservedNanos: "0", availableNanos: "100000000000", version: "0" });
      const common = { accountId: "account", appliedAt: new Date().toISOString(), requiredAvailableNanos: "0" };
      await redis.applyBillingOperation({ ...common, ledgerId: "reserve", balanceDeltaNanos: "0", reservedDeltaNanos: "10000000000", availableDeltaNanos: "-10000000000",
        budgetReserve: { tokenId: "token", reservationId: "request", target: 10, dailyLimit: 20, monthlyLimit: 20, day, persistedDailyCredits: 0, persistedMonthlyCredits: 0 } });
      const settlement = { ...common, ledgerId: "capture", balanceDeltaNanos: "-6000000000", reservedDeltaNanos: "-10000000000", availableDeltaNanos: "4000000000",
        budgetSettlement: { tokenId: "token", reservationId: "request", actual: 6, day },
        taskSettlement: { taskId: "task", outcome: "capture" as const, actual: 6 } };
      expect((await redis.applyBillingOperation(settlement)).status).toBe("applied");
      const money = await redis.getBillingAccount("account");
      await redis.close(); redis = undefined;
      await stopServer(server); server = undefined;

      server = await startServer(directory, port);
      redis = await connect();
      expect(await redis.getBillingAccount("account")).toEqual(money);
      expect(await redis.getBudgetReservation("token", "request")).toEqual({ day, amount: 6, status: "settled" });
      expect(await redis.getTaskSettlement("task")).toMatchObject({ ledgerId: "capture", outcome: "capture", actual: 6 });
      expect(await redis.pendingSettlementProjections()).toEqual(["capture"]);
      expect((await redis.applyBillingOperation(settlement)).status).toBe("applied");
      expect(await redis.getBillingAccount("account")).toEqual(money);
      await redis.delete(redis.key("budget", "token", "day", day), redis.key("budget", "token", "month", day.slice(0, 7)));
      await expect(redis.reserveBudget({ tokenId: "token", reservationId: "next", estimatedCredits: 14, dailyLimit: 20, monthlyLimit: 20 })).resolves.toBe("reserved");
      await expect(redis.reserveBudget({ tokenId: "token", reservationId: "excess", estimatedCredits: 1, dailyLimit: 20, monthlyLimit: 20 })).rejects.toMatchObject({ code: "daily_budget_exceeded" });
      await redis.acknowledgeSettlementProjection("capture");
      expect(await redis.pendingSettlementProjections()).toEqual([]);
    } finally {
      await redis?.close();
      if (server) await stopServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);
});

async function startServer(directory: string, port: number): Promise<ChildProcess> {
  const child = spawn(executable!, ["--bind", "127.0.0.1", "--port", String(port), "--dir", directory,
    "--appendonly", "yes", "--appendfsync", "everysec", "--save", "", "--maxmemory-policy", "noeviction"], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Isolated Redis startup timed out")), 5000);
      let output = "";
      const failed = (error: Error) => { clearTimeout(timer); reject(error); };
      child.once("error", failed);
      child.once("exit", () => failed(new Error(`Isolated Redis exited during startup: ${output}`)));
      child.stderr?.on("data", (chunk) => { output += String(chunk); });
      child.stdout?.on("data", (chunk) => {
        output += String(chunk);
        if (output.includes("Ready to accept connections")) { clearTimeout(timer); resolve(); }
      });
    });
    return child;
  } catch (error) {
    await stopServer(child);
    throw error;
  }
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    const [code, signal] = await exited;
    if (code !== 0 || signal) throw new Error(`Isolated Redis did not shut down gracefully (${code}, ${signal})`);
  } finally { clearTimeout(timeout); }
}
