import { PublicApiError } from "../domain/errors.js";
import type { ApiToken, Capability, CreditAccount, CreditLedgerEntry, GenerationTask, PricingRule } from "../domain/types.js";
import { id, nowIso } from "../lib/ids.js";
import { getPath } from "../lib/json-path.js";
import { addNanos, creditsToNanos, nanosToCredits, normalizeCredits } from "../lib/credits.js";
import type { DatabaseStore } from "../repositories/database-store.js";
import type { BillingOperationResult, RedisService, UsageTotals } from "../redis/redis-service.js";

export class BillingService {
  private billingHealthCache: { ok: boolean; expiresAt: number } | null = null;
  private lastLegacyBudgetRepairAt = 0;

  constructor(
    private readonly store: DatabaseStore,
    private readonly redis: RedisService | null = null,
    private readonly onAsyncError: (error: unknown) => void = () => undefined,
    private readonly engine: "postgres" | "redis" = "postgres"
  ) {}

  async accountBillingContext(accountId: string): Promise<{ billingGroupId: string | null; billingMultiplier: number }> {
    const account = await this.store.getAccount(accountId);
    if (!account?.billingGroupId) return { billingGroupId: null, billingMultiplier: 1 };
    const group = await this.store.getCustomerGroup(account.billingGroupId);
    if (!group) return { billingGroupId: null, billingMultiplier: 1 };
    return { billingGroupId: group.id, billingMultiplier: group.billingMultiplier };
  }

  async findActivePricingRule(model: string, capability: Capability, adapterKey?: string): Promise<PricingRule> {
    const rule = await this.store.findActivePricing(model, capability, adapterKey);
    if (!rule) throw new PublicApiError(402, "pricing_missing", "Requested model does not have an active pricing rule.");
    return rule;
  }

  async estimateCredits(model: string, capability: Capability, settings: Record<string, unknown> = {}): Promise<number> {
    return this.calculateCredits(await this.findActivePricingRule(model, capability), {
      inputTokens: Number(settings.estimatedInputTokens ?? 0),
      outputTokens: Number(settings.estimatedOutputTokens ?? settings.max_tokens ?? 0),
      cachedInputTokens: 0,
      settings
    });
  }

  calculateCredits(
    rule: PricingRule,
    input: {
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      settings?: Record<string, unknown>;
    }
  ): number {
    validatePricingRule(rule);
    // Text pricing is exclusively token based. Provider-specific request
    // fields must never become implicit pricing dimensions for text models.
    if (rule.pricingMode === "token") {
      const inputTokens = nonNegativeNumber(input.inputTokens ?? 0, "$.usage.input_tokens");
      const cachedInputTokens = nonNegativeNumber(input.cachedInputTokens ?? 0, "$.usage.cached_input_tokens");
      const outputTokens = nonNegativeNumber(input.outputTokens ?? 0, "$.usage.output_tokens");
      const uncachedInput = Math.max(inputTokens - cachedInputTokens, 0);
      const cachedInput = Math.min(cachedInputTokens, inputTokens);
      const output = outputTokens;
      const credits =
        (uncachedInput / 1_000_000) * rule.inputCreditsPerMillionTokens +
        (cachedInput / 1_000_000) * rule.cachedInputCreditsPerMillionTokens +
        (output / 1_000_000) * rule.outputCreditsPerMillionTokens;
      return checkedCredits(Math.max(credits, rule.minimumCredits));
    }
    const settings = input.settings ?? {};
    let units = 1;
    if (rule.billingUnit === "second" || rule.billingUnit === "minute") {
      const durationValue = settings.durationSec ?? settings.duration_seconds ?? settings.duration;
      const duration = durationValue == null ? 1 : positiveNumber(durationValue, "$.duration");
      units = rule.billingUnit === "second" ? duration : Math.max(duration / 60, 1);
    } else if (rule.billingUnit === "image") {
      units = settings.n == null ? 1 : positiveInteger(settings.n, "$.n");
    }
    const multiplier = Object.entries(rule.settingMultipliers).reduce((current, [key, value]) => {
      const settingValue = key.startsWith("$.") ? getPath(settings, key) : settings[key];
      if (typeof value === "number") {
        if (!Number.isFinite(value) || value < 0) {
          throw new PublicApiError(503, "pricing_configuration_invalid", "The active pricing rule contains an invalid parameter multiplier.");
        }
        return settingValue == null ? current : current * value;
      }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return current * resolveSettingMultiplier(key, value as Record<string, unknown>, settingValue);
      }
      if (value != null) {
        throw new PublicApiError(503, "pricing_configuration_invalid", "The active pricing rule contains an invalid parameter multiplier.");
      }
      return current;
    }, 1);
    return checkedCredits(Math.max(rule.baseCredits + rule.unitCredits * units * multiplier, 0));
  }

  calculateCreditsWithMultiplier(
    rule: PricingRule,
    input: {
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      settings?: Record<string, unknown>;
    },
    billingMultiplier: number
  ): number {
    if (!Number.isFinite(billingMultiplier) || billingMultiplier <= 0) {
      throw new PublicApiError(503, "pricing_configuration_invalid", "The account billing multiplier is invalid.");
    }
    return normalizeCredits(checkedCredits(this.calculateCredits(rule, input) * billingMultiplier));
  }

  async calculateAccountCredits(
    accountId: string,
    rule: PricingRule,
    input: {
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      settings?: Record<string, unknown>;
    }
  ): Promise<number> {
    return this.calculateCreditsWithMultiplier(rule, input, (await this.accountBillingContext(accountId)).billingMultiplier);
  }

  async checkTokenBudget(token: ApiToken, estimatedCredits: number, reservationId: string) {
    if (token.budget.perRequestCredits && estimatedCredits > token.budget.perRequestCredits) {
      throw new PublicApiError(402, "per_request_budget_exceeded", "Estimated credits exceed token per-request budget.");
    }
    if (!token.budget.dailyCredits && !token.budget.monthlyCredits) return;
    if (this.redis && this.engine === "redis") {
      const day = new Date().toISOString().slice(0, 10);
      const month = day.slice(0, 7);
      try {
        const result = await this.redis.reserveBudget({
          tokenId: token.id,
          reservationId,
          estimatedCredits: normalizeCredits(estimatedCredits),
          dailyLimit: token.budget.dailyCredits ?? 0,
          monthlyLimit: token.budget.monthlyCredits ?? 0
        });
        if (result === "reserved") return;
        const [persistedDay, persistedMonth] = await Promise.all([
          this.store.getUsageBucket(token.id, "day", day),
          this.store.getUsageBucket(token.id, "month", month)
        ]);
        await this.redis.reserveBudget({
          tokenId: token.id,
          reservationId,
          estimatedCredits: normalizeCredits(estimatedCredits),
          dailyLimit: token.budget.dailyCredits ?? 0,
          monthlyLimit: token.budget.monthlyCredits ?? 0,
          persistedDailyCredits: persistedDay?.reservedCredits ?? 0,
          persistedMonthlyCredits: persistedMonth?.reservedCredits ?? 0
        });
        return;
      } catch (error) {
        if (error instanceof PublicApiError) throw error;
        throw new PublicApiError(503, "coordination_unavailable", "Budget coordination service is unavailable.");
      }
    }
    await this.store.reserveTokenBudget(token, reservationId, estimatedCredits);
  }

  async reserveGeneration(token: ApiToken, estimatedCredits: number, requestId: string): Promise<void> {
    if (this.engine !== "redis") {
      await this.checkTokenBudget(token, estimatedCredits, requestId);
      try { await this.reserve(token.accountId, estimatedCredits, `reserve:${requestId}`, { apiTokenId: token.id, apiRequestId: requestId }); }
      catch (error) { await this.releaseTokenBudgetReservation(token.id, requestId); throw error; }
      return;
    }
    if (token.budget.perRequestCredits && estimatedCredits > token.budget.perRequestCredits) throw new PublicApiError(402, "per_request_budget_exceeded", "Estimated credits exceed token per-request budget.");
    const day = new Date().toISOString().slice(0, 10);
    let budgetReserve;
    if (token.budget.dailyCredits || token.budget.monthlyCredits) {
      const [daily, monthly] = await Promise.all([this.store.getUsageBucket(token.id, "day", day), this.store.getUsageBucket(token.id, "month", day.slice(0, 7))]);
      budgetReserve = { tokenId: token.id, reservationId: requestId, target: normalizeCredits(estimatedCredits),
        dailyLimit: token.budget.dailyCredits ?? 0, monthlyLimit: token.budget.monthlyCredits ?? 0, day,
        persistedDailyCredits: daily?.reservedCredits ?? 0, persistedMonthlyCredits: monthly?.reservedCredits ?? 0 };
    }
    await this.reserve(token.accountId, estimatedCredits, `reserve:${requestId}`, { apiTokenId: token.id, apiRequestId: requestId, ...(budgetReserve ? { budgetReserve } : {}) });
  }

  /** Materials have their own durable billing subject, never a synthetic generation task. */
  async reserveAssetOperation(subject: AssetBillingSubject, token: ApiToken | null): Promise<void> {
    if (token && token.accountId !== subject.accountId) throw new PublicApiError(403, "billing_subject_denied", "Billing identity mismatch.");
    const day = new Date().toISOString().slice(0, 10);
    if (token?.budget.perRequestCredits && subject.estimatedCredits > token.budget.perRequestCredits) throw new PublicApiError(402, "per_request_budget_exceeded", "Operation exceeds the token budget.");
    if (token && this.engine === "postgres") await this.checkTokenBudget(token, subject.estimatedCredits, subject.id);
    let budgetReserve;
    if (token && this.engine === "redis" && (token.budget.dailyCredits || token.budget.monthlyCredits)) {
      const [daily, monthly] = await Promise.all([this.store.getUsageBucket(token.id, "day", day), this.store.getUsageBucket(token.id, "month", day.slice(0, 7))]);
      budgetReserve = { tokenId: token.id, reservationId: subject.id, target: subject.estimatedCredits, dailyLimit: token.budget.dailyCredits ?? 0, monthlyLimit: token.budget.monthlyCredits ?? 0, day, persistedDailyCredits: daily?.reservedCredits ?? 0, persistedMonthlyCredits: monthly?.reservedCredits ?? 0 };
    }
    try { await this.reserve(subject.accountId, subject.estimatedCredits, `reserve-asset:${subject.id}`, { assetOperationId: subject.id, apiTokenId: subject.apiTokenId, ...(budgetReserve ? { budgetReserve } : {}) }); }
    catch (error) { if (token && this.engine === "postgres") await this.releaseTokenBudgetReservation(token.id, subject.id); throw error; }
  }

  async settleAssetOperation(subject: AssetBillingSubject, success: boolean): Promise<{ actual: number; ledgerId: string | null; outcome: string }> {
    const decision = await this.store.createPortraitIfAbsent(`asset-settlement:${subject.id}`, subject.accountId, "billing_settlement", { outcome: success ? "capture" : "release", actual: success ? subject.estimatedCredits : 0 });
    const actual = Number(decision.data.actual); const outcome = String(decision.data.outcome);
    if (subject.estimatedCredits === 0) {
      if (subject.apiTokenId) { await this.settleTokenBudgetReservation(subject.apiTokenId, subject.id, 0); await this.recordUsage(subject.accountId, subject.apiTokenId, 0, 0, 1, `asset-terminal:${subject.id}`); }
      return { actual, ledgerId: null, outcome };
    }
    const operation: BillingOperation = { idempotencyKey: `settle-asset:${subject.id}`, transactionId: subject.id, accountId: subject.accountId, taskId: null, apiTokenId: subject.apiTokenId, apiRequestId: null,
      entryType: outcome === "capture" ? "capture" : "release", amountCredits: outcome === "capture" ? actual : subject.estimatedCredits, balanceDeltaCredits: -actual, reservedDeltaCredits: -subject.estimatedCredits, availabilityCheck: "none", reason: `asset operation ${outcome}`,
      metadata: { assetOperationId: subject.id, ...(this.engine === "redis" ? { budgetSettlement: await this.budgetSettlement({ id: subject.id, apiTokenId: subject.apiTokenId, apiRequestId: null }, actual) } : {}) } };
    let ledger: CreditLedgerEntry;
    if (this.engine === "redis") ledger = (await this.applyRedisOperation(operation)).ledger;
    else ledger = await this.store.transaction(async tx => { const result = await this.applyPostgresOperation(tx, operation); if (subject.apiTokenId) await tx.finishTokenBudget(subject.apiTokenId, subject.id, actual); return result; });
    if (subject.apiTokenId) await this.recordUsage(subject.accountId, subject.apiTokenId, actual, actual, 1, `asset-terminal:${subject.id}`);
    return { actual, ledgerId: ledger.id, outcome };
  }

  async extendTaskReservation(task: GenerationTask, token: ApiToken, targetCredits: number, routeKey: string): Promise<number> {
    if (this.engine === "postgres") {
      const total = await this.store.transaction(async (tx) => {
        const currentTask = await tx.lockTask(task.id);
        if (!currentTask || currentTask.billingStatus !== "reserved") throw new PublicApiError(409, "task_already_settled", "This task cannot change its reservation.");
        const target = normalizeCredits(Math.max(currentTask.estimatedCredits, targetCredits));
        const delta = normalizeCredits(target - currentTask.estimatedCredits);
        if (!delta) return currentTask.estimatedCredits;
        if (token.budget.perRequestCredits && target > token.budget.perRequestCredits) throw new PublicApiError(402, "per_request_budget_exceeded", "The backup route exceeds the token per-request budget.");
        if (currentTask.apiRequestId && (token.budget.dailyCredits || token.budget.monthlyCredits)) await tx.reserveTokenBudget(token, currentTask.apiRequestId, target);
        await this.applyPostgresOperation(tx, { idempotencyKey: `route-reserve:${task.apiRequestId ?? task.id}:${routeKey}`, transactionId: task.apiRequestId ?? task.id,
          accountId: task.accountId, taskId: task.id, apiTokenId: token.id, apiRequestId: task.apiRequestId,
          entryType: "reserve", amountCredits: delta, balanceDeltaCredits: 0, reservedDeltaCredits: delta,
          availabilityCheck: "prepaid", reason: "route reserve", metadata: { taskId: task.id, routeKey } });
        await tx.updateTask(task.id, { estimatedCredits: target });
        return target;
      });
      await this.store.refreshTaskCache(task.id);
      return total;
    }
    const current = normalizeCredits(task.estimatedCredits);
    const target = normalizeCredits(Math.max(current, targetCredits));
    const delta = normalizeCredits(target - current);
    if (delta <= 0) return current;
    if (token.budget.perRequestCredits && target > token.budget.perRequestCredits) {
      throw new PublicApiError(402, "per_request_budget_exceeded", "The backup route exceeds the token per-request budget.");
    }
    const topupKey = `route-reserve:${task.apiRequestId ?? task.id}:${routeKey}`;
    const budgetResize = task.apiRequestId && (token.budget.dailyCredits || token.budget.monthlyCredits) ? {
      tokenId: token.id, reservationId: task.apiRequestId, target,
      dailyLimit: token.budget.dailyCredits ?? 0, monthlyLimit: token.budget.monthlyCredits ?? 0,
      day: await this.redis!.budgetReservationDay(task.apiRequestId, token.id)
    } : undefined;
    try {
      await this.reserve(task.accountId, delta, topupKey, { taskId: task.id, apiTokenId: token.id, apiRequestId: task.apiRequestId, routeKey, targetEstimate: target, ...(budgetResize ? { budgetResize } : {}) });
    } catch (error) {
      if (error instanceof PublicApiError && error.statusCode === 503) {
        task.stage = "submission_unknown"; task.errorCode = "billing_adjustment_pending";
        await this.store.updateTask(task.id, { stage: "submission_unknown", errorCode: "billing_adjustment_pending", errorMessage: "Reservation adjustment is being reconciled. No further submission was made." });
      }
      throw error;
    }
    await this.store.updateTask(task.id, { estimatedCredits: target });
    return target;
  }

  private async budgetSettlement(task: Pick<GenerationTask, "apiTokenId" | "apiRequestId" | "id">, actual: number) {
    if (!task.apiTokenId) return undefined;
    const reservationId = task.apiRequestId ?? task.id;
    const record = await this.redis!.getBudgetReservation(task.apiTokenId, reservationId);
    if (!record) {
      const token = await this.store.getApiToken(task.apiTokenId);
      if (token?.budget.dailyCredits || token?.budget.monthlyCredits) {
        await this.redis!.requireBudgetRecovery(task.apiTokenId, reservationId);
        throw new PublicApiError(503, "budget_reservation_missing", "The persistent budget reservation must be recovered before settlement.");
      }
      return undefined;
    }
    return { tokenId: task.apiTokenId, reservationId, actual, day: record.day };
  }

  private async finishLegacyTaskBudget(task: GenerationTask, actual: number): Promise<void> {
    const budget = await this.budgetSettlement(task, actual);
    if (budget) await this.redis!.settleBudgetReservation(budget.tokenId, budget.reservationId, actual);
    await this.recordTaskUsage(task, actual);
  }

  private async finishRedisBudget(tokenId: string, reservationId: string, actual: number): Promise<void> {
    const task = await this.store.taskForBudgetReservation(tokenId, reservationId);
    // Task money and budget are settled together by capture/release. Older,
    // already-settled tasks may still need their standalone budget step repaired.
    if (task && (task.billingStatus === "reserved" || task.billingStatus === "none")) return;
    if (task) actual = task.billingStatus === "captured" ? task.capturedCredits : 0;
    const record = await this.redis!.getBudgetReservation(tokenId, reservationId);
    if (!record) {
      const token = await this.store.getApiToken(tokenId);
      if (token?.budget.dailyCredits || token?.budget.monthlyCredits) {
        await this.redis!.requireBudgetRecovery(tokenId, reservationId);
        throw new PublicApiError(503, "budget_reservation_missing", "Budget ledger recovery is required.");
      }
      return;
    }
    await this.redis!.settleBudgetReservation(tokenId, reservationId, actual);
  }

  async releaseTokenBudgetReservation(tokenId: string, reservationId: string): Promise<void> {
    if (!this.redis || this.engine === "postgres") { await this.store.finishTokenBudget(tokenId, reservationId, 0); return; }
    try {
      await this.finishRedisBudget(tokenId, reservationId, 0);
    } catch (error) {
      this.onAsyncError(error);
      throw error;
    }
  }

  async settleTokenBudgetReservation(tokenId: string, reservationId: string, actualCredits: number): Promise<void> {
    if (!this.redis || this.engine === "postgres") { await this.store.finishTokenBudget(tokenId, reservationId, normalizeCredits(actualCredits)); return; }
    try {
      await this.finishRedisBudget(tokenId, reservationId, normalizeCredits(actualCredits));
    } catch (error) {
      this.onAsyncError(error);
      throw error;
    }
  }

  async reserve(accountId: string, amount: number, idempotencyKey: string, metadata: Record<string, unknown> = {}) {
    if (amount <= 0 && !metadata.budgetReserve) return;
    const normalized = normalizeCredits(amount);
    const transactionId = transactionIdFrom(metadata, idempotencyKey);
    const operation: BillingOperation = {
      idempotencyKey,
      transactionId,
      accountId,
      taskId: stringMetadata(metadata, "taskId"),
      apiTokenId: stringMetadata(metadata, "apiTokenId"),
      apiRequestId: stringMetadata(metadata, "apiRequestId"),
      entryType: "reserve",
      amountCredits: normalized,
      balanceDeltaCredits: 0,
      reservedDeltaCredits: normalized,
      availabilityCheck: "prepaid",
      reason: "request reserve",
      metadata
    };
    if (this.engine === "redis") await this.applyRedisOperation(operation);
    else await this.store.transaction((tx) => this.applyPostgresOperation(tx, operation));
  }

  async capture(task: GenerationTask, amountCredits = task.estimatedCredits, idempotencyKey = `capture:${task.id}`) {
    if (task.billingStatus === "captured" || amountCredits < 0) return;
    const currentTask = (await this.store.getTask(task.id)) ?? task;
    if (currentTask.billingStatus === "captured" || currentTask.billingStatus === "released") return;
    let actual = normalizeCredits(amountCredits);
    if (this.engine === "redis") {
      // A durable decision survives a crash between Redis applying the ledger and the task update.
      // Opposing query/notification/admin outcomes must never both change the balance.
      const decision = await this.store.createPortraitIfAbsent(`settlement:${task.id}`, task.accountId, "billing_settlement", { outcome: "capture", actual, idempotencyKey });
      if (decision.data.outcome !== "capture") return;
      actual = Number(decision.data.actual);
      idempotencyKey = String(decision.data.idempotencyKey ?? idempotencyKey);
    }
    const reservedCapture = normalizeCredits(Math.min(actual, currentTask.estimatedCredits));
    const releaseDifference = normalizeCredits(Math.max(currentTask.estimatedCredits - actual, 0));
    const captureOperation: BillingOperation = {
      idempotencyKey,
      transactionId: currentTask.apiRequestId ?? currentTask.id,
      accountId: currentTask.accountId,
      taskId: currentTask.id,
      apiTokenId: currentTask.apiTokenId,
      apiRequestId: currentTask.apiRequestId,
      entryType: "capture",
      amountCredits: actual,
      balanceDeltaCredits: -actual,
      reservedDeltaCredits: this.engine === "redis" ? -currentTask.estimatedCredits : -reservedCapture,
      availabilityCheck: "none",
      reason: "task completed",
      metadata: { taskId: currentTask.id, ...(this.engine === "redis" ? { atomicSettlement: true, budgetSettlement: await this.budgetSettlement(currentTask, actual), taskSettlement: { taskId: currentTask.id, outcome: "capture", actual } } : {}) }
    };
    let ledger: CreditLedgerEntry;
    if (this.engine === "redis") {
      ledger = (await this.applyRedisOperation(captureOperation)).ledger;
      // Resume the old two-operation format when upgrading an interrupted capture.
      if (!ledger.metadata.atomicSettlement && releaseDifference > 0) await this.applyRedisOperation(reservationDifferenceOperation(currentTask, actual, releaseDifference));
      if (ledger.metadata.atomicSettlement) await this.projectSettlement(ledger.id);
      else {
        await this.finishLegacyTaskBudget(currentTask, actual);
        await this.store.updateTask(currentTask.id, { billingStatus: "captured", capturedCredits: actual, billingLedgerId: ledger.id });
      }
    } else {
      await this.store.transaction(async (tx) => {
        const lockedTask = (await tx.lockTask(currentTask.id)) ?? currentTask;
        if (lockedTask.billingStatus === "captured" || lockedTask.billingStatus === "released") return;
        if (lockedTask.apiTokenId) await tx.finishTokenBudget(lockedTask.apiTokenId, lockedTask.apiRequestId ?? lockedTask.id, actual);
        captureOperation.reservedDeltaCredits = -normalizeCredits(Math.min(actual, lockedTask.estimatedCredits));
        ledger = await this.applyPostgresOperation(tx, captureOperation);
        const remaining = normalizeCredits(Math.max(lockedTask.estimatedCredits - actual, 0));
        if (remaining > 0) await this.applyPostgresOperation(tx, reservationDifferenceOperation(lockedTask, actual, remaining));
        await tx.updateTask(currentTask.id, {
          billingStatus: "captured",
          capturedCredits: actual,
          billingLedgerId: ledger.id
        });
      });
    }
    await this.store.refreshTaskCache(task.id);
  }

  async release(task: GenerationTask, idempotencyKey = `release:${task.id}`) {
    if (task.billingStatus === "released" || task.billingStatus === "captured") return;
    const currentTask = (await this.store.getTask(task.id)) ?? task;
    if (currentTask.billingStatus === "released" || currentTask.billingStatus === "captured") return;
    if (this.engine === "redis") {
      const decision = await this.store.createPortraitIfAbsent(`settlement:${task.id}`, task.accountId, "billing_settlement", { outcome: "release", idempotencyKey });
      if (decision.data.outcome !== "release") return;
      idempotencyKey = String(decision.data.idempotencyKey ?? idempotencyKey);
    }
    const operation = releaseOperation({
      accountId: currentTask.accountId,
      taskId: currentTask.id,
      apiTokenId: currentTask.apiTokenId,
      apiRequestId: currentTask.apiRequestId,
      amountCredits: currentTask.estimatedCredits,
      idempotencyKey,
      transactionId: currentTask.apiRequestId ?? currentTask.id,
      reason: "task failed",
      metadata: { taskId: currentTask.id, ...(this.engine === "redis" ? { atomicSettlement: true, budgetSettlement: await this.budgetSettlement(currentTask, 0), taskSettlement: { taskId: currentTask.id, outcome: "release", actual: 0 } } : {}) }
    });
    let ledger: CreditLedgerEntry;
    if (this.engine === "redis") {
      ledger = (await this.applyRedisOperation(operation)).ledger;
      if (ledger.metadata.atomicSettlement) await this.projectSettlement(ledger.id);
      else {
        await this.finishLegacyTaskBudget(currentTask, 0);
        await this.store.updateTask(currentTask.id, { billingStatus: "released", billingLedgerId: ledger.id });
      }
    } else {
      await this.store.transaction(async (tx) => {
        const lockedTask = (await tx.lockTask(currentTask.id)) ?? currentTask;
        if (lockedTask.billingStatus === "released" || lockedTask.billingStatus === "captured") return;
        if (lockedTask.apiTokenId) await tx.finishTokenBudget(lockedTask.apiTokenId, lockedTask.apiRequestId ?? lockedTask.id, 0);
        operation.amountCredits = lockedTask.estimatedCredits;
        operation.reservedDeltaCredits = -lockedTask.estimatedCredits;
        ledger = await this.applyPostgresOperation(tx, operation);
        await tx.updateTask(currentTask.id, { billingStatus: "released", billingLedgerId: ledger.id });
      });
    }
    await this.store.refreshTaskCache(task.id);
  }

  async releaseRequestReservation(
    accountId: string,
    amountCredits: number,
    requestLogId: string,
    apiTokenId: string | null
  ): Promise<boolean> {
    // A failed acknowledgement can hide a committed task from the caller. Its
    // worker owns settlement, even when request_logs.generation_task_id is null.
    if (apiTokenId && await this.store.taskForBudgetReservation(apiTokenId, requestLogId)) return false;
    if (amountCredits <= 0) return true;
    const reserveKey = `reserve:${requestLogId}`;
    const releaseKey = `release-request:${requestLogId}`;
    if (!(await this.store.getLedgerByIdempotencyKey(reserveKey))) return true;
    const operation = releaseOperation({
      accountId,
      taskId: null,
      apiTokenId,
      apiRequestId: requestLogId,
      amountCredits,
      idempotencyKey: releaseKey,
      transactionId: requestLogId,
      reason: "request initialization failed",
      metadata: { apiRequestId: requestLogId, ...(this.engine === "redis" ? { budgetSettlement: await this.budgetSettlement({ apiTokenId, apiRequestId: requestLogId, id: requestLogId }, 0) } : {}) }
    });
    if (this.engine === "redis") await this.applyRedisOperation(operation);
    else await this.store.transaction((tx) => this.applyPostgresOperation(tx, operation));
    return true;
  }

  async adjustCredits(
    accountId: string,
    amountCredits: number,
    reason = "admin adjustment",
    metadata: Record<string, unknown> = {}
  ): Promise<CreditAccount | null> {
    const normalized = normalizeCredits(amountCredits);
    const idempotencyKey = String(metadata.idempotencyKey ?? `adjust:${id("adj")}`);
    const operation: BillingOperation = {
      idempotencyKey,
      transactionId: String(metadata.transactionId ?? idempotencyKey),
      accountId,
      taskId: null,
      apiTokenId: null,
      apiRequestId: null,
      entryType: "adjustment",
      amountCredits: normalized,
      balanceDeltaCredits: normalized,
      reservedDeltaCredits: 0,
      availabilityCheck: normalized < 0 ? "always" : "none",
      reason,
      metadata
    };
    if (this.engine === "postgres") {
      return this.store.transaction(async (tx) => {
        await this.applyPostgresOperation(tx, operation);
        return tx.getCreditAccount(accountId);
      });
    }
    const applied = await this.applyRedisOperation(operation);
    const persisted = await this.store.getCreditAccount(accountId);
    if (!persisted) return null;
    return {
      ...persisted,
      balanceCredits: nanosToCredits(applied.result.balanceNanos),
      reservedCredits: nanosToCredits(applied.result.reservedNanos),
      billingVersion: Number(applied.result.version),
      billingSyncedAt: applied.result.status === "applied" ? nowIso() : persisted.billingSyncedAt,
      updatedAt: nowIso()
    };
  }

  async releaseOrphanReserve(entry: CreditLedgerEntry): Promise<void> {
    if (entry.entryType !== "reserve" || entry.amountCredits <= 0) return;
    const operation = releaseOperation({
      accountId: entry.accountId,
      taskId: null,
      apiTokenId: entry.apiTokenId,
      apiRequestId: entry.apiRequestId,
      amountCredits: entry.amountCredits,
      idempotencyKey: `orphan-release:${entry.id}`,
      transactionId: entry.transactionId,
      reason: "orphan reservation timeout",
      metadata: { reserveLedgerId: entry.id, ...(this.engine === "redis" ? { budgetSettlement: await this.budgetSettlement({ apiTokenId: entry.apiTokenId, apiRequestId: entry.apiRequestId, id: entry.transactionId }, 0) } : {}) }
    });
    if (this.engine === "redis") await this.applyRedisOperation(operation);
    else await this.store.transaction((tx) => this.applyPostgresOperation(tx, operation));
  }

  async recoverStaleTextTask(task: GenerationTask): Promise<void> {
    if (task.taskType !== "text" || task.billingStatus !== "reserved" || task.stage === "submission_unknown") return;
    await this.release(task, `stale-text-release:${task.id}`);
    if (task.apiTokenId && task.apiRequestId) {
      await this.releaseTokenBudgetReservation(task.apiTokenId, task.apiRequestId);
      await this.recordTaskUsage(task, 0);
    }
    if (task.apiRequestId) {
      await this.store.updateRequestLog(task.apiRequestId, {
        status: "failed",
        statusCode: 499,
        durationMs: task.startedAt ? Math.max(Date.parse(task.finishedAt ?? nowIso()) - Date.parse(task.startedAt), 0) : 0,
        errorCode: "text_request_abandoned",
        errorMessage: "Text stream ended without a terminal response; its reservation was released."
      });
    }
  }

  async recordTaskUsage(task: GenerationTask, actual: number): Promise<void> {
    if (!task.apiTokenId) return;
    if (task.taskType === "text") {
      await this.recordUsage(task.accountId, task.apiTokenId, task.estimatedCredits, actual, 1, `text-terminal:${task.id}`);
    } else {
      await this.recordUsage(task.accountId, task.apiTokenId, task.estimatedCredits, 0, 1, `media-initial:${task.id}`);
      const event = task.taskType === "image" && actual > 0 ? "image-terminal" : "media-terminal";
      await this.recordUsage(task.accountId, task.apiTokenId, actual - task.estimatedCredits, actual, 0, `${event}:${task.id}`);
    }
  }

  private async projectSettlement(ledgerId: string): Promise<void> {
    const ledger = await this.store.getLedger(ledgerId);
    if (!ledger?.taskId || !ledger.metadata.atomicSettlement) return;
    const receipt = await this.redis!.getTaskSettlement(ledger.taskId);
    if (!receipt || receipt.ledgerId !== ledger.id) throw new PublicApiError(503, "settlement_receipt_missing", "The authoritative Redis settlement must be recovered.");
    const task = await this.store.getTask(ledger.taskId);
    if (!task) throw new PublicApiError(503, "settlement_task_missing", "The settled task is unavailable.");
    await this.store.updateTask(task.id, { billingStatus: receipt.outcome === "capture" ? "captured" : "released",
      capturedCredits: receipt.actual, billingLedgerId: ledger.id });
    await this.recordTaskUsage(task, receipt.actual);
    if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { capturedCredits: receipt.actual });
    await this.redis!.acknowledgeSettlementProjection(ledgerId);
  }

  async repairAppliedTaskBilling(limit = 250): Promise<number> {
    let repaired = 0;
    for (const { task, ledger } of await this.store.listAppliedTaskBillingMismatches(limit)) {
      if (this.engine === "redis") {
        // A capture can have applied before the surplus-reservation release was even
        // journaled. Resume the whole idempotent operation before marking it settled.
        if (ledger.entryType === "capture") await this.capture(task, ledger.amountCredits, ledger.idempotencyKey);
        else await this.release(task, ledger.idempotencyKey);
        repaired += 1;
        continue;
      }
      const patch = ledger.entryType === "capture"
        ? { billingStatus: "captured" as const, capturedCredits: ledger.amountCredits, billingLedgerId: ledger.id }
        : { billingStatus: "released" as const, capturedCredits: 0, billingLedgerId: ledger.id };
      const updated = await this.store.updateTask(task.id, patch);
      if (updated) repaired += 1;
    }
    if (this.engine === "redis") {
      for (const ledgerId of await this.redis!.pendingSettlementProjections(limit)) {
        await this.projectSettlement(ledgerId);
        repaired += 1;
      }
      if (Date.now() - this.lastLegacyBudgetRepairAt >= 30_000) {
        this.lastLegacyBudgetRepairAt = Date.now();
        for (const task of await this.store.listLegacyTerminalBudgetTasks(limit)) {
          const reservationId = task.apiRequestId ?? task.id;
          const record = await this.redis!.getBudgetReservation(task.apiTokenId!, reservationId);
          if (record?.status === "reserved") {
            await this.redis!.settleBudgetReservation(task.apiTokenId!, reservationId, task.billingStatus === "captured" ? task.capturedCredits : 0);
            repaired += 1;
          }
          // Older completed tasks normally have no reservation. Do not rebuild it
          // or replay their unkeyed usage events, which could count them twice.
          await this.store.createPortraitIfAbsent(`budget-repaired:${task.id}`, task.accountId, "billing_budget_recovery", { reservationId });
        }
      }
    }
    return repaired;
  }

  private async applyPostgresOperation(tx: DatabaseStore, operation: BillingOperation): Promise<CreditLedgerEntry> {
    const credit = await tx.lockCreditAccount(operation.accountId);
    if (!credit) throw new PublicApiError(402, "credit_account_missing", "Account credit account is missing.");
    const existing = await tx.getLedgerByIdempotencyKey(operation.idempotencyKey);
    if (existing) {
      if (existing.status === "applied") return existing;
      throw billingStateError(existing);
    }
    const account = await tx.getAccount(operation.accountId);
    if (!account) throw new PublicApiError(404, "account_not_found", "Account was not found.");
    const balance = creditsToNanos(credit.balanceCredits);
    const reserved = creditsToNanos(credit.reservedCredits);
    const balanceDelta = creditsToNanos(operation.balanceDeltaCredits);
    const reservedDelta = creditsToNanos(operation.reservedDeltaCredits);
    const available = addNanos(balance, -reserved);
    const required = requiredAvailableNanos(operation, account.billingMode);
    if (required > 0n && available < required) throw insufficientCreditsError(operation, credit);
    const balanceAfter = addNanos(balance, balanceDelta);
    const reservedAfter = addNanos(reserved, reservedDelta);
    if (reservedAfter < 0n) {
      throw new PublicApiError(503, "billing_inconsistent", "Reserved credit balance is inconsistent.");
    }
    const timestamp = nowIso();
    const accountVersion = credit.billingVersion + 1;
    const inserted = await tx.insertLedgerIfAbsent({
      id: id("ledger"),
      transactionId: operation.transactionId,
      accountId: operation.accountId,
      taskId: operation.taskId,
      assetOperationId: stringMetadata(operation.metadata, "assetOperationId"),
      apiTokenId: operation.apiTokenId,
      apiRequestId: operation.apiRequestId,
      entryType: operation.entryType,
      amountCredits: operation.amountCredits,
      balanceDeltaCredits: operation.balanceDeltaCredits,
      reservedDeltaCredits: operation.reservedDeltaCredits,
      balanceAfterCredits: nanosToCredits(balanceAfter),
      reservedAfterCredits: nanosToCredits(reservedAfter),
      accountVersion,
      status: "applied",
      idempotencyKey: operation.idempotencyKey,
      reason: operation.reason,
      metadata: operation.metadata,
      appliedAt: timestamp,
      attemptCount: 1,
      lastError: null,
      createdAt: timestamp,
      updatedAt: timestamp
    });
    if (!inserted.inserted) return inserted.entry;
    await tx.updateCreditAccount(operation.accountId, {
      balanceCredits: nanosToCredits(balanceAfter),
      reservedCredits: nanosToCredits(reservedAfter),
      billingVersion: accountVersion,
      billingSyncedAt: timestamp
    });
    await tx.incrementBillingMonthlySummary(operation.accountId, timestamp.slice(0, 7), operation.entryType, operation.amountCredits);
    return inserted.entry;
  }

  private async applyRedisOperation(
    operation: BillingOperation
  ): Promise<{ ledger: CreditLedgerEntry; result: BillingOperationResult }> {
    await this.assertRedisBillingReady();
    const redis = this.redis!;
    await this.ensureRedisBillingAccount(operation.accountId);
    const timestamp = nowIso();
    const inserted = await this.store.insertLedgerIfAbsent({
      id: id("ledger"),
      transactionId: operation.transactionId,
      accountId: operation.accountId,
      taskId: operation.taskId,
      assetOperationId: stringMetadata(operation.metadata, "assetOperationId"),
      apiTokenId: operation.apiTokenId,
      apiRequestId: operation.apiRequestId,
      entryType: operation.entryType,
      amountCredits: operation.amountCredits,
      balanceDeltaCredits: operation.balanceDeltaCredits,
      reservedDeltaCredits: operation.reservedDeltaCredits,
      balanceAfterCredits: null,
      reservedAfterCredits: null,
      accountVersion: null,
      status: "pending",
      idempotencyKey: operation.idempotencyKey,
      reason: operation.reason,
      metadata: operation.metadata,
      appliedAt: null,
      attemptCount: 0,
      lastError: null,
      createdAt: timestamp,
      updatedAt: timestamp
    });
    if (!inserted.inserted && inserted.entry.status === "applied") {
      return { ledger: inserted.entry, result: await this.appliedResultForLedger(inserted.entry) };
    }
    if (!inserted.inserted && (inserted.entry.status === "failed" || inserted.entry.status === "ignored")) {
      throw billingStateError(inserted.entry);
    }
    operation = { ...operation, balanceDeltaCredits: inserted.entry.balanceDeltaCredits, reservedDeltaCredits: inserted.entry.reservedDeltaCredits, metadata: inserted.entry.metadata };
    const account = await this.store.getAccount(operation.accountId);
    if (!account) throw new PublicApiError(404, "account_not_found", "Account was not found.");
    const balanceDelta = creditsToNanos(operation.balanceDeltaCredits);
    const reservedDelta = creditsToNanos(operation.reservedDeltaCredits);
    let result: BillingOperationResult;
    try {
      result = await redis.applyBillingOperation({
        ledgerId: inserted.entry.id,
        accountId: operation.accountId,
        balanceDeltaNanos: balanceDelta.toString(),
        reservedDeltaNanos: reservedDelta.toString(),
        availableDeltaNanos: addNanos(balanceDelta, -reservedDelta).toString(),
        requiredAvailableNanos: requiredAvailableNanos(operation, account.billingMode).toString(),
        appliedAt: timestamp,
        ...(operation.metadata.budgetReserve ? { budgetReserve: operation.metadata.budgetReserve as NonNullable<import("../redis/redis-service.js").BillingOperationInput["budgetReserve"]> } : {}),
        ...(operation.metadata.budgetResize ? { budgetResize: operation.metadata.budgetResize as NonNullable<import("../redis/redis-service.js").BillingOperationInput["budgetResize"]> } : {}),
        ...(operation.metadata.budgetSettlement ? { budgetSettlement: operation.metadata.budgetSettlement as NonNullable<import("../redis/redis-service.js").BillingOperationInput["budgetSettlement"]> } : {}),
        ...(operation.metadata.taskSettlement ? { taskSettlement: operation.metadata.taskSettlement as NonNullable<import("../redis/redis-service.js").BillingOperationInput["taskSettlement"]> } : {})
      });
    } catch (error) {
      await this.store.markLedgerAttempt(inserted.entry.id, error instanceof Error ? error.message : "Redis billing operation failed");
      if (error instanceof PublicApiError) throw error;
      throw new PublicApiError(503, "billing_unavailable", "Billing service is temporarily unavailable.");
    }
    if (result.status === "insufficient") {
      await this.store.markLedgerFailed(inserted.entry.id, result.error || "insufficient_credits", "ignored");
      if (["daily_budget_exceeded", "monthly_budget_exceeded"].includes(result.error)) throw new PublicApiError(402, result.error, "The backup route exceeds the token budget.");
      throw insufficientCreditsError(operation, await this.store.getCreditAccount(operation.accountId));
    }
    if (result.status === "inconsistent") {
      await this.store.markLedgerFailed(inserted.entry.id, result.error || "reserved_balance_inconsistent");
      throw new PublicApiError(503, "billing_inconsistent", "Reserved credit balance is inconsistent.");
    }
    if (result.status === "uninitialized") {
      throw new PublicApiError(503, "billing_unavailable", "Billing account is being recovered.");
    }
    return { ledger: inserted.entry, result };
  }

  private async ensureRedisBillingAccount(accountId: string): Promise<void> {
    const redis = this.redis;
    if (!redis) throw new PublicApiError(503, "billing_unavailable", "Billing service is temporarily unavailable.");
    if (await redis.getBillingAccount(accountId)) return;
    const pending = await this.store.listPendingLedger(1, accountId);
    if (pending.length) throw new PublicApiError(503, "billing_unavailable", "Billing account is being recovered.");
    const credit = await this.store.getCreditAccount(accountId);
    if (!credit) throw new PublicApiError(402, "credit_account_missing", "Account credit account is missing.");
    const balance = creditsToNanos(credit.balanceCredits);
    const reserved = creditsToNanos(credit.reservedCredits);
    await redis.initializeBillingAccount(accountId, {
      balanceNanos: balance.toString(),
      reservedNanos: reserved.toString(),
      availableNanos: addNanos(balance, -reserved).toString(),
      version: String(credit.billingVersion)
    });
  }

  private async assertRedisBillingReady(): Promise<void> {
    const redis = this.redis;
    if (!redis?.isReady()) throw new PublicApiError(503, "billing_unavailable", "Billing service is temporarily unavailable.");
    const now = Date.now();
    if (this.billingHealthCache && this.billingHealthCache.expiresAt > now) {
      if (!this.billingHealthCache.ok) throw new PublicApiError(503, "billing_unavailable", "Billing reconciliation is degraded.");
      return;
    }
    try {
      const health = await redis.getBillingBacklogHealth();
      const fresh = health && Number.isFinite(Date.parse(health.checkedAt)) && now - Date.parse(health.checkedAt) <= 5_000;
      const ok = Boolean(fresh && health?.status === "ok");
      this.billingHealthCache = { ok, expiresAt: now + 100 };
      if (!ok) throw new PublicApiError(503, "billing_unavailable", "Billing reconciliation is degraded.");
    } catch (error) {
      if (error instanceof PublicApiError) throw error;
      throw new PublicApiError(503, "billing_unavailable", "Billing service is temporarily unavailable.");
    }
  }

  private async appliedResultForLedger(entry: CreditLedgerEntry): Promise<BillingOperationResult> {
    const operation = await this.redis?.getBillingOperation(entry.id);
    if (operation) return { ...operation, status: "applied", error: "" };
    if (entry.balanceAfterCredits == null || entry.reservedAfterCredits == null || entry.accountVersion == null) {
      throw new PublicApiError(503, "billing_unavailable", "Billing operation is missing its balance snapshot.");
    }
    const balance = creditsToNanos(entry.balanceAfterCredits);
    const reserved = creditsToNanos(entry.reservedAfterCredits);
    return {
      status: "applied",
      balanceNanos: balance.toString(),
      reservedNanos: reserved.toString(),
      availableNanos: addNanos(balance, -reserved).toString(),
      version: String(entry.accountVersion),
      error: ""
    };
  }

  async recordUsage(accountId: string, tokenId: string, reservedCredits: number, capturedCredits: number, requestCount = 1, eventId?: string) {
    const now = new Date();
    const keys = [
      ["minute", now.toISOString().slice(0, 16)] as const,
      ["day", now.toISOString().slice(0, 10)] as const,
      ["month", now.toISOString().slice(0, 7)] as const
    ];
    if (this.redis) {
      try {
        await Promise.all(keys.map(([bucketType, bucketKey]) => this.ensureUsageTotals(tokenId, bucketType, bucketKey)));
        await Promise.all(
          keys.map(([bucketType, bucketKey]) =>
            this.redis!.recordUsage({
              accountId,
              tokenId,
              bucketType,
              bucketKey,
              requestCount,
              reservedCredits: normalizeCredits(reservedCredits),
              capturedCredits: normalizeCredits(capturedCredits)
            }, eventId)
          )
        );
      } catch (error) {
        this.onAsyncError(error);
        if (eventId) throw error;
      }
      return;
    }
    await this.store.transaction(async (tx) => {
      if (eventId && !(await tx.claimUsageEvent(eventId, accountId))) return;
      for (const [bucketType, bucketKey] of keys) {
        await tx.upsertUsageBucket({ accountId, apiTokenId: tokenId, bucketType, bucketKey, requestCount,
          reservedCredits: normalizeCredits(reservedCredits), capturedCredits: normalizeCredits(capturedCredits) });
      }
    });
  }

  private async sumUsage(tokenId: string, bucketType: "day" | "month"): Promise<number> {
    const bucketKey = bucketType === "day" ? new Date().toISOString().slice(0, 10) : new Date().toISOString().slice(0, 7);
    if (this.redis) return (await this.ensureUsageTotals(tokenId, bucketType, bucketKey)).reservedCredits;
    return (await this.store.getUsageBucket(tokenId, bucketType, bucketKey))?.reservedCredits ?? 0;
  }

  private async ensureUsageTotals(tokenId: string, bucketType: "minute" | "day" | "month", bucketKey: string): Promise<UsageTotals> {
    if (!this.redis) {
      const bucket = await this.store.getUsageBucket(tokenId, bucketType, bucketKey);
      return usageTotalsFromBucket(bucket);
    }
    const cached = await this.redis.getUsageTotals(tokenId, bucketType, bucketKey);
    if (cached) return cached;
    const persisted = usageTotalsFromBucket(await this.store.getUsageBucket(tokenId, bucketType, bucketKey));
    await this.redis.initializeUsageTotals(tokenId, bucketType, bucketKey, persisted);
    return (await this.redis.getUsageTotals(tokenId, bucketType, bucketKey)) ?? persisted;
  }
}

export interface AssetBillingSubject { id: string; accountId: string; apiTokenId: string | null; estimatedCredits: number; }

interface BillingOperation {
  idempotencyKey: string;
  transactionId: string;
  accountId: string;
  taskId: string | null;
  apiTokenId: string | null;
  apiRequestId: string | null;
  entryType: CreditLedgerEntry["entryType"];
  amountCredits: number;
  balanceDeltaCredits: number;
  reservedDeltaCredits: number;
  availabilityCheck: "none" | "prepaid" | "always";
  reason: string;
  metadata: Record<string, unknown>;
}

function reservationDifferenceOperation(task: GenerationTask, actual: number, amount: number): BillingOperation {
  return releaseOperation({
    accountId: task.accountId,
    taskId: task.id,
    apiTokenId: task.apiTokenId,
    apiRequestId: task.apiRequestId,
    amountCredits: amount,
    idempotencyKey: `release-difference:${task.id}`,
    transactionId: task.apiRequestId ?? task.id,
    reason: "reservation difference",
    metadata: { taskId: task.id, estimatedCredits: task.estimatedCredits, capturedCredits: actual }
  });
}

function releaseOperation(input: {
  accountId: string;
  taskId: string | null;
  apiTokenId: string | null;
  apiRequestId: string | null;
  amountCredits: number;
  idempotencyKey: string;
  transactionId: string;
  reason: string;
  metadata: Record<string, unknown>;
}): BillingOperation {
  const amount = normalizeCredits(input.amountCredits);
  return {
    ...input,
    amountCredits: amount,
    entryType: "release",
    balanceDeltaCredits: 0,
    reservedDeltaCredits: -amount,
    availabilityCheck: "none"
  };
}

function requiredAvailableNanos(operation: BillingOperation, billingMode: "prepaid" | "postpaid"): bigint {
  if (operation.availabilityCheck === "none") return 0n;
  if (operation.availabilityCheck === "prepaid" && billingMode !== "prepaid") return 0n;
  if (operation.entryType === "reserve") return creditsToNanos(operation.reservedDeltaCredits);
  const balanceDelta = creditsToNanos(operation.balanceDeltaCredits);
  return balanceDelta < 0n ? -balanceDelta : 0n;
}

function insufficientCreditsError(operation: BillingOperation, credit: CreditAccount | null): PublicApiError {
  if (operation.entryType === "adjustment") {
    return new PublicApiError(409, "insufficient_available_credits", "Deduction exceeds the account's unfrozen balance.", {
      balanceCredits: credit?.balanceCredits ?? null,
      reservedCredits: credit?.reservedCredits ?? null
    });
  }
  return new PublicApiError(402, "insufficient_credits", "Account balance is insufficient.");
}

function billingStateError(entry: CreditLedgerEntry): PublicApiError {
  if (entry.lastError === "insufficient_credits") {
    return new PublicApiError(402, "insufficient_credits", "Account balance is insufficient.");
  }
  return new PublicApiError(503, "billing_unavailable", "Billing operation could not be applied.");
}

function transactionIdFrom(metadata: Record<string, unknown>, fallback: string): string {
  return stringMetadata(metadata, "transactionId") ?? stringMetadata(metadata, "taskId") ?? stringMetadata(metadata, "apiRequestId") ?? fallback;
}

function stringMetadata(metadata: Record<string, unknown>, key: string): string | null {
  return typeof metadata[key] === "string" ? metadata[key] : null;
}

function resolveSettingMultiplier(path: string, values: Record<string, unknown>, settingValue: unknown): number {
  const entries = Object.entries(values);
  if (entries.some(([, value]) => typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    throw new PublicApiError(503, "pricing_configuration_invalid", "The active pricing rule contains an invalid parameter multiplier.");
  }

  if (settingValue !== null && settingValue !== undefined && !isScalarSettingValue(settingValue)) {
    throw pricingParameterOutOfRange(path, settingValue, entries.map(([key]) => key));
  }

  const exactKey = settingValue == null ? null : String(settingValue);
  if (exactKey !== null) {
    const exact = values[exactKey];
    if (typeof exact === "number") return exact;
  }

  if (typeof settingValue === "string") {
    const normalizedValue = settingValue.trim().toLowerCase();
    const normalizedMatches = entries.filter(([key]) => key.trim().toLowerCase() === normalizedValue);
    const normalizedFactors = new Set(normalizedMatches.map(([, value]) => value as number));
    if (normalizedFactors.size > 1) {
      throw new PublicApiError(503, "pricing_configuration_invalid", "The active pricing rule has conflicting values for a parameter multiplier.", {
        parameter: path,
        values: normalizedMatches.map(([key, value]) => ({ key, multiplier: value }))
      });
    }
    if (normalizedMatches.length === 1 || normalizedFactors.size === 1) return normalizedMatches[0][1] as number;
  }

  throw new PublicApiError(400, "pricing_parameter_out_of_range", "Request parameter is outside the configured pricing range.", {
    parameter: path,
    received: publicSettingValue(settingValue),
    allowedValues: entries.map(([key]) => key)
  });
}

function validatePricingRule(rule: PricingRule): void {
  if (rule.capability === "text" && rule.pricingMode !== "token") {
    throw new PublicApiError(503, "pricing_configuration_invalid", "Text pricing must use token billing.");
  }
  if (rule.capability === "image" && (rule.pricingMode !== "unit" || rule.billingUnit !== "image")) {
    throw new PublicApiError(503, "pricing_configuration_invalid", "Image pricing must use per-image unit billing.");
  }
  if (rule.capability === "image" && rule.pricingMode === "token") {
    throw new PublicApiError(503, "pricing_configuration_invalid", "Media token billing is not enabled for this model yet.");
  }
  if (rule.capability !== "text" && !["request", "image", "second", "minute"].includes(rule.billingUnit)) {
    throw new PublicApiError(503, "pricing_configuration_invalid", "The active media pricing rule has an unsupported billing unit.");
  }

  for (const [field, value] of [
    ["inputCreditsPerMillionTokens", rule.inputCreditsPerMillionTokens],
    ["outputCreditsPerMillionTokens", rule.outputCreditsPerMillionTokens],
    ["cachedInputCreditsPerMillionTokens", rule.cachedInputCreditsPerMillionTokens],
    ["minimumCredits", rule.minimumCredits],
    ["baseCredits", rule.baseCredits],
    ["unitCredits", rule.unitCredits]
  ] as const) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new PublicApiError(503, "pricing_configuration_invalid", `The active pricing rule has an invalid ${field}.`);
    }
  }

  if (!rule.settingMultipliers || typeof rule.settingMultipliers !== "object" || Array.isArray(rule.settingMultipliers)) {
    throw new PublicApiError(503, "pricing_configuration_invalid", "The active pricing rule has invalid parameter multipliers.");
  }
  if (rule.capability === "text" && Object.keys(rule.settingMultipliers).length > 0) {
    throw new PublicApiError(503, "pricing_configuration_invalid", "Text pricing does not support parameter multipliers.");
  }
  for (const [path, value] of Object.entries(rule.settingMultipliers)) {
    if (!path.trim()) {
      throw new PublicApiError(503, "pricing_configuration_invalid", "The active pricing rule contains an empty parameter path.");
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value) || value < 0) {
        throw new PublicApiError(503, "pricing_configuration_invalid", "The active pricing rule contains an invalid parameter multiplier.");
      }
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new PublicApiError(503, "pricing_configuration_invalid", "The active pricing rule contains an invalid parameter multiplier.");
    }
  }
}

function nonNegativeNumber(value: unknown, parameter: string): number {
  const number = numericValue(value);
  if (number === null || number < 0) throw pricingParameterOutOfRange(parameter, value);
  return number;
}

function positiveNumber(value: unknown, parameter: string): number {
  const number = numericValue(value);
  if (number === null || number <= 0) throw pricingParameterOutOfRange(parameter, value);
  return number;
}

function positiveInteger(value: unknown, parameter: string): number {
  const number = numericValue(value);
  if (number === null || !Number.isSafeInteger(number) || number <= 0) throw pricingParameterOutOfRange(parameter, value);
  return number;
}

function numericValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

function checkedCredits(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new PublicApiError(503, "pricing_configuration_invalid", "The active pricing rule produces an invalid credit amount.");
  }
  try {
    return normalizeCredits(value);
  } catch {
    throw new PublicApiError(503, "pricing_configuration_invalid", "The active pricing rule produces an out-of-range credit amount.");
  }
}

function pricingParameterOutOfRange(parameter: string, received: unknown, allowedValues?: string[]): PublicApiError {
  return new PublicApiError(400, "pricing_parameter_out_of_range", "Request parameter is outside the configured pricing range.", {
    parameter,
    received: publicSettingValue(received),
    ...(allowedValues ? { allowedValues } : {})
  });
}

function isScalarSettingValue(value: unknown): boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function publicSettingValue(value: unknown): string | number | boolean | null {
  if (value == null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  return "[complex]";
}

function usageTotalsFromBucket(bucket: { requestCount: number; reservedCredits: number; capturedCredits: number } | null): UsageTotals {
  return {
    requestCount: bucket?.requestCount ?? 0,
    reservedCredits: bucket?.reservedCredits ?? 0,
    capturedCredits: bucket?.capturedCredits ?? 0
  };
}
