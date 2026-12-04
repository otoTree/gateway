import { randomUUID } from "node:crypto";
import { createClient, type RedisClientType } from "redis";
import type { AppConfig } from "../config/env.js";
import { PublicApiError } from "../domain/errors.js";
import { BUDGET_LEDGER_LUA, RESERVE_BUDGET_LUA, RESIZE_BUDGET_LUA, FINISH_BUDGET_LUA } from "./budget-ledger.js";

const QPS_SCRIPT = `local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],2000) end; return n`;

const RATE_LIMIT_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
if current > tonumber(ARGV[1]) then return 0 end
return 1
`;

const ACQUIRE_CONCURRENCY_SCRIPT = `
local now = tonumber(ARGV[1])
local expires = tonumber(ARGV[2])
local member = ARGV[3]
local tokenLimit = tonumber(ARGV[4])
local accountLimit = tonumber(ARGV[5])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if tokenLimit > 0 and redis.call('ZCARD', KEYS[1]) >= tokenLimit then return 1 end
if accountLimit > 0 and redis.call('ZCARD', KEYS[2]) >= accountLimit then return 2 end
redis.call('ZADD', KEYS[1], expires, member)
redis.call('ZADD', KEYS[2], expires, member)
redis.call('PEXPIRE', KEYS[1], math.max(expires - now, 1000) * 2)
redis.call('PEXPIRE', KEYS[2], math.max(expires - now, 1000) * 2)
return 0
`;

const RELEASE_CONCURRENCY_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
return 1
`;

const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const ACQUIRE_RESOURCE_CONCURRENCY_SCRIPT = `
local now = tonumber(ARGV[1])
local expires = tonumber(ARGV[2])
local member = ARGV[3]
local limit = tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if limit > 0 and redis.call('ZCARD', KEYS[1]) >= limit then return 0 end
redis.call('ZADD', KEYS[1], expires, member)
redis.call('PEXPIRE', KEYS[1], math.max(expires - now, 1000) * 2)
return 1
`;

const INITIALIZE_USAGE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('HSET', KEYS[1], 'requestCount', ARGV[1], 'reservedCredits', ARGV[2], 'capturedCredits', ARGV[3])
  redis.call('EXPIRE', KEYS[1], ARGV[4])
  return 1
end
return 0
`;

const DRAIN_USAGE_SCRIPT = `
local output = {}
local limit = tonumber(ARGV[1])
for i = 1, limit do
  local key = redis.call('SPOP', KEYS[1])
  if not key then break end
  local values = redis.call('HGETALL', key)
  redis.call('DEL', key)
  table.insert(output, cjson.encode({ key = key, values = values }))
end
return output
`;

const INITIALIZE_BILLING_ACCOUNT_SCRIPT = `
if redis.call('HEXISTS', KEYS[1], 'initialized') == 1 then return 0 end
redis.call('HSET', KEYS[1],
  'initialized', '1',
  'balanceNanos', ARGV[1],
  'reservedNanos', ARGV[2],
  'availableNanos', ARGV[3],
  'version', ARGV[4])
return 1
`;

const REPLACE_BILLING_ACCOUNT_SCRIPT = `
redis.call('HSET', KEYS[1],
  'initialized', '1',
  'balanceNanos', ARGV[1],
  'reservedNanos', ARGV[2],
  'availableNanos', ARGV[3],
  'version', ARGV[4])
return 1
`;

const APPLY_BILLING_OPERATION_SCRIPT = BUDGET_LEDGER_LUA + `
local function strip_zeroes(value)
  local stripped = string.gsub(value, '^0+', '')
  if stripped == '' then return '0' end
  return stripped
end

local function is_nonnegative_gte(left, right)
  if string.sub(left, 1, 1) == '-' then return false end
  left = strip_zeroes(left)
  right = strip_zeroes(right)
  if string.len(left) ~= string.len(right) then return string.len(left) > string.len(right) end
  return left >= right
end

-- Validate and calculate every integer change before the first write. Lua errors
-- do not roll back earlier Redis writes, including budget mutations.
local function int64_add(left, right)
  if not string.match(left, '^%-?%d+$') or not string.match(right, '^%-?%d+$') then return nil end
  local left_negative = string.sub(left, 1, 1) == '-'
  local right_negative = string.sub(right, 1, 1) == '-'
  left = strip_zeroes(left_negative and string.sub(left, 2) or left)
  right = strip_zeroes(right_negative and string.sub(right, 2) or right)
  local negative = left_negative
  local result = ''
  if left_negative == right_negative then
    local carry = 0
    local i, j = #left, #right
    while i > 0 or j > 0 or carry > 0 do
      local n = (i > 0 and tonumber(string.sub(left, i, i)) or 0) + (j > 0 and tonumber(string.sub(right, j, j)) or 0) + carry
      result = tostring(n % 10) .. result
      carry = math.floor(n / 10)
      i = i - 1
      j = j - 1
    end
  else
    if not is_nonnegative_gte(left, right) then left, right = right, left; negative = right_negative end
    local borrow = 0
    local i, j = #left, #right
    while i > 0 do
      local n = tonumber(string.sub(left, i, i)) - (j > 0 and tonumber(string.sub(right, j, j)) or 0) - borrow
      borrow = n < 0 and 1 or 0
      if n < 0 then n = n + 10 end
      result = tostring(n) .. result
      i = i - 1
      j = j - 1
    end
  end
  result = strip_zeroes(result)
  local maximum = negative and '9223372036854775808' or '9223372036854775807'
  if not is_nonnegative_gte(maximum, result) then return nil end
  if negative and result ~= '0' then result = '-' .. result end
  return result
end

local function operation_result(status, operation)
  return {
    status,
    redis.call('HGET', operation, 'version') or '',
    redis.call('HGET', operation, 'balanceNanos') or '',
    redis.call('HGET', operation, 'reservedNanos') or '',
    redis.call('HGET', operation, 'availableNanos') or '',
    redis.call('HGET', operation, 'error') or ''
  }
end

local expected_types = {'hash', 'hash', 'set', 'string', 'string', 'string', 'string', 'hash', 'hash', 'set', 'string'}
for i, key in ipairs(KEYS) do
  local kind = redis.call('TYPE', key).ok
  if kind ~= 'none' and kind ~= expected_types[i] then return {'inconsistent', '', '', '', '', 'billing_key_type_invalid'} end
end

if redis.call('EXISTS', KEYS[2]) == 1 then
  local existing_status = redis.call('HGET', KEYS[2], 'status') or 'applied'
  if existing_status == 'applied' then redis.call('SADD', KEYS[3], ARGV[1]) end
  return operation_result(existing_status, KEYS[2])
end
if redis.call('HEXISTS', KEYS[1], 'initialized') == 0 then return { 'uninitialized', '', '', '', '', '' } end

if ARGV[15] ~= '' and redis.call('HEXISTS', KEYS[9], 'ledgerId') == 1 then
  return { 'inconsistent', '', '', '', '', 'task_settlement_conflict' }
end

local next_balance = int64_add(redis.call('HGET', KEYS[1], 'balanceNanos') or '', ARGV[3])
local next_reserved = int64_add(redis.call('HGET', KEYS[1], 'reservedNanos') or '', ARGV[4])
local next_available = int64_add(redis.call('HGET', KEYS[1], 'availableNanos') or '', ARGV[5])
local next_version = int64_add(redis.call('HGET', KEYS[1], 'version') or '', '1')
if not next_balance or not next_reserved or not next_available or not next_version then
  return { 'inconsistent', '', '', '', '', 'billing_integer_out_of_range' }
end

local available = redis.call('HGET', KEYS[1], 'availableNanos') or '0'
local required = ARGV[6]
if required ~= '0' and not is_nonnegative_gte(available, required) then
  redis.call('HSET', KEYS[2], 'status', 'insufficient', 'error', 'insufficient_credits')
  redis.call('EXPIRE', KEYS[2], ARGV[8])
  return operation_result('insufficient', KEYS[2])
end

local reserved_delta = ARGV[4]
if string.sub(reserved_delta, 1, 1) == '-' then
  local current_reserved = redis.call('HGET', KEYS[1], 'reservedNanos') or '0'
  local required_reserved = string.sub(reserved_delta, 2)
  if not is_nonnegative_gte(current_reserved, required_reserved) then
    redis.call('HSET', KEYS[2], 'status', 'inconsistent', 'error', 'reserved_balance_inconsistent')
    redis.call('EXPIRE', KEYS[2], ARGV[8])
    return operation_result('inconsistent', KEYS[2])
  end
end

local budget_state = nil
local budget_record = nil
if ARGV[12] ~= '' then
  local err
  budget_state, err = budget_prepare({KEYS[4], KEYS[5], KEYS[6], KEYS[7], KEYS[8], KEYS[11]}, ARGV[13], ARGV[14], ARGV[18], ARGV[19])
  if err then return { 'uninitialized', '', '', '', '', err } end
  local old = budget_state.record
  if not old and ARGV[12] ~= 'reserve' then return { 'uninitialized', '', '', '', '', 'budget_reservation_missing' } end
  old = old or {day=budget_state.day, amount=0, status='reserved'}
  local target = tonumber(ARGV[9])
  if ARGV[12] == 'settle' and old.status == 'settled' then
    if old.amount ~= target then return { 'inconsistent', '', '', '', '', 'budget_settlement_conflict' } end
    budget_record = old
  else
    if old.status ~= 'reserved' then return { 'inconsistent', '', '', '', '', 'budget_already_settled' } end
    local delta = budget_amount(target - old.amount)
    if (ARGV[12] == 'resize' or ARGV[12] == 'reserve') and delta > 0 then
      local err = ''
      if tonumber(ARGV[10]) > 0 and budget_amount(budget_state.daily + delta) > tonumber(ARGV[10]) then err = 'daily_budget_exceeded' end
      if tonumber(ARGV[11]) > 0 and budget_amount(budget_state.monthly + delta) > tonumber(ARGV[11]) then err = 'monthly_budget_exceeded' end
      if err ~= '' then
        redis.call('HSET', KEYS[2], 'status', 'insufficient', 'error', err)
        redis.call('EXPIRE', KEYS[2], ARGV[8])
        return operation_result('insufficient', KEYS[2])
      end
    end
    budget_state.daily = budget_amount(budget_state.daily + delta)
    budget_state.monthly = budget_amount(budget_state.monthly + delta)
    if budget_state.daily < -0.000000001 or budget_state.monthly < -0.000000001 then return { 'inconsistent', '', '', '', '', 'budget_ledger_inconsistent' } end
    budget_record = {day=budget_state.day, amount=target, status=ARGV[12] == 'settle' and 'settled' or 'reserved'}
  end
end

if budget_state then budget_commit(budget_state, budget_record) end
redis.call('HSET', KEYS[1], 'balanceNanos', next_balance, 'reservedNanos', next_reserved, 'availableNanos', next_available, 'version', next_version)

local version = redis.call('HGET', KEYS[1], 'version')
local balance = redis.call('HGET', KEYS[1], 'balanceNanos')
local reserved = redis.call('HGET', KEYS[1], 'reservedNanos')
local next_available = redis.call('HGET', KEYS[1], 'availableNanos')
redis.call('HSET', KEYS[2],
  'status', 'applied',
  'ledgerId', ARGV[1],
  'accountId', ARGV[2],
  'balanceDeltaNanos', ARGV[3],
  'reservedDeltaNanos', ARGV[4],
  'version', version,
  'balanceNanos', balance,
  'reservedNanos', reserved,
  'availableNanos', next_available,
  'appliedAt', ARGV[7])
redis.call('SADD', KEYS[3], ARGV[1])
if ARGV[15] ~= '' then
  redis.call('HSET', KEYS[9], 'ledgerId', ARGV[1], 'taskId', ARGV[15], 'outcome', ARGV[16], 'actual', ARGV[17], 'appliedAt', ARGV[7])
  redis.call('SADD', KEYS[10], ARGV[1])
end
return { 'applied', version, balance, reserved, next_available, '' }
`;

const DRAIN_BILLING_DIRTY_SCRIPT = `
local output = {}
local limit = tonumber(ARGV[1])
for i = 1, limit do
  local ledger_id = redis.call('SPOP', KEYS[1])
  if not ledger_id then break end
  local values = redis.call('HGETALL', ARGV[2] .. ledger_id)
  if #values > 0 then
    table.insert(output, cjson.encode({ ledgerId = ledger_id, values = values }))
  end
end
return output
`;

const ACQUIRE_BILLING_LEADER_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if not current then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
end
if current == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0
`;

export interface ConcurrencyLease {
  member: string;
  tokenKey: string;
  accountKey: string;
}

export interface ResourceConcurrencyLease {
  member: string;
  key: string;
}

export interface UsageTotals {
  requestCount: number;
  reservedCredits: number;
  capturedCredits: number;
}

export interface UsageDelta extends UsageTotals {
  redisKey: string;
  accountId: string;
  tokenId: string;
  bucketType: "minute" | "day" | "month";
  bucketKey: string;
}

export interface BillingAccountSnapshot {
  balanceNanos: string;
  reservedNanos: string;
  availableNanos: string;
  version: string;
}

export interface BillingOperationInput {
  ledgerId: string;
  accountId: string;
  balanceDeltaNanos: string;
  reservedDeltaNanos: string;
  availableDeltaNanos: string;
  requiredAvailableNanos: string;
  appliedAt: string;
  budgetReserve?: { tokenId: string; reservationId: string; target: number; dailyLimit: number; monthlyLimit: number; day: string; persistedDailyCredits: number; persistedMonthlyCredits: number };
  budgetResize?: { tokenId: string; reservationId: string; target: number; dailyLimit: number; monthlyLimit: number; day: string };
  budgetSettlement?: { tokenId: string; reservationId: string; actual: number; day: string };
  taskSettlement?: { taskId: string; outcome: "capture" | "release"; actual: number };
}

export interface BillingOperationResult extends BillingAccountSnapshot {
  status: "applied" | "insufficient" | "inconsistent" | "uninitialized";
  error: string;
}

export interface BillingDirtyOperation extends BillingAccountSnapshot {
  ledgerId: string;
  accountId: string;
  balanceDeltaNanos: string;
  reservedDeltaNanos: string;
  appliedAt: string;
}

export interface BillingBacklogHealth {
  status: "ok" | "degraded";
  pendingCount: number;
  oldestPendingMs: number;
  checkedAt: string;
  lastError: string;
}

export class RedisService {
  private constructor(
    private readonly client: RedisClientType,
    private readonly cacheClient: RedisClientType,
    private readonly prefix: string,
    readonly cacheTtlSeconds: number
  ) {}

  static async connect(config: Pick<AppConfig, "redisUrl" | "redisKeyPrefix" | "redisCacheTtlSeconds">): Promise<RedisService> {
    const client = createClient({
      url: config.redisUrl,
      disableOfflineQueue: true,
      socket: {
        connectTimeout: 5000,
        reconnectStrategy: (retries) => Math.min(100 + retries * 100, 3000)
      }
    });
    client.on("error", () => undefined);
    let startupTimeout: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        client.connect(),
        new Promise<never>((_resolve, reject) => {
          startupTimeout = setTimeout(() => reject(new Error("Redis startup connection timed out.")), 10_000);
          startupTimeout.unref();
        })
      ]);
    } catch (error) {
      if (client.isOpen) client.destroy();
      throw error;
    } finally {
      if (startupTimeout) clearTimeout(startupTimeout);
    }
    const cacheClient = client.duplicate();
    cacheClient.on("error", () => undefined);
    try {
      await cacheClient.connect();
    } catch (error) {
      if (client.isOpen) client.destroy();
      if (cacheClient.isOpen) cacheClient.destroy();
      throw error;
    }
    const service = new RedisService(client as RedisClientType, cacheClient as RedisClientType, config.redisKeyPrefix, config.redisCacheTtlSeconds);
    await service.ping();
    return service;
  }

  async close(): Promise<void> {
    await Promise.all([
      this.closeClient(this.client),
      this.closeClient(this.cacheClient)
    ]);
  }

  private async closeClient(client: RedisClientType): Promise<void> {
    if (!client.isOpen) return;
    if (client.isReady) await client.quit();
    else client.destroy();
  }

  async ping(): Promise<void> {
    this.assertReady();
    const result = await this.client.ping();
    if (result !== "PONG") throw new Error("Redis ping failed.");
  }

  isReady(): boolean {
    return this.client.isReady;
  }

  key(...segments: Array<string | number>): string {
    return [this.prefix, ...segments.map(String)].join(":");
  }

  async getJson<T>(key: string): Promise<T | null> {
    if (!this.cacheClient.isReady) throw new Error("Redis cache is unavailable.");
    const value = await this.cacheClient.get(key);
    if (!value) return null;
    try {
      return JSON.parse(value) as T;
    } catch {
      await this.cacheClient.del(key);
      return null;
    }
  }

  async setJson(key: string, value: unknown, ttlSeconds = this.cacheTtlSeconds): Promise<void> {
    if (!this.cacheClient.isReady) throw new Error("Redis cache is unavailable.");
    await this.cacheClient.set(key, JSON.stringify(value), { EX: ttlSeconds });
  }

  async delete(...keys: string[]): Promise<void> {
    if (!this.cacheClient.isReady) throw new Error("Redis cache is unavailable.");
    if (keys.length) await this.cacheClient.del(keys);
  }

  async acquireLock(key: string, token: string, ttlMs = 2_000): Promise<boolean> {
    this.assertReady();
    return (await this.client.set(key, token, { NX: true, PX: Math.max(250, ttlMs) })) === "OK";
  }

  async releaseLock(key: string, token: string): Promise<void> {
    this.assertReady();
    await this.client.eval(RELEASE_LOCK_SCRIPT, { keys: [key], arguments: [token] });
  }

  async checkQps(resource: string, limit: number): Promise<void> {
    this.assertReady();
    const key = this.key("qps", resource, Math.floor(Date.now() / 1000));
    const count = Number(await this.client.eval(QPS_SCRIPT, { keys: [key], arguments: [] }));
    if (count > limit) throw new PublicApiError(429, "upstream_qps_exceeded", "Upstream Action QPS quota exceeded.");
  }

  async checkRpm(tokenId: string, rpm: number): Promise<void> {
    this.assertReady();
    const minute = Math.floor(Date.now() / 60_000);
    const result = Number(
      await this.client.eval(RATE_LIMIT_SCRIPT, {
        keys: [this.key("rate", "rpm", tokenId, minute)],
        arguments: [String(rpm), "120"]
      })
    );
    if (result !== 1) throw new PublicApiError(429, "rate_limit_exceeded", "Token minute request limit exceeded.");
  }

  async acquireConcurrency(tokenId: string, accountId: string, tokenLimit: number, accountLimit: number, ttlMs = 15 * 60_000): Promise<ConcurrencyLease> {
    this.assertReady();
    const now = Date.now();
    const member = randomUUID();
    const tokenKey = this.key("rate", "concurrency", "token", tokenId);
    const accountKey = this.key("rate", "concurrency", "account", accountId);
    const result = Number(
      await this.client.eval(ACQUIRE_CONCURRENCY_SCRIPT, {
        keys: [tokenKey, accountKey],
        arguments: [String(now), String(now + ttlMs), member, String(tokenLimit), String(accountLimit)]
      })
    );
    if (result === 1) throw new PublicApiError(429, "concurrency_limit_exceeded", "Token concurrency limit exceeded.");
    if (result === 2) throw new PublicApiError(429, "account_concurrency_limit_exceeded", "Account concurrency limit exceeded.");
    return { member, tokenKey, accountKey };
  }

  async releaseConcurrency(lease: ConcurrencyLease): Promise<void> {
    this.assertReady();
    await this.client.eval(RELEASE_CONCURRENCY_SCRIPT, {
      keys: [lease.tokenKey, lease.accountKey],
      arguments: [lease.member]
    });
  }

  async acquireResourceConcurrency(resourceType: string, resourceId: string, limit: number, ttlMs = 5 * 60_000): Promise<ResourceConcurrencyLease | null> {
    this.assertReady();
    const now = Date.now();
    const member = randomUUID();
    const key = this.key("rate", "concurrency", resourceType, resourceId);
    const acquired = Number(
      await this.client.eval(ACQUIRE_RESOURCE_CONCURRENCY_SCRIPT, {
        keys: [key],
        arguments: [String(now), String(now + ttlMs), member, String(limit)]
      })
    );
    return acquired === 1 ? { member, key } : null;
  }

  async releaseResourceConcurrency(lease: ResourceConcurrencyLease): Promise<void> {
    this.assertReady();
    await this.client.zRem(lease.key, lease.member);
  }

  async shouldTouchToken(tokenId: string, intervalSeconds = 60): Promise<boolean> {
    this.assertReady();
    return (await this.client.set(this.key("touch", "token", tokenId), "1", { EX: intervalSeconds, NX: true })) === "OK";
  }

  private budgetKeys(tokenId: string, reservationId: string, day: string): string[] {
    return [this.key("budget", tokenId, "day", day), this.key("budget", tokenId, "month", day.slice(0, 7)),
      this.key("budget", "reservation", reservationId), this.key("budget", "period", reservationId), this.key("budget", tokenId, "ledger"), this.key("budget", tokenId, "recovery-required")];
  }

  async getBudgetReservation(tokenId: string, reservationId: string): Promise<{ day: string; amount: number; status: "reserved" | "settled" } | null> {
    this.assertReady();
    const encoded = await this.client.hGet(this.key("budget", tokenId, "ledger"), `r:${reservationId}`);
    if (encoded) {
      const record = JSON.parse(encoded);
      record.amount = Number(record.amount);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(record.day) || !Number.isFinite(record.amount) || record.amount < 0 || !["reserved", "settled"].includes(record.status))
        throw new PublicApiError(503, "budget_ledger_inconsistent", "The persistent budget record is invalid.");
      return record;
    }
    const [amount, day] = await Promise.all([this.client.get(this.key("budget", "reservation", reservationId)), this.client.get(this.key("budget", "period", reservationId))]);
    if (amount === null) return null;
    if (!day || !Number.isFinite(Number(amount)) || Number(amount) < 0) throw new PublicApiError(503, "budget_ledger_inconsistent", "The legacy budget record is incomplete.");
    return { day, amount: Number(amount), status: "reserved" };
  }

  async requireBudgetRecovery(tokenId: string, reservationId: string): Promise<void> {
    this.assertReady();
    await this.client.eval(`
      if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 and redis.call('EXISTS', KEYS[2]) == 0 then
        redis.call('SET', KEYS[3], ARGV[2])
      end
      return 1
    `, { keys: [this.key("budget", tokenId, "ledger"), this.key("budget", "reservation", reservationId), this.key("budget", tokenId, "recovery-required")],
      arguments: [`r:${reservationId}`, reservationId] });
  }

  private budgetResult(result: unknown): string {
    const value = String(result);
    if (["reserved", "settled", "budget_needs_initialization"].includes(value)) return value;
    const limited = ["daily_budget_exceeded", "monthly_budget_exceeded"].includes(value);
    throw new PublicApiError(limited ? 402 : 503, value, limited ? "Estimated credits exceed token budget." : "Budget ledger recovery is required.");
  }

  async reserveBudget(input: {
    tokenId: string; reservationId: string; estimatedCredits: number; dailyLimit: number; monthlyLimit: number;
    persistedDailyCredits?: number; persistedMonthlyCredits?: number;
  }): Promise<"reserved" | "needs_initialization"> {
    this.assertReady();
    const record = await this.getBudgetReservation(input.tokenId, input.reservationId);
    const day = record?.day ?? new Date().toISOString().slice(0, 10);
    const result = this.budgetResult(await this.client.eval(RESERVE_BUDGET_LUA, {
      keys: this.budgetKeys(input.tokenId, input.reservationId, day),
      arguments: [input.reservationId, day, String(input.estimatedCredits), String(input.dailyLimit), String(input.monthlyLimit),
        input.persistedDailyCredits === undefined ? "" : String(input.persistedDailyCredits), input.persistedMonthlyCredits === undefined ? "" : String(input.persistedMonthlyCredits)]
    }));
    return result === "budget_needs_initialization" ? "needs_initialization" : "reserved";
  }

  async budgetReservationDay(reservationId: string, tokenId?: string): Promise<string> {
    this.assertReady();
    const record = tokenId ? await this.getBudgetReservation(tokenId, reservationId) : null;
    const day = record?.day ?? await this.client.get(this.key("budget", "period", reservationId));
    if (!day) throw new PublicApiError(503, "budget_reservation_missing", "The original budget period is unavailable.");
    return day;
  }

  async resizeBudgetReservation(input: { tokenId: string; reservationId: string; estimatedCredits: number; dailyLimit: number; monthlyLimit: number }): Promise<void> {
    this.assertReady();
    const day = await this.budgetReservationDay(input.reservationId, input.tokenId);
    this.budgetResult(await this.client.eval(RESIZE_BUDGET_LUA, {
      keys: this.budgetKeys(input.tokenId, input.reservationId, day),
      arguments: [input.reservationId, day, String(input.estimatedCredits), String(input.dailyLimit), String(input.monthlyLimit)]
    }));
  }

  async releaseBudgetReservation(tokenId: string, reservationId: string): Promise<void> {
    await this.settleBudgetReservation(tokenId, reservationId, 0);
  }

  async settleBudgetReservation(tokenId: string, reservationId: string, actualCredits: number): Promise<void> {
    this.assertReady();
    const day = await this.budgetReservationDay(reservationId, tokenId);
    this.budgetResult(await this.client.eval(FINISH_BUDGET_LUA, {
      keys: this.budgetKeys(tokenId, reservationId, day), arguments: [reservationId, day, String(Math.max(actualCredits, 0))]
    }));
  }

  async getUsageTotals(tokenId: string, bucketType: "minute" | "day" | "month", bucketKey: string): Promise<UsageTotals | null> {
    this.assertReady();
    const values = await this.client.hGetAll(this.usageTotalKey(tokenId, bucketType, bucketKey));
    if (Object.keys(values).length === 0) return null;
    return usageTotals(values);
  }

  async initializeUsageTotals(tokenId: string, bucketType: "minute" | "day" | "month", bucketKey: string, totals: UsageTotals): Promise<void> {
    this.assertReady();
    await this.client.eval(INITIALIZE_USAGE_SCRIPT, {
      keys: [this.usageTotalKey(tokenId, bucketType, bucketKey)],
      arguments: [String(totals.requestCount), String(totals.reservedCredits), String(totals.capturedCredits), String(40 * 24 * 60 * 60)]
    });
  }

  async recordUsage(input: Omit<UsageDelta, "redisKey">, eventId?: string): Promise<void> {
    this.assertReady();
    const totalKey = this.usageTotalKey(input.tokenId, input.bucketType, input.bucketKey);
    const deltaKey = this.key("usage", "delta", input.accountId, input.tokenId, input.bucketType, input.bucketKey);
    if (eventId) {
      await this.client.eval(`
        if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
        redis.call('HINCRBY', KEYS[2], 'requestCount', ARGV[1])
        redis.call('HINCRBYFLOAT', KEYS[2], 'reservedCredits', ARGV[2])
        redis.call('HINCRBYFLOAT', KEYS[2], 'capturedCredits', ARGV[3])
        redis.call('EXPIRE', KEYS[2], ARGV[7])
        redis.call('HSET', KEYS[3], 'accountId', ARGV[4], 'tokenId', ARGV[5], 'bucketType', ARGV[6], 'bucketKey', ARGV[8])
        redis.call('HINCRBY', KEYS[3], 'requestCount', ARGV[1])
        redis.call('HINCRBYFLOAT', KEYS[3], 'reservedCredits', ARGV[2])
        redis.call('HINCRBYFLOAT', KEYS[3], 'capturedCredits', ARGV[3])
        redis.call('SADD', KEYS[4], KEYS[3])
        redis.call('SET', KEYS[1], '1')
        return 1
      `, { keys: [this.key("usage", "event", eventId, input.bucketType), totalKey, deltaKey, this.key("usage", "dirty")],
        arguments: [String(input.requestCount), String(input.reservedCredits), String(input.capturedCredits), input.accountId, input.tokenId, input.bucketType, String(40 * 24 * 60 * 60), input.bucketKey] });
      return;
    }
    const multi = this.client.multi();
    multi.hIncrBy(totalKey, "requestCount", input.requestCount);
    multi.hIncrByFloat(totalKey, "reservedCredits", input.reservedCredits);
    multi.hIncrByFloat(totalKey, "capturedCredits", input.capturedCredits);
    multi.expire(totalKey, 40 * 24 * 60 * 60);
    appendUsageDelta(multi, deltaKey, input);
    multi.sAdd(this.key("usage", "dirty"), deltaKey);
    await multi.exec();
  }

  async drainUsageDeltas(limit = 200): Promise<UsageDelta[]> {
    this.assertReady();
    const result = (await this.client.eval(DRAIN_USAGE_SCRIPT, {
      keys: [this.key("usage", "dirty")],
      arguments: [String(limit)]
    })) as string[];
    return result.map((item) => {
      const parsed = JSON.parse(item) as { key: string; values: string[] };
      const values = alternatingRecord(parsed.values);
      return {
        redisKey: parsed.key,
        accountId: values.accountId,
        tokenId: values.tokenId,
        bucketType: values.bucketType as UsageDelta["bucketType"],
        bucketKey: values.bucketKey,
        ...usageTotals(values)
      };
    });
  }

  async requeueUsageDelta(delta: UsageDelta): Promise<void> {
    this.assertReady();
    const multi = this.client.multi();
    appendUsageDelta(multi, delta.redisKey, delta);
    multi.sAdd(this.key("usage", "dirty"), delta.redisKey);
    await multi.exec();
  }

  async initializeBillingAccount(accountId: string, snapshot: BillingAccountSnapshot): Promise<boolean> {
    this.assertReady();
    const result = await this.client.eval(INITIALIZE_BILLING_ACCOUNT_SCRIPT, {
      keys: [this.billingAccountKey(accountId)],
      arguments: [snapshot.balanceNanos, snapshot.reservedNanos, snapshot.availableNanos, snapshot.version]
    });
    return Number(result) === 1;
  }

  async getBillingAccount(accountId: string): Promise<BillingAccountSnapshot | null> {
    this.assertReady();
    const values = await this.client.hGetAll(this.billingAccountKey(accountId));
    if (!values.initialized) return null;
    return {
      balanceNanos: values.balanceNanos ?? "0",
      reservedNanos: values.reservedNanos ?? "0",
      availableNanos: values.availableNanos ?? "0",
      version: values.version ?? "0"
    };
  }

  async replaceBillingAccount(accountId: string, snapshot: BillingAccountSnapshot): Promise<void> {
    this.assertReady();
    await this.client.eval(REPLACE_BILLING_ACCOUNT_SCRIPT, {
      keys: [this.billingAccountKey(accountId)],
      arguments: [snapshot.balanceNanos, snapshot.reservedNanos, snapshot.availableNanos, snapshot.version]
    });
  }

  async applyBillingOperation(input: BillingOperationInput): Promise<BillingOperationResult> {
    this.assertReady();
    const budget = input.budgetReserve ?? input.budgetResize ?? input.budgetSettlement;
    const raw = (await this.client.eval(APPLY_BILLING_OPERATION_SCRIPT, {
      keys: [this.billingAccountKey(input.accountId), this.billingOperationKey(input.ledgerId), this.key("billing", "dirty"),
        ...this.budgetKeys(budget?.tokenId ?? "_unused", budget?.reservationId ?? "_unused", budget?.day ?? "_unused").slice(0, 5),
        this.key("billing", "settlement", input.taskSettlement?.taskId ?? "_unused"), this.key("billing", "projections"), this.key("budget", budget?.tokenId ?? "_unused", "recovery-required")],
      arguments: [input.ledgerId, input.accountId, input.balanceDeltaNanos, input.reservedDeltaNanos, input.availableDeltaNanos,
        input.requiredAvailableNanos, input.appliedAt, String(30 * 24 * 60 * 60),
        input.budgetReserve ? String(input.budgetReserve.target) : input.budgetResize ? String(input.budgetResize.target) : input.budgetSettlement ? String(input.budgetSettlement.actual) : "",
        String(input.budgetReserve?.dailyLimit ?? input.budgetResize?.dailyLimit ?? 0), String(input.budgetReserve?.monthlyLimit ?? input.budgetResize?.monthlyLimit ?? 0),
        input.budgetReserve ? "reserve" : input.budgetResize ? "resize" : input.budgetSettlement ? "settle" : "", budget?.reservationId ?? "", budget?.day ?? "", input.taskSettlement?.taskId ?? "", input.taskSettlement?.outcome ?? "", String(input.taskSettlement?.actual ?? 0), input.budgetReserve ? String(input.budgetReserve.persistedDailyCredits) : "", input.budgetReserve ? String(input.budgetReserve.persistedMonthlyCredits) : ""]
    })) as string[];
    return billingOperationResult(raw);
  }

  async pendingSettlementProjections(limit = 250): Promise<string[]> {
    this.assertReady();
    return this.client.sRandMemberCount(this.key("billing", "projections"), limit);
  }

  async acknowledgeSettlementProjection(ledgerId: string): Promise<void> {
    this.assertReady();
    await this.client.sRem(this.key("billing", "projections"), ledgerId);
  }

  async getTaskSettlement(taskId: string): Promise<{ ledgerId: string; outcome: string; actual: number; appliedAt: string } | null> {
    this.assertReady();
    const receipt = await this.client.hGetAll(this.key("billing", "settlement", taskId));
    return receipt.ledgerId ? { ledgerId: receipt.ledgerId, outcome: receipt.outcome, actual: Number(receipt.actual), appliedAt: receipt.appliedAt } : null;
  }

  async getBillingOperation(ledgerId: string): Promise<BillingDirtyOperation | null> {
    this.assertReady();
    const values = await this.client.hGetAll(this.billingOperationKey(ledgerId));
    if (values.status !== "applied") return null;
    return billingDirtyOperation(ledgerId, values);
  }

  async drainBillingOperations(limit = 1000): Promise<BillingDirtyOperation[]> {
    this.assertReady();
    const raw = (await this.client.eval(DRAIN_BILLING_DIRTY_SCRIPT, {
      keys: [this.key("billing", "dirty")],
      arguments: [String(limit), `${this.key("billing", "operation")}:`]
    })) as string[];
    return raw.map((item) => {
      const parsed = JSON.parse(item) as { ledgerId: string; values: string[] };
      return billingDirtyOperation(parsed.ledgerId, alternatingRecord(parsed.values));
    });
  }

  async requeueBillingOperations(ledgerIds: string[]): Promise<void> {
    this.assertReady();
    if (ledgerIds.length) await this.client.sAdd(this.key("billing", "dirty"), ledgerIds);
  }

  async markBillingOperationsReconciled(ledgerIds: string[]): Promise<void> {
    this.assertReady();
    if (!ledgerIds.length) return;
    const multi = this.client.multi();
    for (const ledgerId of ledgerIds) multi.expire(this.billingOperationKey(ledgerId), 30 * 24 * 60 * 60);
    await multi.exec();
  }

  async billingDirtyCount(): Promise<number> {
    this.assertReady();
    return this.client.sCard(this.key("billing", "dirty"));
  }

  async tryAcquireBillingLeader(owner: string, ttlMs = 1000): Promise<boolean> {
    this.assertReady();
    const result = await this.client.eval(ACQUIRE_BILLING_LEADER_SCRIPT, {
      keys: [this.key("billing", "reconciliation", "leader")],
      arguments: [owner, String(ttlMs)]
    });
    return Number(result) === 1;
  }

  async setBillingBacklogHealth(health: BillingBacklogHealth): Promise<void> {
    this.assertReady();
    await this.client.hSet(this.key("billing", "health"), {
      status: health.status,
      pendingCount: String(health.pendingCount),
      oldestPendingMs: String(health.oldestPendingMs),
      checkedAt: health.checkedAt,
      lastError: health.lastError
    });
  }

  async getBillingBacklogHealth(): Promise<BillingBacklogHealth | null> {
    this.assertReady();
    const values = await this.client.hGetAll(this.key("billing", "health"));
    if (!values.status) return null;
    return {
      status: values.status === "degraded" ? "degraded" : "ok",
      pendingCount: Number(values.pendingCount ?? 0),
      oldestPendingMs: Number(values.oldestPendingMs ?? 0),
      checkedAt: values.checkedAt ?? "",
      lastError: values.lastError ?? ""
    };
  }

  private usageTotalKey(tokenId: string, bucketType: string, bucketKey: string): string {
    return this.key("usage", "total", tokenId, bucketType, bucketKey);
  }

  private billingAccountKey(accountId: string): string {
    return this.key("billing", "account", accountId);
  }

  private billingOperationKey(ledgerId: string): string {
    return this.key("billing", "operation", ledgerId);
  }

  private assertReady(): void {
    if (!this.client.isReady) throw new Error("Redis is unavailable.");
  }
}

type RedisMulti = ReturnType<RedisClientType["multi"]>;

function appendUsageDelta(multi: RedisMulti, key: string, input: Omit<UsageDelta, "redisKey">) {
  multi.hSetNX(key, "accountId", input.accountId);
  multi.hSetNX(key, "tokenId", input.tokenId);
  multi.hSetNX(key, "bucketType", input.bucketType);
  multi.hSetNX(key, "bucketKey", input.bucketKey);
  multi.hIncrBy(key, "requestCount", input.requestCount);
  multi.hIncrByFloat(key, "reservedCredits", input.reservedCredits);
  multi.hIncrByFloat(key, "capturedCredits", input.capturedCredits);
}

function usageTotals(values: Record<string, string>): UsageTotals {
  return {
    requestCount: Number(values.requestCount ?? 0),
    reservedCredits: Number(values.reservedCredits ?? 0),
    capturedCredits: Number(values.capturedCredits ?? 0)
  };
}

function alternatingRecord(values: string[]): Record<string, string> {
  const output: Record<string, string> = {};
  for (let index = 0; index < values.length; index += 2) output[values[index]] = values[index + 1];
  return output;
}

function billingOperationResult(values: string[]): BillingOperationResult {
  return {
    status: (values[0] ?? "uninitialized") as BillingOperationResult["status"],
    version: values[1] ?? "",
    balanceNanos: values[2] ?? "",
    reservedNanos: values[3] ?? "",
    availableNanos: values[4] ?? "",
    error: values[5] ?? ""
  };
}

function billingDirtyOperation(ledgerId: string, values: Record<string, string>): BillingDirtyOperation {
  return {
    ledgerId,
    accountId: values.accountId,
    balanceDeltaNanos: values.balanceDeltaNanos,
    reservedDeltaNanos: values.reservedDeltaNanos,
    balanceNanos: values.balanceNanos,
    reservedNanos: values.reservedNanos,
    availableNanos: values.availableNanos,
    version: values.version,
    appliedAt: values.appliedAt
  };
}
