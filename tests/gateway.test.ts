import { describe, expect, it } from "vitest";
import fastify from "fastify";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config/env.js";
import { BillingService } from "../src/services/billing-service.js";
import { SCOPES } from "../src/domain/scopes.js";
import { DatabaseStore } from "../src/repositories/database-store.js";
import { openDatabase } from "../src/db/client.js";
import { providers as providerRows } from "../src/db/schema.js";
import { encodeVolcengineAccessKeyCredentials } from "../src/lib/volcengine-signature.js";

async function testServer() {
  const config = {
    ...loadConfig(),
    tokenPepper: "test-pepper",
    sessionPepper: "test-session-pepper",
    databaseUrl: "pglite://memory",
    autoMigrate: true,
    nodeEnv: "test"
  };
  const built = await buildServer(config);
  return built;
}

async function createClient(store: DatabaseStore) {
  let provider = (await store.listProviders())[0];
  if (!provider) {
    provider = await store.createProvider({
      name: "Test Echo Provider",
      slug: "echo",
      baseUrl: "http://fake-provider.local",
      authMode: "none",
      secretRef: "",
      commonHeaders: {},
      commonQuery: {},
      status: "available"
    });
  }
  const requiredAdapters = [
    ["gpt-4o-proxy", "fake-gpt-4o", "GPT-4o Proxy", "text"],
    ["claude-3-5-proxy", "fake-claude", "Claude 3.5 Proxy", "text"],
    ["video-model", "fake-video", "Video Model", "video"]
  ] as const;
  for (const [adapterKey, modelKey, displayName, capability] of requiredAdapters) {
    if (!(await store.getModelAdapter(adapterKey))) {
      await store.createModelAdapter({
        providerId: provider.id,
        adapterKey,
        modelKey,
        displayName,
        capability,
        enabled: true,
        endpoint: capability === "text" ? "/v1/chat/completions" : `/v1/${capability}/generations`,
        method: "POST",
        parameterSchema: {},
        requestMapping: { strategy: "test-echo" },
        responseMapping: {},
        poll: {},
        streaming: { mode: "pseudo" },
        rateLimit: {},
        fallback: {}
      });
    }
    if (!(await store.listPricingRules()).some((rule) => rule.model === adapterKey && rule.status === "active")) {
      await store.createPricingRule({
        model: adapterKey,
        capability,
        pricingMode: capability === "text" ? "token" : "unit",
        inputCreditsPerMillionTokens: capability === "text" ? 1 : 0,
        outputCreditsPerMillionTokens: capability === "text" ? 4 : 0,
        cachedInputCreditsPerMillionTokens: capability === "text" ? 0.2 : 0,
        minimumCredits: capability === "text" ? 0.001 : 0,
        billingUnit: capability === "video" ? "second" : "request",
        baseCredits: capability === "text" ? 0 : 1,
        unitCredits: capability === "text" ? 0 : 2,
        status: "active",
        metadata: {}
      });
    }
  }
  const account = await store.createAccount({
    name: "Test Account",
    type: "developer",
    status: "active",
    billingMode: "prepaid",
    metadata: {},
    initialCredits: 1000
  });
  const token = await store.createApiToken(account.id, {
    name: "Test Token",
    scopes: Object.values(SCOPES),
    allowedAdapterKeys: ["gpt-4o-proxy", "claude-3-5-proxy", "video-model"],
    allowedCapabilities: ["text", "video"],
    rateLimit: { rpm: 120, concurrency: 12 },
    budget: { perRequestCredits: 20, dailyCredits: 500, monthlyCredits: 5000 },
    ipAllowlist: []
  });
  return { account, token };
}

async function createRecordingUpstream(
  options: {
    failGetAfter?: number;
    queryError?: { statusCode: number; body: Record<string, unknown> };
    createError?: { statusCode: number; body: Record<string, unknown> };
  } = {}
) {
  const requests: Array<{
    method: string;
    url: string;
    authorization: string | undefined;
    channelHeader: string | undefined;
    body: Record<string, unknown>;
  }> = [];
  let getCount = 0;
  const upstream = fastify({ logger: false });
  upstream.all("/*", async (request, reply) => {
    const body = request.body && typeof request.body === "object" && !Array.isArray(request.body) ? (request.body as Record<string, unknown>) : {};
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      channelHeader: typeof request.headers["x-channel"] === "string" ? request.headers["x-channel"] : undefined,
      body
    });
    reply.header("x-upstream-response", "preserved");
    reply.header("x-request-id", "recorded-upstream-request");
    if (request.url.includes("Action=AssetError")) {
      return reply.status(429).send({ error: { code: "upstream_asset_limit", message: "upstream asset limit" }, received: body });
    }
    if (request.url.includes("Action=CreateAssetGroup")) {
      return { Id: "asset-group-created", received: body };
    }
    if (request.url.includes("/slow-stream")) {
      reply.hijack();
      reply.raw.writeHead(200, { "content-type": "text/event-stream", "x-upstream-response": "preserved" });
      reply.raw.write('data: {"type":"response.output_text.delta","delta":"partial"}\n\n');
      const timer = setInterval(() => reply.raw.write(': keepalive\n\n'), 100);
      reply.raw.once("close", () => clearInterval(timer));
      return reply;
    }
    if (request.url.includes("/stream")) {
      reply.hijack();
      reply.raw.writeHead(200, { "content-type": "text/event-stream", "x-upstream-response": "preserved" });
      reply.raw.end('data: {"type":"response.completed","usage":{"input_tokens":10,"output_tokens":5}}\n\ndata: [DONE]\n\n');
      return reply;
    }
    if (request.method === "GET") {
      getCount += 1;
      if (options.queryError) return reply.status(options.queryError.statusCode).send(options.queryError.body);
      if (options.failGetAfter != null && getCount > options.failGetAfter) {
        return reply.status(503).send({ error: { code: "upstream_query_failed", message: "upstream query failed" } });
      }
      return { id: "real-video-task", status: "completed", data: [{ url: "https://cdn.example.com/video.mp4" }] };
    }
    if (request.url.includes("/video/")) {
      if (options.createError) return reply.status(options.createError.statusCode).send(options.createError.body);
      return reply.status(201).send({ id: "real-video-task", status: "processing", received: body });
    }
    return {
      object: "response",
      received: body,
      usage: { input_tokens: 1200, output_tokens: 300 }
    };
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const address = upstream.server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/upstream-root`,
    requests,
    close: () => upstream.close()
  };
}

describe("tokenhub", () => {
  it("uses neutral public service and error identifiers", async () => {
    const { app } = await testServer();
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json().service).toBe("tokenhub");

    const denied = await app.inject({ method: "GET", url: "/v1/models" });
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toMatchObject({ error: { type: "api_error", code: "missing_api_token" } });
    expect(JSON.stringify(denied.json())).not.toContain("gateway");
    await app.close();
  });

  it("requires login for admin APIs and lets admin open a customer account with credits", async () => {
    const { app } = await testServer();
    const denied = await app.inject({ method: "GET", url: "/admin/api/accounts" });
    expect(denied.statusCode).toBe(401);

    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    expect(login.statusCode).toBe(200);
    const adminCookie = login.headers["set-cookie"];
    expect(adminCookie).toBeTruthy();

    const customerResponse = await app.inject({
      method: "POST",
      url: "/admin/api/customers",
      headers: { cookie: String(adminCookie) },
      payload: {
        accountName: "Customer One",
        billingMode: "prepaid",
        userEmail: "customer@example.com",
        userName: "Customer Admin",
        password: "Customer123!",
        initialCredits: 25
      }
    });
    expect(customerResponse.statusCode).toBe(200);
    const accountId = customerResponse.json().account.id;
    expect(customerResponse.json().user.role).toBe("account_admin");
    expect(customerResponse.json().credit.balanceCredits).toBe(25);

    const rechargeResponse = await app.inject({
      method: "POST",
      url: `/admin/api/accounts/${accountId}/credits`,
      headers: { cookie: String(adminCookie) },
      payload: { amountCredits: 10, reason: "test recharge" }
    });
    expect(rechargeResponse.statusCode).toBe(200);
    expect(rechargeResponse.json().balanceCredits).toBe(35);

    const presetResponse = await app.inject({
      method: "POST",
      url: "/admin/api/provider-presets/codex",
      headers: { cookie: String(adminCookie) },
      payload: {
        adapterKey: "codex-direct",
        displayName: "Codex Direct",
        modelKey: "gpt-5.1-codex",
        apiKey: "test-openai-key"
      }
    });
    expect(presetResponse.statusCode).toBe(200);
    expect(presetResponse.json().adapter.requestMapping.strategy).toBe("openai-responses");

    const userLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "customer@example.com", password: "Customer123!" }
    });
    expect(userLogin.statusCode).toBe(200);
    const userCookie = userLogin.headers["set-cookie"];
    const consoleResponse = await app.inject({
      method: "GET",
      url: "/console/api/overview",
      headers: { cookie: String(userCookie) }
    });
    expect(consoleResponse.statusCode).toBe(200);
    expect(consoleResponse.json().account.id).toBe(accountId);
    await app.close();
  });

  it("paginates admin requests and tasks while overview uses database aggregates", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    for (let index = 0; index < 3; index += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "gpt-4o-proxy", messages: [{ role: "user", content: `page-${index}` }] }
      });
      expect(response.statusCode).toBe(200);
    }
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const cookie = String(login.headers["set-cookie"]);

    const firstRequests = await app.inject({ method: "GET", url: "/admin/api/requests?limit=2", headers: { cookie } });
    expect(firstRequests.statusCode).toBe(200);
    expect(firstRequests.json()).toMatchObject({
      items: expect.any(Array),
      pageInfo: { hasMore: true, limit: 2, nextCursor: expect.any(String) },
      summary: { totalCount: 3, completedCount: 3, failedCount: 0, successRate: 100 }
    });
    const firstRequestIds = firstRequests.json().items.map((item: { id: string }) => item.id);
    const nextRequests = await app.inject({
      method: "GET",
      url: `/admin/api/requests?limit=2&cursor=${encodeURIComponent(firstRequests.json().pageInfo.nextCursor)}`,
      headers: { cookie }
    });
    expect(nextRequests.statusCode).toBe(200);
    expect(nextRequests.json().items).toHaveLength(1);
    expect(firstRequestIds).not.toContain(nextRequests.json().items[0].id);

    const tasks = await app.inject({ method: "GET", url: "/admin/api/tasks?limit=2&status=completed", headers: { cookie } });
    expect(tasks.statusCode).toBe(200);
    expect(tasks.json()).toMatchObject({
      items: expect.any(Array),
      pageInfo: { hasMore: true, limit: 2 },
      summary: { totalCount: 3, completedCount: 3, processingCount: 0, failedCount: 0 }
    });

    const overview = await app.inject({ method: "GET", url: "/admin/api/overview", headers: { cookie } });
    expect(overview.statusCode).toBe(200);
    expect(overview.json()).toMatchObject({
      last24Hours: { totalCount: 3, completedCount: 3, failedCount: 0, successRate: 100 },
      processingTaskCount: 0,
      daily: expect.any(Array),
      recentRequests: expect.any(Array)
    });
    expect(overview.json().daily).toHaveLength(7);
    expect(overview.json().recentRequests).toHaveLength(3);
    const usage = await app.inject({ method: "GET", url: "/admin/api/usage?range=7", headers: { cookie } });
    expect(usage.statusCode).toBe(200);
    expect(usage.json()).toMatchObject({
      summary: { requestCount: 3, successCount: 3, successRate: 100 },
      daily: expect.any(Array),
      breakdown: [{ model: "gpt-4o-proxy", requestCount: 3, successCount: 3, successRate: 100 }]
    });
    expect(usage.json().daily).toHaveLength(7);
    await app.close();
  });

  it("lets admins deduct balances without consuming reserved prepaid credits", async () => {
    const { app, store } = await testServer();
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const adminCookie = String(login.headers["set-cookie"]);
    const customer = await app.inject({
      method: "POST",
      url: "/admin/api/customers",
      headers: { cookie: adminCookie },
      payload: {
        accountName: "Balance Customer",
        billingMode: "prepaid",
        userEmail: "balance@example.com",
        userName: "Balance Admin",
        password: "Balance123!",
        initialCredits: 100
      }
    });
    const accountId = customer.json().account.id as string;
    await store.updateCreditAccount(accountId, { reservedCredits: 20 });

    const deductAvailable = await app.inject({
      method: "POST",
      url: `/admin/api/accounts/${accountId}/credits`,
      headers: { cookie: adminCookie },
      payload: { amountCredits: -80, reason: "后台扣款" }
    });
    expect(deductAvailable.statusCode).toBe(200);
    expect(deductAvailable.json().balanceCredits).toBe(20);

    const deductReserved = await app.inject({
      method: "POST",
      url: `/admin/api/accounts/${accountId}/credits`,
      headers: { cookie: adminCookie },
      payload: { amountCredits: -0.01, reason: "后台扣款" }
    });
    expect(deductReserved.statusCode).toBe(409);
    expect(deductReserved.json().error.code).toBe("insufficient_available_credits");

    await store.updateCreditAccount(accountId, { reservedCredits: 0 });
    const deductToZero = await app.inject({
      method: "POST",
      url: `/admin/api/accounts/${accountId}/credits`,
      headers: { cookie: adminCookie },
      payload: { amountCredits: -20, reason: "余额清零" }
    });
    expect(deductToZero.statusCode).toBe(200);
    expect(deductToZero.json().balanceCredits).toBe(0);
    const debits = (await store.listLedger(accountId)).filter((entry) => entry.entryType === "adjustment" && entry.amountCredits < 0);
    expect(debits.map((entry) => entry.amountCredits)).toEqual([-20, -80]);
    await app.close();
  });

  it("manages customer billing groups and prevents deleting groups still in use", async () => {
    const { app } = await testServer();
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const adminCookie = String(login.headers["set-cookie"]);
    const createdGroup = await app.inject({
      method: "POST",
      url: "/admin/api/customer-groups",
      headers: { cookie: adminCookie },
      payload: { name: "年度合作客户", billingMultiplier: 0.9, status: "active", description: "统一九折" }
    });
    expect(createdGroup.statusCode).toBe(200);
    const groupId = createdGroup.json().id as string;

    const updatedGroup = await app.inject({
      method: "PATCH",
      url: `/admin/api/customer-groups/${groupId}`,
      headers: { cookie: adminCookie },
      payload: { billingMultiplier: 0.8 }
    });
    expect(updatedGroup.json().billingMultiplier).toBe(0.8);

    const customer = await app.inject({
      method: "POST",
      url: "/admin/api/customers",
      headers: { cookie: adminCookie },
      payload: {
        accountName: "Grouped Customer",
        billingMode: "prepaid",
        billingGroupId: groupId,
        userEmail: "grouped@example.com",
        userName: "Grouped Admin",
        password: "Grouped123!",
        initialCredits: 0
      }
    });
    expect(customer.statusCode).toBe(200);
    const accountId = customer.json().account.id as string;
    expect(customer.json().account.billingGroupId).toBe(groupId);

    const disabledGroup = await app.inject({
      method: "PATCH",
      url: `/admin/api/customer-groups/${groupId}`,
      headers: { cookie: adminCookie },
      payload: { status: "disabled" }
    });
    expect(disabledGroup.statusCode).toBe(200);

    const rejectedCustomer = await app.inject({
      method: "POST",
      url: "/admin/api/customers",
      headers: { cookie: adminCookie },
      payload: {
        accountName: "Rejected Group Customer",
        billingMode: "prepaid",
        billingGroupId: groupId,
        userEmail: "rejected-group@example.com",
        userName: "Rejected Admin",
        password: "Rejected123!",
        initialCredits: 0
      }
    });
    expect(rejectedCustomer.statusCode).toBe(400);
    expect(rejectedCustomer.json().error.code).toBe("customer_group_disabled");

    const deleteInUse = await app.inject({
      method: "DELETE",
      url: `/admin/api/customer-groups/${groupId}`,
      headers: { cookie: adminCookie }
    });
    expect(deleteInUse.statusCode).toBe(409);
    expect(deleteInUse.json().error.code).toBe("customer_group_in_use");

    const unbind = await app.inject({
      method: "PATCH",
      url: `/admin/api/accounts/${accountId}`,
      headers: { cookie: adminCookie },
      payload: { billingGroupId: null }
    });
    expect(unbind.statusCode).toBe(200);
    const deleted = await app.inject({
      method: "DELETE",
      url: `/admin/api/customer-groups/${groupId}`,
      headers: { cookie: adminCookie }
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().deleted).toBe(true);
    await app.close();
  });

  it("provides account-scoped console history and makes suspended accounts read-only", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    await store.createUser({
      email: "console@example.com",
      name: "Console Admin",
      password: "Console123!",
      role: "account_admin",
      accountId: client.account.id,
      status: "active"
    });
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "console@example.com", password: "Console123!" }
    });
    const cookie = String(login.headers["set-cookie"]);

    await store.createTask({
      accountId: client.account.id,
      apiTokenId: client.token.id,
      apiRequestId: null,
      requestId: "req_console_task",
      taskType: "video",
      provider: "internal-channel",
      model: "video-model",
      status: "completed",
      providerTaskId: "task-visible-123",
      requestPayload: { prompt: "test" },
      responsePayload: { id: "task-visible-123" },
      outputs: [],
      errorCode: null,
      errorMessage: null,
      estimatedCredits: 1,
      capturedCredits: 1,
      billingStatus: "captured",
      billingLedgerId: null,
      pollCount: 0,
      nextPollAt: null,
      startedAt: null,
      finishedAt: new Date().toISOString()
    });

    for (const url of ["/console/api/requests", "/console/api/tasks", "/console/api/billing-ledger"]) {
      const response = await app.inject({ method: "GET", url, headers: { cookie } });
      expect(response.statusCode).toBe(200);
      if (url === "/console/api/billing-ledger") {
        expect(response.json()).toMatchObject({
          items: expect.any(Array),
          pageInfo: { hasMore: expect.any(Boolean), limit: 50 },
          summary: { balanceCredits: expect.any(Number), reservedCredits: expect.any(Number) }
        });
      } else {
        expect(response.json()).toMatchObject({
          items: expect.any(Array),
          pageInfo: { hasMore: expect.any(Boolean), limit: 50 },
          summary: { totalCount: expect.any(Number) }
        });
      }
      if (url === "/console/api/tasks") {
        expect(response.json().items[0]).toMatchObject({ taskId: "task-visible-123" });
        expect(response.json().items[0]).not.toHaveProperty("provider");
        expect(response.json().items[0]).not.toHaveProperty("providerTaskId");
      }
    }

    await store.updateAccount(client.account.id, { status: "suspended" });
    const createToken = await app.inject({
      method: "POST",
      url: "/console/api/api-tokens",
      headers: { cookie },
      payload: {
        name: "blocked token",
        modelAccessMode: "all",
        allowedAdapterKeys: [],
        allowedCapabilities: ["text", "video"],
        rateLimit: { rpm: 60, concurrency: 4 },
        budget: { perRequestCredits: 10, dailyCredits: 100, monthlyCredits: 1000 },
        ipAllowlist: [],
        expiresAt: null
      }
    });
    expect(createToken.statusCode).toBe(400);
    expect(createToken.json().error.code).toBe("account_inactive");

    const revokeToken = await app.inject({
      method: "DELETE",
      url: `/console/api/api-tokens/${client.token.id}`,
      headers: { cookie }
    });
    expect(revokeToken.statusCode).toBe(200);
    await app.close();
  });

  it("supports user lifecycle changes without removing the last active super admin", async () => {
    const { app, store } = await testServer();
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const cookie = String(login.headers["set-cookie"]);
    const adminId = login.json().user.id;
    const account = await store.createAccount({
      name: "User Test Account",
      type: "customer",
      status: "active",
      billingMode: "prepaid",
      metadata: {},
      initialCredits: 0
    });

    const createUser = await app.inject({
      method: "POST",
      url: "/admin/api/users",
      headers: { cookie },
      payload: {
        email: "member@example.com",
        name: "Member",
        password: "Member123!",
        role: "account_admin",
        accountId: account.id,
        status: "active"
      }
    });
    expect(createUser.statusCode).toBe(200);
    const userId = createUser.json().id;

    const updateUser = await app.inject({
      method: "PATCH",
      url: `/admin/api/users/${userId}`,
      headers: { cookie },
      payload: { name: "Updated Member", password: "Updated123!", status: "disabled" }
    });
    expect(updateUser.statusCode).toBe(200);
    expect(updateUser.json().name).toBe("Updated Member");
    expect(updateUser.json().status).toBe("disabled");

    const disableSelf = await app.inject({
      method: "PATCH",
      url: `/admin/api/users/${adminId}`,
      headers: { cookie },
      payload: { status: "disabled" }
    });
    expect(disableSelf.statusCode).toBe(400);
    expect(disableSelf.json().error.code).toBe("cannot_disable_self");
    await app.close();
  });

  it("limits operations admins to customer login accounts", async () => {
    const { app, store } = await testServer();
    const superLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const superCookie = String(superLogin.headers["set-cookie"]);
    const superAdminId = superLogin.json().user.id as string;

    const createOps = async (email: string, name: string) =>
      app.inject({
        method: "POST",
        url: "/admin/api/users",
        headers: { cookie: superCookie },
        payload: { email, name, password: "Operator123!", role: "ops_admin", accountId: null, status: "active" }
      });
    const firstOps = await createOps("operator@example.com", "Operator");
    const secondOps = await createOps("operator-two@example.com", "Operator Two");
    expect(firstOps.statusCode).toBe(200);
    expect(secondOps.statusCode).toBe(200);

    const opsLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "operator@example.com", password: "Operator123!" }
    });
    const opsCookie = String(opsLogin.headers["set-cookie"]);
    const account = await store.createAccount({
      name: "Operator Customer",
      type: "customer",
      status: "active",
      billingMode: "prepaid",
      metadata: {},
      initialCredits: 0
    });

    for (const role of ["super_admin", "ops_admin"] as const) {
      const forbiddenCreate = await app.inject({
        method: "POST",
        url: "/admin/api/users",
        headers: { cookie: opsCookie },
        payload: {
          email: `forbidden-${role}@example.com`,
          name: `Forbidden ${role}`,
          password: "Forbidden123!",
          role,
          accountId: null,
          status: "active"
        }
      });
      expect(forbiddenCreate.statusCode).toBe(403);
      expect(forbiddenCreate.json().error.code).toBe("ops_user_management_forbidden");
    }

    for (const userId of [superAdminId, secondOps.json().id as string]) {
      const forbiddenUpdate = await app.inject({
        method: "PATCH",
        url: `/admin/api/users/${userId}`,
        headers: { cookie: opsCookie },
        payload: { status: "disabled", role: "account_admin", accountId: account.id }
      });
      expect(forbiddenUpdate.statusCode).toBe(403);
      expect(forbiddenUpdate.json().error.code).toBe("ops_user_management_forbidden");
    }

    const customerUser = await app.inject({
      method: "POST",
      url: "/admin/api/users",
      headers: { cookie: opsCookie },
      payload: {
        email: "operator-customer@example.com",
        name: "Operator Customer Login",
        password: "Customer123!",
        role: "account_admin",
        accountId: account.id,
        status: "active"
      }
    });
    expect(customerUser.statusCode).toBe(200);

    const customerUpdate = await app.inject({
      method: "PATCH",
      url: `/admin/api/users/${customerUser.json().id}`,
      headers: { cookie: opsCookie },
      payload: { name: "Updated Customer Login", role: "account_admin", accountId: account.id }
    });
    expect(customerUpdate.statusCode).toBe(200);
    expect(customerUpdate.json().name).toBe("Updated Customer Login");

    const forbiddenPromotion = await app.inject({
      method: "PATCH",
      url: `/admin/api/users/${customerUser.json().id}`,
      headers: { cookie: opsCookie },
      payload: { role: "ops_admin" }
    });
    expect(forbiddenPromotion.statusCode).toBe(403);
    expect(forbiddenPromotion.json().error.code).toBe("ops_user_management_forbidden");

    const visibleUsers = await app.inject({ method: "GET", url: "/admin/api/users", headers: { cookie: opsCookie } });
    expect(visibleUsers.statusCode).toBe(200);
    expect(visibleUsers.json()).toHaveLength(1);
    expect(visibleUsers.json()[0]).toMatchObject({ id: customerUser.json().id, role: "account_admin" });
    expect((await store.getUser(superAdminId))?.status).toBe("active");
    expect((await store.getUser(secondOps.json().id))?.role).toBe("ops_admin");
    await app.close();
  });

  it("persists video asset-library rules and supports explicit unbinding", async () => {
    const { app, store } = await testServer();
    try {
      const provider = await store.createProvider({
        name: "Volcengine Asset Channel",
        slug: "volcengine-assets-admin-test",
        baseUrl: "https://ark.cn-beijing.volcengineapi.com/",
        authMode: "volcengine_ak",
        secretRef: `plain:${encodeVolcengineAccessKeyCredentials("AKID_ASSET_TEST", "SECRET_ASSET_TEST")}`,
        commonHeaders: {},
        commonQuery: {},
        config: {
          service: "ark",
          version: "2024-01-01",
          region: "cn-beijing",
          upstreamAccountKey: "test-volcengine-account", projectName: "default", requestConcurrency: 3
        },
        status: "available"
      });
      const library = await store.createAssetLibrary({
        name: "Video reference assets",
        projectKey: "video-reference-assets-admin-test",
        providerId: provider.id,
        upstreamProjectName: "default",
        enabled: true,
        description: "",
        upstreamGroupId: null,
        readiness: "pending",
        readinessError: null,
        lastCheckedAt: null
      });
      const login = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "admin@example.com", password: "ChangeMe123!" }
      });
      const cookie = String(login.headers["set-cookie"]);
      const referenceAssets = [
        { path: "$.content[*].image_url.url", assetType: "Image" },
        { path: "$.content[*].video_url.url", assetType: "Video" },
        { path: "$.content[*].audio_url.url", assetType: "Audio" }
      ];
      const inference = await store.createProvider({ ...provider, id: undefined, slug: "seedance-inference", authMode: "bearer", secretRef: "plain:test-inference-key" });
      const created = await app.inject({
        method: "POST",
        url: "/admin/api/models",
        headers: { cookie },
        payload: {
          modelKey: "video-asset-binding-admin-test",
          displayName: "Video Asset Binding Test",
          capability: "video",
          enabled: true,
          channel: {
            providerId: inference.id,
            assetLibraryId: library.id,
            upstreamModelKey: "seedance-upstream",
            endpoint: "/contents/generations/tasks",
            method: "POST",
            requestMapping: { referenceAssets },
            responseMapping: {},
            poll: {}
          }
        }
      });
      expect(created.statusCode).toBe(200);
      expect(created.json().channel).toMatchObject({
        assetLibraryId: library.id,
        upstreamModelKey: "seedance-upstream",
        requestMapping: { referenceAssets }
      });
      expect((await store.getModelAdapter("video-asset-binding-admin-test"))?.assetLibraryId).toBe(library.id);

      const unbound = await app.inject({
        method: "PATCH",
        url: "/admin/api/models/video-asset-binding-admin-test/channel",
        headers: { cookie },
        payload: { assetLibraryId: null }
      });
      expect(unbound.statusCode).toBe(200);
      expect(unbound.json().channel.assetLibraryId).toBeNull();
      expect((await store.getModelAdapter("video-asset-binding-admin-test"))?.assetLibraryId).toBeNull();
    } finally {
      await app.close();
    }
  });

  it("initializes asset libraries when they are created or enabled and exposes a retry action", async () => {
    const { app, store } = await testServer();
    try {
      const provider = await store.createProvider({
        name: "Generic Asset Provider",
        slug: "generic-assets-initialization-test",
        baseUrl: "https://assets.example.com/",
        authMode: "bearer",
        secretRef: "plain:test-secret",
        commonHeaders: {},
        commonQuery: {},
        config: {},
        status: "available"
      });
      const login = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "admin@example.com", password: "ChangeMe123!" }
      });
      const cookie = String(login.headers["set-cookie"]);

      const created = await app.inject({
        method: "POST",
        url: "/admin/api/asset-libraries",
        headers: { cookie },
        payload: {
          name: "Generic assets",
          projectKey: "generic-assets-initialization-test",
          providerId: provider.id,
          upstreamProjectName: "upstream-assets",
          enabled: true,
          description: ""
        }
      });
      expect(created.statusCode).toBe(200);
      expect(created.json()).toMatchObject({ readiness: "ready", readinessError: null, upstreamGroupId: null });
      expect(created.json().lastCheckedAt).toBeTruthy();
      const libraryId = created.json().id as string;

      const disabled = await app.inject({
        method: "PATCH",
        url: `/admin/api/asset-libraries/${libraryId}`,
        headers: { cookie },
        payload: { enabled: false }
      });
      expect(disabled.json()).toMatchObject({ enabled: false, readiness: "disabled" });

      const blockedRetry = await app.inject({
        method: "POST",
        url: `/admin/api/asset-libraries/${libraryId}/initialize`,
        headers: { cookie }
      });
      expect(blockedRetry.statusCode).toBe(409);
      expect(blockedRetry.json().error.code).toBe("asset_library_disabled");

      const enabled = await app.inject({
        method: "PATCH",
        url: `/admin/api/asset-libraries/${libraryId}`,
        headers: { cookie },
        payload: { enabled: true }
      });
      expect(enabled.json()).toMatchObject({ enabled: true, readiness: "ready", readinessError: null });

      const retried = await app.inject({
        method: "POST",
        url: `/admin/api/asset-libraries/${libraryId}/initialize`,
        headers: { cookie }
      });
      expect(retried.statusCode).toBe(200);
      expect(retried.json()).toMatchObject({ readiness: "ready", readinessError: null });
    } finally {
      await app.close();
    }
  });

  it("binds and initializes a Bearer asset library without hidden provider metadata", async () => {
    const upstream = await createRecordingUpstream();
    const { app, store } = await testServer();
    try {
      const provider = await store.createProvider({
        name: "Bearer Asset Provider",
        slug: "bearer-volcengine-assets-initialization-test",
        baseUrl: upstream.baseUrl,
        authMode: "bearer",
        secretRef: "plain:existing-bearer-token",
        commonHeaders: { "x-channel": "asset" },
        commonQuery: { tenant: "platform" },
        config: {},
        status: "available"
      });
      const library = await store.createAssetLibrary({
        name: "Bearer assets",
        projectKey: "bearer-volcengine-assets-initialization-test",
        providerId: provider.id,
        upstreamProjectName: "upstream-assets",
        enabled: true,
        description: "",
        upstreamGroupId: null,
        readiness: "pending",
        readinessError: null,
        lastCheckedAt: null
      });
      const login = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "admin@example.com", password: "ChangeMe123!" }
      });
      const cookie = String(login.headers["set-cookie"]);

      const bound = await app.inject({
        method: "POST",
        url: "/admin/api/models",
        headers: { cookie },
        payload: {
          modelKey: "bearer-asset-binding-without-metadata-test",
          displayName: "Bearer asset binding",
          capability: "video",
          enabled: true,
          channel: {
            providerId: provider.id,
            assetLibraryId: library.id,
            upstreamModelKey: "seedance-upstream",
            endpoint: "/contents/generations/tasks",
            method: "POST",
            requestMapping: {
              modelPath: "$.model",
              referenceAssets: [{ path: "$.content[*].image_url.url", assetType: "Image" }]
            },
            responseMapping: {},
            poll: {}
          }
        }
      });

      expect(bound.statusCode).toBe(200);
      expect(bound.json().channel).toMatchObject({ assetLibraryId: library.id });
      expect((await store.getProvider(provider.id))?.config).toEqual({});
      expect((await store.getProvider(provider.id))?.secretRef).toBe("plain:existing-bearer-token");
      expect(await store.getAssetLibrary(library.id)).toMatchObject({
        readiness: "ready",
        readinessError: null,
        upstreamGroupId: "asset-group-created"
      });
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]).toMatchObject({
        authorization: "Bearer existing-bearer-token",
        channelHeader: "asset",
        body: { ProjectName: "upstream-assets" }
      });
      expect(new URL(`http://upstream.test${upstream.requests[0]?.url}`).searchParams.get("tenant")).toBe("platform");
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("allows exactly one login account per customer", async () => {
    const { app, store } = await testServer();
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const cookie = String(login.headers["set-cookie"]);
    const firstAccount = await store.createAccount({
      name: "Single Login Customer",
      type: "customer",
      status: "active",
      billingMode: "prepaid",
      metadata: {},
      initialCredits: 0
    });
    const secondAccount = await store.createAccount({
      name: "Another Customer",
      type: "customer",
      status: "active",
      billingMode: "prepaid",
      metadata: {},
      initialCredits: 0
    });

    const firstLogin = await app.inject({
      method: "POST",
      url: "/admin/api/users",
      headers: { cookie },
      payload: {
        email: "single-login@example.com",
        name: "Single Login",
        password: "SingleLogin123!",
        role: "account_admin",
        accountId: firstAccount.id,
        status: "active"
      }
    });
    expect(firstLogin.statusCode).toBe(200);
    const firstUserId = firstLogin.json().id;

    const duplicateLogin = await app.inject({
      method: "POST",
      url: "/admin/api/users",
      headers: { cookie },
      payload: {
        email: "duplicate-login@example.com",
        name: "Duplicate Login",
        password: "Duplicate123!",
        role: "account_admin",
        accountId: firstAccount.id,
        status: "active"
      }
    });
    expect(duplicateLogin.statusCode).toBe(409);
    expect(duplicateLogin.json().error.code).toBe("customer_login_exists");

    const editedLogin = await app.inject({
      method: "PATCH",
      url: `/admin/api/users/${firstUserId}`,
      headers: { cookie },
      payload: { name: "Updated Single Login", status: "disabled" }
    });
    expect(editedLogin.statusCode).toBe(200);
    expect(editedLogin.json().name).toBe("Updated Single Login");
    expect(editedLogin.json().status).toBe("disabled");

    const duplicateAfterDisable = await app.inject({
      method: "POST",
      url: "/admin/api/users",
      headers: { cookie },
      payload: {
        email: "replacement-login@example.com",
        name: "Replacement Login",
        password: "Replacement123!",
        role: "account_admin",
        accountId: firstAccount.id,
        status: "active"
      }
    });
    expect(duplicateAfterDisable.statusCode).toBe(409);
    expect(duplicateAfterDisable.json().error.code).toBe("customer_login_exists");

    const otherCustomerLogin = await app.inject({
      method: "POST",
      url: "/admin/api/users",
      headers: { cookie },
      payload: {
        email: "other-customer@example.com",
        name: "Other Customer Login",
        password: "OtherCustomer123!",
        role: "account_admin",
        accountId: secondAccount.id,
        status: "active"
      }
    });
    expect(otherCustomerLogin.statusCode).toBe(200);
    await app.close();
  });

  it("lets admins reset a customer login password and invalidates existing sessions", async () => {
    const { app, store } = await testServer();
    const account = await store.createAccount({
      name: "Password Reset Customer",
      type: "customer",
      status: "active",
      billingMode: "prepaid",
      metadata: {},
      initialCredits: 0
    });
    const customerUser = await store.createUser({
      email: "password-reset@example.com",
      name: "Password Reset Admin",
      password: "Original123!",
      role: "account_admin",
      accountId: account.id,
      status: "active"
    });
    const customerLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: customerUser.email, password: "Original123!" }
    });
    expect(customerLogin.statusCode).toBe(200);
    const customerCookie = String(customerLogin.headers["set-cookie"]);

    const adminLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const adminCookie = String(adminLogin.headers["set-cookie"]);
    const reset = await app.inject({
      method: "POST",
      url: `/admin/api/accounts/${account.id}/users/${customerUser.id}/reset-password`,
      headers: { cookie: adminCookie },
      payload: { password: "Changed123!" }
    });
    expect(reset.statusCode).toBe(200);

    const existingSession = await app.inject({
      method: "GET",
      url: "/console/api/overview",
      headers: { cookie: customerCookie }
    });
    expect(existingSession.statusCode).toBe(401);

    const oldPassword = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: customerUser.email, password: "Original123!" }
    });
    expect(oldPassword.statusCode).toBe(401);
    const newPassword = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: customerUser.email, password: "Changed123!" }
    });
    expect(newPassword.statusCode).toBe(200);
    await app.close();
  });

  it("lets signed-in users change their own password and refreshes only the current session", async () => {
    const { app, store } = await testServer();
    const account = await store.createAccount({
      name: "Self Service Password Customer",
      type: "customer",
      status: "active",
      billingMode: "prepaid",
      metadata: {},
      initialCredits: 0
    });
    const user = await store.createUser({
      email: "self-password@example.com",
      name: "Self Password Admin",
      password: "Original123!",
      role: "account_admin",
      accountId: account.id,
      status: "active"
    });
    const firstLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: user.email, password: "Original123!" }
    });
    const secondLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: user.email, password: "Original123!" }
    });
    const firstCookie = String(firstLogin.headers["set-cookie"]);
    const secondCookie = String(secondLogin.headers["set-cookie"]);

    const wrongCurrent = await app.inject({
      method: "POST",
      url: "/auth/change-password",
      headers: { cookie: firstCookie },
      payload: { currentPassword: "Wrong123!", newPassword: "Changed123!" }
    });
    expect(wrongCurrent.statusCode).toBe(400);
    expect(wrongCurrent.json().error.code).toBe("current_password_invalid");

    const changed = await app.inject({
      method: "POST",
      url: "/auth/change-password",
      headers: { cookie: firstCookie },
      payload: { currentPassword: "Original123!", newPassword: "Changed123!" }
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ ok: true, user: { email: user.email } });
    const refreshedCookie = String(changed.headers["set-cookie"]);
    expect(refreshedCookie).toContain("gw_session=");

    for (const staleCookie of [firstCookie, secondCookie]) {
      const staleSession = await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: staleCookie } });
      expect(staleSession.statusCode).toBe(401);
    }
    const currentSession = await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: refreshedCookie } });
    expect(currentSession.statusCode).toBe(200);

    const oldPassword = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: user.email, password: "Original123!" }
    });
    expect(oldPassword.statusCode).toBe(401);
    const newPassword = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: user.email, password: "Changed123!" }
    });
    expect(newPassword.statusCode).toBe(200);

    const reused = await app.inject({
      method: "POST",
      url: "/auth/change-password",
      headers: { cookie: refreshedCookie },
      payload: { currentPassword: "Changed123!", newPassword: "Changed123!" }
    });
    expect(reused.statusCode).toBe(400);
    expect(reused.json().error.code).toBe("password_reuse_not_allowed");
    await app.close();
  });

  it("lists only text and video models allowed by the token", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const response = await app.inject({
      method: "GET",
      url: "/v1/models?capability=video",
      headers: { authorization: `Bearer ${client.token.token}` }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.map((item: { id: string }) => item.id)).toEqual(["video-model"]);
    expect(response.json().data[0].metadata.protocol).toBe("video-task");
    await app.close();
  });

  it("lets an all-model token discover newly added priced models without rotating the secret", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const updateToken = await app.inject({
      method: "PATCH",
      url: `/admin/api/accounts/${client.account.id}/api-tokens/${client.token.id}`,
      headers: { cookie: String(login.headers["set-cookie"]) },
      payload: {
        name: client.token.name,
        modelAccessMode: "all",
        allowedAdapterKeys: [],
        rateLimit: client.token.rateLimit,
        budget: client.token.budget,
        ipAllowlist: []
      }
    });
    expect(updateToken.statusCode).toBe(200);
    expect(updateToken.json().modelAccessMode).toBe("all");

    const provider = (await store.listProviders())[0];
    await store.createModelAdapter({
      providerId: provider.id,
      adapterKey: "new-text-model",
      modelKey: "upstream-new-text-model",
      displayName: "New Text Model",
      capability: "text",
      enabled: true,
      endpoint: "/v1/messages",
      method: "POST",
      parameterSchema: {},
      requestMapping: { strategy: "anthropic-messages", modelPath: "$.model" },
      responseMapping: {},
      poll: {},
      streaming: {},
      rateLimit: {},
      fallback: {}
    });
    await store.createPricingRule({
      model: "new-text-model",
      capability: "text",
      pricingMode: "token",
      inputCreditsPerMillionTokens: 1,
      outputCreditsPerMillionTokens: 4,
      status: "active"
    });

    const response = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${client.token.token}` }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.map((item: { id: string }) => item.id)).toContain("new-text-model");
    await app.close();
  });

  it("edits and permanently deletes pricing rules", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const rule = (await store.listPricingRules()).find((item) => item.model === "gpt-4o-proxy")!;
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const cookie = String(login.headers["set-cookie"]);
    const updated = await app.inject({
      method: "PATCH",
      url: `/admin/api/pricing-rules/${rule.id}`,
      headers: { cookie },
      payload: {
        inputCreditsPerMillionTokens: 2,
        outputCreditsPerMillionTokens: 6,
        // Text pricing has no request-parameter multiplier dimension.
        settingMultipliers: { "$.temperature": { high: 2 } }
      }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().inputCreditsPerMillionTokens).toBe(2);
    expect(updated.json().outputCreditsPerMillionTokens).toBe(6);
    expect(updated.json().settingMultipliers).toEqual({});

    const deleted = await app.inject({
      method: "DELETE",
      url: `/admin/api/pricing-rules/${rule.id}`,
      headers: { cookie }
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().deleted).toBe(true);
    expect(await store.getPricingRule(rule.id)).toBeNull();

    const models = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${client.token.token}` }
    });
    expect(models.json().data.map((item: { id: string }) => item.id)).not.toContain("gpt-4o-proxy");
    await app.close();
  });

  it("rotates and revokes API keys from both admin and customer consoles", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    await store.createUser({
      email: "key-owner@example.com",
      name: "Key Owner",
      password: "KeyOwner123!",
      role: "account_admin",
      accountId: client.account.id,
      status: "active"
    });

    const adminLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const adminRotate = await app.inject({
      method: "POST",
      url: `/admin/api/accounts/${client.account.id}/api-tokens/${client.token.id}/rotate`,
      headers: { cookie: String(adminLogin.headers["set-cookie"]) }
    });
    expect(adminRotate.statusCode).toBe(200);
    expect(adminRotate.json().token).toMatch(/^sk-gw-/);
    expect(adminRotate.json().tokenHash).toBeUndefined();
    const adminRotatedSecret = adminRotate.json().token as string;

    const oldSecretCall = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${client.token.token}` }
    });
    expect(oldSecretCall.statusCode).toBe(401);
    const adminRotatedCall = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${adminRotatedSecret}` }
    });
    expect(adminRotatedCall.statusCode).toBe(200);

    const customerLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "key-owner@example.com", password: "KeyOwner123!" }
    });
    const customerRotate = await app.inject({
      method: "POST",
      url: `/console/api/api-tokens/${client.token.id}/rotate`,
      headers: { cookie: String(customerLogin.headers["set-cookie"]) }
    });
    expect(customerRotate.statusCode).toBe(200);
    expect(customerRotate.json().token).toMatch(/^sk-gw-/);
    expect(customerRotate.json().tokenHash).toBeUndefined();
    const customerRotatedSecret = customerRotate.json().token as string;

    const replacedSecretCall = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${adminRotatedSecret}` }
    });
    expect(replacedSecretCall.statusCode).toBe(401);
    const customerRotatedCall = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${customerRotatedSecret}` }
    });
    expect(customerRotatedCall.statusCode).toBe(200);

    const revoke = await app.inject({
      method: "DELETE",
      url: `/console/api/api-tokens/${client.token.id}`,
      headers: { cookie: String(customerLogin.headers["set-cookie"]) }
    });
    expect(revoke.statusCode).toBe(200);
    const revokedSecretCall = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${customerRotatedSecret}` }
    });
    expect(revokedSecretCall.statusCode).toBe(401);
    await app.close();
  });

  it("keeps legacy image records unavailable to public callers", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const provider = (await store.listProviders())[0];
    await store.createModelAdapter({
      providerId: provider.id,
      adapterKey: "legacy-image",
      modelKey: "upstream-image",
      displayName: "Legacy Image",
      capability: "image",
      enabled: true,
      endpoint: "/images/generations",
      method: "POST",
      parameterSchema: {},
      requestMapping: { modelPath: "$.model" },
      responseMapping: {},
      poll: {},
      streaming: {},
      rateLimit: {},
      fallback: {}
    });
    await store.createPricingRule({ model: "legacy-image", capability: "image", pricingMode: "unit", billingUnit: "image", unitCredits: 1, status: "active" });
    await store.updateApiToken(client.token.id, {
      allowedAdapterKeys: [...client.token.allowedAdapterKeys, "legacy-image"],
      allowedCapabilities: [...client.token.allowedCapabilities, "image"]
    });

    const models = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${client.token.token}` }
    });
    expect(models.json().data.map((item: { id: string }) => item.id)).not.toContain("legacy-image");
    const call = await app.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: { model: "legacy-image", prompt: "hidden" }
    });
    expect(call.statusCode).toBe(404);
    await app.close();
  });

  it("does not list enabled models until active pricing exists", async () => {
    const { app, store } = await testServer();
    const provider = await store.createProvider({
      name: "Unpriced Provider",
      slug: "unpriced",
      baseUrl: "http://fake-provider.local",
      authMode: "none",
      secretRef: "",
      commonHeaders: {},
      commonQuery: {},
      status: "available"
    });
    await store.createModelAdapter({
      providerId: provider.id,
      adapterKey: "unpriced-text",
      modelKey: "fake-unpriced",
      displayName: "Unpriced Text",
      capability: "text",
      enabled: true,
      endpoint: "/v1/chat/completions",
      method: "POST",
      parameterSchema: {},
      requestMapping: { strategy: "test-echo" },
      responseMapping: {},
      poll: {},
      streaming: { mode: "pseudo" },
      rateLimit: {},
      fallback: {}
    });
    const client = await createClient(store);
    await store.updateApiToken(client.token.id, { allowedAdapterKeys: [...client.token.allowedAdapterKeys, "unpriced-text"] });

    const response = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${client.token.token}` }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.map((item: { id: string }) => item.id)).not.toContain("unpriced-text");
    await app.close();
  });

  it("keeps platform model ids unique and routes equal upstream model ids through their fixed channels", async () => {
    const upstreamA = await createRecordingUpstream();
    const upstreamB = await createRecordingUpstream();
    const { app, store } = await testServer();
    try {
      const providerA = await store.createProvider({
        name: "Claude Official",
        slug: "claude-official",
        baseUrl: upstreamA.baseUrl,
        authMode: "bearer",
        secretRef: "plain:official-secret",
        commonHeaders: { "x-channel": "official" },
        commonQuery: {},
        status: "available"
      });
      const providerB = await store.createProvider({
        name: "Claude Channel B",
        slug: "claude-channel-b",
        baseUrl: upstreamB.baseUrl,
        authMode: "bearer",
        secretRef: "plain:channel-b-secret",
        commonHeaders: { "x-channel": "channel-b" },
        commonQuery: {},
        status: "available"
      });
      const login = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "admin@example.com", password: "ChangeMe123!" }
      });
      const adminCookie = String(login.headers["set-cookie"]);
      const duplicateChannel = await app.inject({
        method: "POST",
        url: "/admin/api/providers",
        headers: { cookie: adminCookie },
        payload: {
          name: "Duplicate Claude Official",
          slug: "claude-official",
          baseUrl: "https://duplicate.invalid",
          authMode: "none",
          status: "available"
        }
      });
      expect(duplicateChannel.statusCode).toBe(409);
      expect(duplicateChannel.json().error.code).toBe("provider_slug_exists");
      const createPlatformModel = (modelKey: string, providerId: string) =>
        app.inject({
          method: "POST",
          url: "/admin/api/models",
          headers: { cookie: adminCookie },
          payload: {
            modelKey,
            displayName: modelKey,
            capability: "text",
            enabled: true,
            channel: {
              providerId,
              upstreamModelKey: "claude-sonnet-4",
              requestMapping: { strategy: "anthropic-messages", modelPath: "$.model" },
              responseMapping: {},
              poll: {}
            }
          }
        });

      expect((await createPlatformModel("claude-sonnet-official", providerA.id)).statusCode).toBe(200);
      expect((await createPlatformModel("claude-sonnet-channel-b", providerB.id)).statusCode).toBe(200);
      const duplicate = await createPlatformModel("claude-sonnet-official", providerB.id);
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error.code).toBe("model_id_exists");

      const catalog = await app.inject({ method: "GET", url: "/admin/api/model-catalog", headers: { cookie: adminCookie } });
      const catalogByKey = new Map(catalog.json().map((item: { modelKey: string }) => [item.modelKey, item]));
      expect(catalogByKey.get("claude-sonnet-official")).toMatchObject({
        upstreamModelKey: "claude-sonnet-4",
        provider: { id: providerA.id }
      });
      expect(catalogByKey.get("claude-sonnet-channel-b")).toMatchObject({
        upstreamModelKey: "claude-sonnet-4",
        provider: { id: providerB.id }
      });

      for (const model of ["claude-sonnet-official", "claude-sonnet-channel-b"]) {
        await store.createPricingRule({
          model,
          capability: "text",
          pricingMode: "token",
          inputCreditsPerMillionTokens: 1,
          outputCreditsPerMillionTokens: 4,
          minimumCredits: 0.001,
          status: "active"
        });
      }
      const account = await store.createAccount({ name: "Fixed Route Account", status: "active", initialCredits: 100 });
      const token = await store.createApiToken(account.id, {
        name: "Fixed Route Token",
        scopes: Object.values(SCOPES),
        allowedAdapterKeys: ["claude-sonnet-official", "claude-sonnet-channel-b"],
        allowedCapabilities: ["text"],
        rateLimit: { rpm: 60, concurrency: 4 },
        budget: { perRequestCredits: 10, dailyCredits: 100, monthlyCredits: 1000 },
        ipAllowlist: []
      });
      const callModel = (model: string, marker: string) =>
        app.inject({
          method: "POST",
          url: "/v1/messages",
          headers: { authorization: `Bearer ${token.token}` },
          payload: { model, messages: [{ role: "user", content: marker }], max_tokens: 32 }
        });

      const officialResponse = await callModel("claude-sonnet-official", "official-request");
      const channelBResponse = await callModel("claude-sonnet-channel-b", "channel-b-request");
      expect(officialResponse.statusCode).toBe(200);
      expect(channelBResponse.statusCode).toBe(200);
      expect(officialResponse.json().received.model).toBe("claude-sonnet-4");
      expect(channelBResponse.json().received.model).toBe("claude-sonnet-4");
      expect(upstreamA.requests).toHaveLength(1);
      expect(upstreamB.requests).toHaveLength(1);
      expect(upstreamA.requests[0]).toMatchObject({
        url: "/upstream-root/v1/messages",
        authorization: "Bearer official-secret",
        channelHeader: "official"
      });
      expect(upstreamB.requests[0]).toMatchObject({
        url: "/upstream-root/v1/messages",
        authorization: "Bearer channel-b-secret",
        channelHeader: "channel-b"
      });

      const tasks = await store.listTasks(account.id);
      expect(tasks.map((task) => [task.model, task.modelAdapterKey, task.requestPayload.model])).toEqual(
        expect.arrayContaining([
          ["claude-sonnet-official", "claude-sonnet-official", "claude-sonnet-4"],
          ["claude-sonnet-channel-b", "claude-sonnet-channel-b", "claude-sonnet-4"]
        ])
      );
      const loggedModels = (await store.listRequestLogs(account.id)).map((log) => log.model);
      expect(loggedModels).toEqual(expect.arrayContaining(["claude-sonnet-official", "claude-sonnet-channel-b"]));

      const disableChannel = await app.inject({
        method: "DELETE",
        url: `/admin/api/providers/${providerA.id}`,
        headers: { cookie: adminCookie }
      });
      expect(disableChannel.statusCode).toBe(200);
      expect(disableChannel.json().status).toBe("disabled");
      expect((await store.getProvider(providerA.id))?.status).toBe("disabled");
      expect(await store.getModel("claude-sonnet-official")).toBeTruthy();
      expect((await store.getModelAdapter("claude-sonnet-official"))?.providerId).toBe(providerA.id);
    } finally {
      await app.close();
      await upstreamA.close();
      await upstreamB.close();
    }
  });

  it("persists OpenAI protocol metadata and forwards official paths without fixed model endpoints", async () => {
    const upstream = await createRecordingUpstream();
    const { app, store } = await testServer();
    try {
      const login = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "admin@example.com", password: "ChangeMe123!" }
      });
      const adminCookie = String(login.headers["set-cookie"]);
      const upstreamOrigin = new URL(upstream.baseUrl).origin;
      const createProvider = (name: string, slug: string, baseUrl: string, apiKey: string) =>
        app.inject({
          method: "POST",
          url: "/admin/api/providers",
          headers: { cookie: adminCookie },
          payload: { name, slug, baseUrl, apiKey, authMode: "bearer", status: "available" }
        });
      const responsesProvider = await createProvider("OpenAI Responses", "openai-responses-test", upstreamOrigin, "responses-secret");
      const chatProvider = await createProvider("OpenAI Chat", "openai-chat-test", `${upstreamOrigin}/openai/v1`, "chat-secret");
      expect(responsesProvider.statusCode).toBe(200);
      expect(chatProvider.statusCode).toBe(200);

      const createTextModel = (modelKey: string, providerId: string, upstreamModelKey: string, strategy: string) =>
        app.inject({
          method: "POST",
          url: "/admin/api/models",
          headers: { cookie: adminCookie },
          payload: {
            modelKey,
            displayName: modelKey,
            capability: "text",
            enabled: true,
            channel: {
              providerId,
              upstreamModelKey,
              requestMapping: { strategy, modelPath: "$.model" }
            }
          }
        });
      const responsesModel = await createTextModel(
        "openai-responses-platform",
        responsesProvider.json().id,
        "gpt-responses-upstream",
        "openai-responses"
      );
      const chatModel = await createTextModel(
        "openai-chat-platform",
        chatProvider.json().id,
        "gpt-chat-upstream",
        "openai-responses"
      );
      expect(responsesModel.statusCode).toBe(200);
      expect(responsesModel.json().channel.endpoint).toBe("/");
      expect(chatModel.statusCode).toBe(200);

      const updateChatProtocol = await app.inject({
        method: "PATCH",
        url: "/admin/api/models/openai-chat-platform/channel",
        headers: { cookie: adminCookie },
        payload: { requestMapping: { strategy: "openai-chat-compatible", modelPath: "$.model" } }
      });
      expect(updateChatProtocol.statusCode).toBe(200);
      expect(updateChatProtocol.json().channel).toMatchObject({
        endpoint: "/",
        requestMapping: { strategy: "openai-chat-compatible", modelPath: "$.model" }
      });
      expect((await store.getModelAdapter("openai-chat-platform"))?.endpoint).toBe("/");

      for (const model of ["openai-responses-platform", "openai-chat-platform"]) {
        await store.createPricingRule({
          model,
          capability: "text",
          pricingMode: "token",
          inputCreditsPerMillionTokens: 1,
          outputCreditsPerMillionTokens: 4,
          minimumCredits: 0.001,
          status: "active"
        });
      }
      const account = await store.createAccount({ name: "OpenAI Protocol Account", status: "active", initialCredits: 100 });
      const token = await store.createApiToken(account.id, {
        name: "OpenAI Protocol Token",
        scopes: Object.values(SCOPES),
        allowedAdapterKeys: ["openai-responses-platform", "openai-chat-platform"],
        allowedCapabilities: ["text"],
        rateLimit: { rpm: 60, concurrency: 4 },
        budget: { perRequestCredits: 10, dailyCredits: 100, monthlyCredits: 1000 },
        ipAllowlist: []
      });

      const responsesCall = await app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { authorization: `Bearer ${token.token}` },
        payload: { model: "openai-responses-platform", input: "responses request" }
      });
      const chatCall = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${token.token}` },
        payload: { model: "openai-chat-platform", messages: [{ role: "user", content: "chat request" }] }
      });
      expect(responsesCall.statusCode).toBe(200);
      expect(chatCall.statusCode).toBe(200);
      expect(upstream.requests).toHaveLength(2);
      expect(upstream.requests[0]).toMatchObject({
        url: "/v1/responses",
        authorization: "Bearer responses-secret",
        body: { model: "gpt-responses-upstream", input: "responses request" }
      });
      expect(upstream.requests[1]).toMatchObject({
        url: "/openai/v1/chat/completions",
        authorization: "Bearer chat-secret",
        body: { model: "gpt-chat-upstream", messages: [{ role: "user", content: "chat request" }] }
      });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("serves OpenAI-compatible chat completions", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {
        model: "gpt-4o-proxy",
        messages: [{ role: "user", content: "ping" }]
      }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.content).toContain("ping");
    expect(response.json().usage).toEqual({ prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 });
    expect(response.json().usage_source).toBeUndefined();
    await app.close();
  });

  it("applies the customer group multiplier to model prices, budgets, reserves and captures", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const group = await store.createCustomerGroup({
      name: "API Discount",
      billingMultiplier: 0.8,
      status: "active",
      description: "API billing test"
    });
    await store.updateAccount(client.account.id, { billingGroupId: group.id });
    await store.updateApiToken(client.token.id, {
      budget: { ...client.token.budget, perRequestCredits: 0.00085 }
    });

    const models = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${client.token.token}` }
    });
    expect(models.statusCode).toBe(200);
    const pricedModel = models.json().data.find((model: { id: string }) => model.id === "gpt-4o-proxy");
    expect(pricedModel.metadata.billing_group_multiplier).toBe(0.8);
    expect(pricedModel.metadata.pricing.minimum_credits).toBe(0.0008);

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {
        model: "gpt-4o-proxy",
        messages: [{ role: "user", content: "discounted request" }],
        max_tokens: 1
      }
    });
    expect(response.statusCode).toBe(200);
    const task = (await store.listTasks(client.account.id)).find((item) => item.apiTokenId === client.token.id && item.taskType === "text")!;
    expect(task.billingGroupId).toBe(group.id);
    expect(task.billingMultiplier).toBe(0.8);
    expect(task.estimatedCredits).toBe(0.0008);
    expect(task.capturedCredits).toBe(0.0008);
    const requestLog = (await store.getRequestLog(task.apiRequestId!))!;
    expect(requestLog.billingGroupId).toBe(group.id);
    expect(requestLog.billingMultiplier).toBe(0.8);
    expect(requestLog.capturedCredits).toBe(0.0008);
    expect((await store.getCreditAccount(client.account.id))?.balanceCredits).toBe(999.9992);
    await app.close();
  });

  it("serves OpenAI Responses-compatible path", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const response = await app.inject({
      method: "POST",
      url: "/v1/responses",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {
        model: "gpt-4o-proxy",
        input: "hello",
        max_output_tokens: 32
      }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().object).toBe("response");
    expect(response.json().model).toBe("fake-gpt-4o");
    await app.close();
  });

  it("accepts arbitrary provider parameters except gateway-owned keys", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    await store.updateModelAdapter("gpt-4o-proxy", { parameterSchema: { allowedParams: ["reasoning_effort"] } });

    const allowed = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {
        model: "gpt-4o-proxy",
        messages: [{ role: "user", content: "ping" }],
        settings: { reasoning_effort: "low" }
      }
    });
    expect(allowed.statusCode).toBe(200);

    const arbitrary = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {
        model: "gpt-4o-proxy",
        messages: [{ role: "user", content: "ping" }],
        extra_body: { unknown_provider_knob: true },
        vendor_mode: "fast"
      }
    });
    expect(arbitrary.statusCode).toBe(200);

    await app.close();
  });

  it("forwards video task query paths on demand and captures model pricing", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    await store.updateModelAdapter("video-model", {
      endpoint: "/vendor/video/tasks",
      requestMapping: { strategy: "test-echo", modelPath: "$.req_key" },
      responseMapping: { taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" },
      poll: { endpoint: "/vendor/video/tasks/{taskId}", method: "GET", taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" }
    });
    const createResponse = await app.inject({
      method: "POST",
      url: "/v1/videos/generations",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {
        model: "video-model",
        prompt: "product video",
        duration: 5
      }
    });
    expect(createResponse.statusCode).toBe(200);
    const providerTaskId = createResponse.json().id;
    const task = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === providerTaskId);
    expect(task?.requestPayload.req_key).toBe("fake-video");
    expect(task?.requestPayload.model).toBeUndefined();
    expect(createResponse.json().request.req_key).toBe("fake-video");
    const readResponse = await app.inject({
      method: "GET",
      url: `/v1/tasks/${providerTaskId}`,
      headers: { authorization: `Bearer ${client.token.token}` }
    });
    expect(readResponse.statusCode).toBe(200);
    expect(readResponse.json().status).toBe("completed");
    expect((await store.getTask(task!.id))?.billingStatus).toBe("captured");
    await app.close();
  });

  it("marks a video task failed when the query response contains a structured provider error", async () => {
    const providerError = {
      error: {
        code: "NotFound",
        message: "Task not found",
        type: "InvalidRequestError"
      }
    };
    const upstream = await createRecordingUpstream({ queryError: { statusCode: 404, body: providerError } });
    const { app, store } = await testServer();
    try {
      const client = await createClient(store);
      const adapter = await store.getModelAdapter("video-model");
      const provider = await store.getProvider(adapter!.providerId);
      await store.updateProvider(provider!.id, {
        slug: "video-query-error",
        baseUrl: upstream.baseUrl,
        authMode: "bearer",
        secretRef: "plain:video-query-secret",
        status: "available"
      });
      await store.updateModelAdapter("video-model", {
        endpoint: "/video/tasks",
        responseMapping: { taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" },
        poll: { endpoint: "/video/tasks/{taskId}", method: "GET", statusPath: "$.status", outputPath: "$.data" }
      });

      const created = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "video-model", prompt: "missing upstream task", duration: 5 }
      });
      expect(created.statusCode).toBe(201);
      const task = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === "real-video-task")!;
      expect(task).toMatchObject({ status: "processing", billingStatus: "reserved" });

      const queried = await app.inject({
        method: "GET",
        url: `/v1/tasks/${task.providerTaskId}`,
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(queried.statusCode).toBe(404);
      expect(queried.json()).toEqual(providerError);

      const failedTask = await store.getTask(task.id);
      expect(failedTask).toMatchObject({
        status: "failed",
        responsePayload: providerError,
        outputs: [],
        errorCode: "NotFound",
        errorMessage: "Task not found",
        billingStatus: "released"
      });
      expect(failedTask?.failureRecords).toEqual([expect.objectContaining({ stage: "generation_query", source: "upstream", code: "NotFound", message: "Task not found", httpStatus: 404, upstreamRequestId: "recorded-upstream-request", response: providerError })]);
      expect(failedTask?.finishedAt).toBeTruthy();
      const requestLog = await store.getRequestLog(task.apiRequestId!);
      expect(requestLog).toMatchObject({ status: "failed", statusCode: 404, errorCode: "NotFound", errorMessage: "Task not found" });
      expect(requestLog?.failureRecords).toEqual(failedTask?.failureRecords);
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 1000, reservedCredits: 0 });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("keeps a video task processing when an upstream task query is rate limited", async () => {
    const rateLimitedBody = {
      error: {
        code: "rate_limited",
        type: "upstream_error",
        message: "too many requests"
      }
    };
    const upstream = await createRecordingUpstream({ queryError: { statusCode: 429, body: rateLimitedBody } });
    const { app, store } = await testServer();
    try {
      const client = await createClient(store);
      const adapter = await store.getModelAdapter("video-model");
      const provider = await store.getProvider(adapter!.providerId);
      await store.updateProvider(provider!.id, {
        slug: "video-query-rate-limited",
        baseUrl: upstream.baseUrl,
        authMode: "bearer",
        secretRef: "plain:video-query-rate-limit-secret",
        status: "available"
      });
      await store.updateModelAdapter("video-model", {
        endpoint: "/video/tasks",
        responseMapping: { taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" },
        poll: { endpoint: "/video/tasks/{taskId}", method: "GET", statusPath: "$.status", outputPath: "$.data" }
      });

      const created = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "video-model", prompt: "wait through provider throttling", duration: 5 }
      });
      expect(created.statusCode).toBe(201);
      const task = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === "real-video-task")!;

      const queried = await app.inject({
        method: "GET",
        url: "/v1/tasks/real-video-task",
        headers: { authorization: `Bearer ${client.token.token}` }
      });

      expect(queried.statusCode).toBe(429);
      expect(queried.json()).toEqual(rateLimitedBody);
      expect(await store.getTask(task.id)).toMatchObject({
        status: "processing",
        errorCode: "rate_limited",
        errorMessage: "too many requests",
        billingStatus: "reserved",
        finishedAt: null
      });
      expect((await store.getCreditAccount(client.account.id))?.reservedCredits).toBe(task.estimatedCredits);
      expect(await store.getRequestLog(task.apiRequestId!)).toMatchObject({
        status: "processing",
        statusCode: 429,
        errorCode: "rate_limited",
        errorMessage: "too many requests"
      });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("marks a video task failed when a successful create response contains a structured provider error", async () => {
    const providerError = {
      error: {
        code: "NotFound",
        message: "Task not found",
        type: "InvalidRequestError"
      }
    };
    const upstream = await createRecordingUpstream({ createError: { statusCode: 200, body: providerError } });
    const { app, store } = await testServer();
    try {
      const client = await createClient(store);
      const adapter = await store.getModelAdapter("video-model");
      const provider = await store.getProvider(adapter!.providerId);
      await store.updateProvider(provider!.id, {
        slug: "video-create-error",
        baseUrl: upstream.baseUrl,
        authMode: "bearer",
        secretRef: "plain:video-create-secret",
        status: "available"
      });
      await store.updateModelAdapter("video-model", {
        endpoint: "/video/tasks",
        responseMapping: { taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" }
      });

      const created = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "video-model", prompt: "provider returns an error", duration: 5 }
      });
      expect(created.statusCode).toBe(200);
      expect(created.json()).toEqual(providerError);

      const task = (await store.listTasks(client.account.id)).find((item) => item.model === "video-model")!;
      expect(task).toMatchObject({
        status: "failed",
        responsePayload: providerError,
        outputs: [],
        errorCode: "NotFound",
        errorMessage: "Task not found",
        billingStatus: "released"
      });
      expect(task.finishedAt).toBeTruthy();
      expect(task.failureRecords).toEqual([expect.objectContaining({ stage: "generation_create", source: "upstream", code: "NotFound", httpStatus: 200, upstreamRequestId: "recorded-upstream-request", response: providerError })]);
      expect((await store.getRequestLog(task.apiRequestId!))?.failureRecords).toEqual(task.failureRecords);
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 1000, reservedCredits: 0 });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("lets operations and super admins poll all processing image and video tasks once", async () => {
    const upstream = await createRecordingUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createClient(store);
      const textAdapter = await store.getModelAdapter("gpt-4o-proxy");
      const provider = await store.getProvider(textAdapter!.providerId);
      await store.updateProvider(provider!.id, {
        slug: "admin-media-poll",
        baseUrl: upstream.baseUrl,
        authMode: "bearer",
        secretRef: "plain:admin-poll-secret",
        config: { requestConcurrency: 1 },
        status: "available"
      });
      await store.updateModelAdapter("video-model", {
        endpoint: "/video/tasks",
        responseMapping: { taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" },
        poll: { endpoint: "/video/tasks/{taskId}", method: "GET", statusPath: "$.status", outputPath: "$.data" }
      });
      const imageAdapter = await store.createModelAdapter({
        providerId: provider!.id,
        adapterKey: "admin-image-model",
        modelKey: "upstream-image-model",
        displayName: "Admin Image Model",
        capability: "image",
        enabled: true,
        endpoint: "/images/generations",
        method: "POST",
        parameterSchema: { maxOutputImages: 1 },
        requestMapping: { strategy: "openai-images-async", modelPath: "$.model" },
        responseMapping: { taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" },
        poll: {
          endpoint: "/images/{taskId}",
          method: "GET",
          statusPath: "$.status",
          outputPath: "$.data",
          successStatuses: ["completed"],
          failureStatuses: ["failed"]
        },
        streaming: {},
        rateLimit: {},
        fallback: {}
      });
      const imagePricing = await store.createPricingRule({
        model: imageAdapter.adapterKey,
        capability: "image",
        billingUnit: "image",
        baseCredits: 0,
        unitCredits: 0,
        status: "active"
      });
      const startedAt = new Date().toISOString();
      const imageTask = await store.createTask({
        accountId: client.account.id,
        apiTokenId: null,
        apiRequestId: null,
        requestId: "req_admin_image_poll",
        taskType: "image",
        provider: "admin-media-poll",
        model: imageAdapter.adapterKey,
        modelAdapterKey: imageAdapter.adapterKey,
        pricingRuleId: imagePricing.id,
        status: "processing",
        providerTaskId: "admin-image-task",
        requestPayload: { model: imageAdapter.adapterKey, n: 1 },
        responsePayload: null,
        outputs: [],
        errorCode: null,
        errorMessage: null,
        estimatedCredits: 0,
        capturedCredits: 0,
        billingStatus: "captured",
        billingLedgerId: null,
        pollCount: 0,
        nextPollAt: null,
        startedAt,
        finishedAt: null
      });
      const videoTask = await store.createTask({
        accountId: client.account.id,
        apiTokenId: null,
        apiRequestId: null,
        requestId: "req_admin_video_poll",
        taskType: "video",
        provider: "admin-media-poll",
        model: "video-model",
        modelAdapterKey: "video-model",
        status: "processing",
        providerTaskId: "admin-video-task",
        requestPayload: { model: "video-model" },
        responsePayload: null,
        outputs: [],
        errorCode: null,
        errorMessage: null,
        estimatedCredits: 0,
        capturedCredits: 0,
        billingStatus: "captured",
        billingLedgerId: null,
        pollCount: 0,
        nextPollAt: null,
        startedAt,
        finishedAt: null
      });
      await store.createUser({
        email: "operations@example.com",
        name: "Operations Admin",
        password: "Operations123!",
        role: "ops_admin",
        accountId: null
      });
      const operationsLogin = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "operations@example.com", password: "Operations123!" }
      });
      const operationsCookie = String(operationsLogin.headers["set-cookie"]);
      const firstPoll = await app.inject({
        method: "POST",
        url: "/admin/api/tasks/poll-processing",
        headers: { cookie: operationsCookie }
      });
      expect(firstPoll.statusCode).toBe(200);
      expect(firstPoll.json()).toMatchObject({
        selectedCount: 2,
        imageCount: 1,
        videoCount: 1,
        attemptedCount: 2,
        completedCount: 2,
        failedCount: 0,
        remainingProcessingCount: 0,
        queryErrorCount: 0
      });
      expect(await store.getTask(imageTask.id)).toMatchObject({ status: "completed", pollCount: 1 });
      expect(await store.getTask(videoTask.id)).toMatchObject({ status: "completed", pollCount: 1 });
      expect(upstream.requests.filter((request) => request.method === "GET")).toHaveLength(2);

      const superLogin = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "admin@example.com", password: "ChangeMe123!" }
      });
      const secondPoll = await app.inject({
        method: "POST",
        url: "/admin/api/tasks/poll-processing",
        headers: { cookie: String(superLogin.headers["set-cookie"]) }
      });
      expect(secondPoll.statusCode).toBe(200);
      expect(secondPoll.json()).toMatchObject({ selectedCount: 0, attemptedCount: 0 });
      expect(upstream.requests.filter((request) => request.method === "GET")).toHaveLength(2);
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("locks video task duration at the first terminal response", async () => {
    const upstream = await createRecordingUpstream({ failGetAfter: 2 });
    const { app, store } = await testServer();
    try {
      const client = await createClient(store);
      const textAdapter = await store.getModelAdapter("gpt-4o-proxy");
      const provider = await store.getProvider(textAdapter!.providerId);
      await store.updateProvider(provider!.id, {
        slug: "duration-upstream",
        baseUrl: upstream.baseUrl,
        authMode: "bearer",
        secretRef: "plain:upstream-secret",
        status: "available"
      });
      await store.updateModelAdapter("video-model", {
        endpoint: "/vendor/video/tasks",
        poll: {
          endpoint: "/vendor/video/tasks/{taskId}",
          method: "GET",
          taskIdPath: "$.id",
          statusPath: "$.status",
          outputPath: "$.data"
        }
      });

      const created = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "video-model", prompt: "duration regression", duration: 2 }
      });
      expect(created.statusCode).toBe(201);

      const firstPoll = await app.inject({
        method: "GET",
        url: "/v1/tasks/real-video-task",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(firstPoll.statusCode).toBe(200);
      const task = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === "real-video-task")!;
      const firstTerminalTask = (await store.getTask(task.id))!;
      expect(firstTerminalTask.status).toBe("completed");
      expect(firstTerminalTask.finishedAt).not.toBeNull();
      const firstFinishedAt = firstTerminalTask.finishedAt;
      const firstDuration = Date.parse(firstFinishedAt!) - Date.parse(firstTerminalTask.startedAt!);

      await new Promise((resolve) => setTimeout(resolve, 10));
      const secondPoll = await app.inject({
        method: "GET",
        url: "/v1/tasks/real-video-task",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(secondPoll.statusCode).toBe(200);
      const repeatedTask = (await store.getTask(task.id))!;
      expect(repeatedTask.status).toBe("completed");
      expect(repeatedTask.finishedAt).toBe(firstFinishedAt);
      expect(Date.parse(repeatedTask.finishedAt!) - Date.parse(repeatedTask.startedAt!)).toBe(firstDuration);
      expect(repeatedTask.pollCount).toBe(firstTerminalTask.pollCount + 1);

      await new Promise((resolve) => setTimeout(resolve, 10));
      const failedPoll = await app.inject({
        method: "GET",
        url: "/v1/tasks/real-video-task",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(failedPoll.statusCode).toBe(503);
      expect(failedPoll.json().error.code).toBe("upstream_query_failed");
      const taskAfterFailedPoll = (await store.getTask(task.id))!;
      expect(taskAfterFailedPoll.status).toBe("completed");
      expect(taskAfterFailedPoll.finishedAt).toBe(firstFinishedAt);
      expect(taskAfterFailedPoll.pollCount).toBe(repeatedTask.pollCount + 1);
      expect(taskAfterFailedPoll.billingStatus).toBe("captured");
      expect(taskAfterFailedPoll.failureRecords).toEqual([expect.objectContaining({ code: "upstream_query_failed", httpStatus: 503 })]);
      expect(await store.getRequestLog(task.apiRequestId!)).toMatchObject({ status: "completed", failureRecords: taskAfterFailedPoll.failureRecords });
      const captures = (await store.listLedger(client.account.id)).filter(
        (entry) => entry.taskId === task.id && entry.entryType === "capture"
      );
      expect(captures).toHaveLength(1);
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("passes through video task payloads without requiring prompt", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const response = await app.inject({
      method: "POST",
      url: "/v1/videos/generations",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {
        model: "video-model",
        content: [{ type: "text", text: "golden retriever running in a wheat field" }],
        provider: "custom-provider-field",
        endpoint: "custom-endpoint-field",
        apiKey: "body-field-is-passthrough",
        resolution: "720p",
        ratio: "16:9",
        duration: 5
      }
    });
    expect(response.statusCode).toBe(200);
    const task = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === response.json().id);
    expect(task?.requestPayload.model).toBe("fake-video");
    expect(task?.requestPayload.content).toEqual([{ type: "text", text: "golden retriever running in a wheat field" }]);
    expect(task?.requestPayload.provider).toBe("custom-provider-field");
    expect(task?.requestPayload.endpoint).toBe("custom-endpoint-field");
    expect(task?.requestPayload.apiKey).toBe("body-field-is-passthrough");
    expect(task?.estimatedCredits).toBe(11);
    await app.close();
  });

  it("resolves a platform model id from its configured nested model path", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    await store.updateModelAdapter("video-model", {
      requestMapping: { modelPath: "$.input.model" },
      responseMapping: { taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" }
    });
    const response = await app.inject({
      method: "POST",
      url: "/v1/videos/generations",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {
        input: { model: "video-model", prompt: "nested model field" },
        duration: 2
      }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().request.input).toEqual({ model: "fake-video", prompt: "nested model field" });
    const task = (await store.listTasks(client.account.id)).find(
      (item) => (item.requestPayload.input as { prompt?: string } | undefined)?.prompt === "nested model field"
    );
    expect(task?.model).toBe("video-model");
    expect(task?.modelAdapterKey).toBe("video-model");
    expect(task?.requestPayload.input).toEqual({ model: "fake-video", prompt: "nested model field" });
    await app.close();
  });

  it("uses the configured upstream video path while billing from body fields", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    await store.updateModelAdapter("video-model", { endpoint: "/api/v3/contents/generations/tasks" });
    const response = await app.inject({
      method: "POST",
      url: "/v1/videos/generations",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {
        model: "video-model",
        content: [{ type: "text", text: "golden retriever running in a wheat field" }],
        resolution: "720p",
        ratio: "16:9",
        duration: 5
      }
    });
    expect(response.statusCode).toBe(200);
    const task = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === response.json().id);
    const requestLog = task?.apiRequestId ? await store.getRequestLog(task.apiRequestId) : null;
    expect(requestLog?.endpoint).toBe("/v1/videos/generations");
    expect(task?.requestPayload.model).toBe("fake-video");
    expect(task?.requestPayload.duration).toBe(5);
    expect(task?.estimatedCredits).toBe(11);
    expect(task?.pricingRuleSnapshot).toMatchObject({
      id: expect.any(String),
      model: "video-model",
      capability: "video",
      unitCredits: 2
    });
    const deniedPassthrough = await app.inject({
      method: "POST",
      url: "/v1/api/v3/contents/generations/tasks",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: { model: "video-model", duration: 5 }
    });
    expect(deniedPassthrough.statusCode).toBe(400);
    expect(deniedPassthrough.json().error.code).toBe("capability_mismatch");
    await app.close();
  });

  it("rejects video requests outside the configured pricing range before reserving credits", async () => {
    const { app, store } = await testServer();
    try {
      const client = await createClient(store);
      const rule = await store.findActivePricing("video-model", "video");
      expect(rule).not.toBeNull();
      await store.updatePricingRule(rule!.id, {
        settingMultipliers: { "$.resolution": { "720p": 2, "1080p": 4 } }
      });

      const before = await store.getCreditAccount(client.account.id);
      const ledgerBefore = await store.listLedger(client.account.id);
      const unknownValue = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "video-model", prompt: "unknown resolution", duration: 2, resolution: "4k" }
      });
      expect(unknownValue.statusCode).toBe(400);
      expect(unknownValue.json().error.code).toBe("pricing_parameter_out_of_range");
      expect(unknownValue.json().error.details).toMatchObject({ parameter: "$.resolution", received: "4k" });

      const missingValue = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "video-model", prompt: "missing resolution", duration: 2 }
      });
      expect(missingValue.statusCode).toBe(400);
      expect(missingValue.json().error.code).toBe("pricing_parameter_out_of_range");
      expect(missingValue.json().error.details).toMatchObject({ parameter: "$.resolution", received: null });

      const invalidDuration = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "video-model", prompt: "invalid duration", duration: 0, resolution: "720p" }
      });
      expect(invalidDuration.statusCode).toBe(400);
      expect(invalidDuration.json().error.code).toBe("pricing_parameter_out_of_range");
      expect(invalidDuration.json().error.details).toMatchObject({ parameter: "$.duration", received: 0 });

      expect(await store.listTasks(client.account.id)).toHaveLength(0);
      expect(await store.listLedger(client.account.id)).toHaveLength(ledgerBefore.length);
      const after = await store.getCreditAccount(client.account.id);
      expect(after?.balanceCredits).toBe(before?.balanceCredits);
      expect(after?.reservedCredits).toBe(before?.reservedCredits);
    } finally {
      await app.close();
    }
  });

  it("passes through custom text paths while replacing only the model field", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const response = await app.inject({
      method: "POST",
      url: "/v1/custom/text/generate",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {
        model: "gpt-4o-proxy",
        input: "hello passthrough",
        provider: "custom-provider-field",
        endpoint: "custom-endpoint-field",
        max_output_tokens: 64,
        resolution: "unsupported",
        duration: -1
      }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().output_text).toContain("hello passthrough");
    const task = (await store.listTasks(client.account.id)).find((item) => item.apiTokenId === client.token.id && item.taskType === "text" && item.requestPayload.input === "hello passthrough");
    const requestLog = task?.apiRequestId ? await store.getRequestLog(task.apiRequestId) : null;
    expect(requestLog?.endpoint).toBe("/v1/custom/text/generate");
    expect(task?.requestPayload.model).toBe("fake-gpt-4o");
    expect(task?.requestPayload.provider).toBe("custom-provider-field");
    expect(task?.requestPayload.endpoint).toBe("custom-endpoint-field");
    expect(task?.requestPayload.resolution).toBe("unsupported");
    expect(task?.requestPayload.duration).toBe(-1);
    expect(task?.capturedCredits).toBeGreaterThan(0);
    await app.close();
  });

  it("forwards real upstream paths, query parameters, headers and bodies through the selected channel", async () => {
    const upstream = await createRecordingUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createClient(store);
      const provider = (await store.listProviders())[0];
      await store.updateProvider(provider.id, {
        slug: "recording-upstream",
        baseUrl: upstream.baseUrl,
        authMode: "bearer",
        secretRef: "plain:upstream-secret",
        commonHeaders: { "x-channel": "primary" },
        commonQuery: { channel: "primary" }
      });

      const textResponse = await app.inject({
        method: "POST",
        url: "/v1/custom/text/generate?mode=fast",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: {
          model: "gpt-4o-proxy",
          input: "hello",
          apiKey: "body-value-must-remain",
          nested: { vendor_option: true }
        }
      });
      expect(textResponse.statusCode).toBe(200);
      expect(textResponse.headers["x-upstream-response"]).toBe("preserved");
      expect(textResponse.json().received).toEqual({
        model: "fake-gpt-4o",
        input: "hello",
        apiKey: "body-value-must-remain",
        nested: { vendor_option: true }
      });
      expect(textResponse.json().usage_source).toBeUndefined();
      expect(upstream.requests[0]).toMatchObject({
        method: "POST",
        url: "/upstream-root/v1/custom/text/generate?mode=fast&channel=primary",
        authorization: "Bearer upstream-secret",
        channelHeader: "primary"
      });

      const streamBody = 'data: {"type":"response.completed","usage":{"input_tokens":10,"output_tokens":5}}\n\ndata: [DONE]\n\n';
      const streamResponse = await app.inject({
        method: "POST",
        url: "/v1/custom/text/stream",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "gpt-4o-proxy", input: "stream me", stream: true }
      });
      expect(streamResponse.statusCode).toBe(200);
      expect(streamResponse.headers["content-type"]).toContain("text/event-stream");
      expect(streamResponse.body).toBe(streamBody);
      expect(upstream.requests[1].url).toBe("/upstream-root/v1/custom/text/stream?channel=primary");
      expect(upstream.requests[1].body.model).toBe("fake-gpt-4o");
      const streamTask = (await store.listTasks(client.account.id)).find(
        (item) => item.taskType === "text" && item.requestPayload.input === "stream me"
      );
      expect(streamTask?.usageSource).toBe("provider");
      expect(streamTask?.inputTokens).toBe(10);
      expect(streamTask?.outputTokens).toBe(5);

      const videoRule = (await store.listPricingRules()).find((rule) => rule.model === "video-model")!;
      await store.updatePricingRule(videoRule.id, { baseCredits: 3, unitCredits: 7, billingUnit: "second" });
      await store.updateModelAdapter("video-model", {
        endpoint: "/vendor/video/tasks",
        poll: {
          endpoint: "/vendor/video/tasks/{taskId}",
          method: "GET",
          taskIdPath: "$.id",
          statusPath: "$.status",
          outputPath: "$.data"
        }
      });
      const videoResponse = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "video-model", prompt: "run", duration: 2, resolution: "720p" }
      });
      expect(videoResponse.statusCode).toBe(201);
      expect(videoResponse.json().received.model).toBe("fake-video");
      const task = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === "real-video-task")!;
      expect(task.estimatedCredits).toBe(17);
      expect(task.billingStatus).toBe("reserved");

      const queryResponse = await app.inject({
        method: "GET",
        url: "/v1/tasks/real-video-task",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(queryResponse.statusCode).toBe(200);
      expect(queryResponse.json().status).toBe("completed");
      expect(upstream.requests[3].url).toBe("/upstream-root/vendor/video/tasks/real-video-task?channel=primary");
      expect((await store.getTask(task.id))?.billingStatus).toBe("captured");
      expect((await store.getTask(task.id))?.capturedCredits).toBe(17);

      const rootTextResponse = await app.inject({
        method: "POST",
        url: "/upstream-root/custom/text/root-generate?mode=root",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: "gpt-4o-proxy", input: "root path" }
      });
      expect(rootTextResponse.statusCode).toBe(200);
      expect(upstream.requests[4].url).toBe("/upstream-root/custom/text/root-generate?mode=root&channel=primary");
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("settles a streaming text request when the downstream client disconnects", async () => {
    const upstream = await createRecordingUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createClient(store);
      const textAdapter = await store.getModelAdapter("gpt-4o-proxy");
      const provider = await store.getProvider(textAdapter!.providerId);
      await store.updateProvider(provider!.id, {
        slug: "disconnect-upstream",
        baseUrl: upstream.baseUrl,
        authMode: "bearer",
        secretRef: "plain:upstream-secret"
      });
      const gatewayUrl = await app.listen({ host: "127.0.0.1", port: 0 });
      const controller = new AbortController();
      const response = await fetch(`${gatewayUrl}/v1/custom/text/slow-stream`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${client.token.token}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({ model: "gpt-4o-proxy", input: "disconnect me", stream: true, max_output_tokens: 16 }),
        signal: controller.signal
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const firstChunk = await reader.read();
      expect(Buffer.from(firstChunk.value ?? []).toString("utf8")).toContain("partial");
      controller.abort();
      await reader.cancel().catch(() => undefined);

      let task = (await store.listTasks(client.account.id)).find((item) => item.requestPayload.input === "disconnect me");
      for (let attempt = 0; attempt < 50 && task?.status === "processing"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        task = task ? await store.getTask(task.id) ?? undefined : undefined;
      }
      expect(task).toMatchObject({ status: "completed", billingStatus: "captured", usageSource: "estimated" });
      expect(task?.responsePayload).toMatchObject({ stream_interrupted: true });
      expect((await store.getCreditAccount(client.account.id))?.reservedCredits).toBe(0);
      const requestLog = task?.apiRequestId ? await store.getRequestLog(task.apiRequestId) : null;
      expect(requestLog).toMatchObject({ status: "completed", usageSource: "estimated" });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("isolates root asset RPC objects and lists, and rejects unlisted Actions", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    try {
      const provider = await store.createProvider({ name: "Assets", slug: "isolated-assets", baseUrl: "https://unused.example", authMode: "bearer", secretRef: "plain:test", commonHeaders: {}, commonQuery: {}, status: "available" });
      const library = await store.createAssetLibrary({ name: "Assets", projectKey: "platform-assets", providerId: provider.id, upstreamProjectName: "upstream-project", enabled: true, description: "" });
      const other = await store.createAccount({ name: "Other customer", initialCredits: 1 });
      const data = { libraryId: library.id, projectKey: library.projectKey, upstreamId: "owned-upstream", status: "Active" };
      await store.putPortrait("owned-asset", client.account.id, "asset", data);
      await store.putPortrait("foreign-asset", other.id, "asset", { ...data, upstreamId: "foreign-upstream" });
      const call = (action: string, extra = {}) => app.inject({ method: "POST", url: `/?Action=${action}&Version=2024-01-01`, headers: { authorization: `Bearer ${client.token.token}` }, payload: { ProjectName: library.projectKey, ...extra } });
      const list = await call("ListAssets");
      expect(list.statusCode).toBe(200);
      expect(list.json().Result.Items.map((a: { Id: string }) => a.Id)).toEqual(["owned-upstream"]);
      expect((await call("GetAsset", { Id: "foreign-upstream" })).statusCode).toBe(404);
      expect((await call("DeleteAsset", { Id: "foreign-upstream" })).statusCode).toBe(404);
      expect((await call("AssetError")).statusCode).toBe(403);
      expect((await store.listRequestLogs(client.account.id)).filter((r) => r.protocol === "asset")).toHaveLength(3);
      expect(await store.listTasks(client.account.id)).toHaveLength(0);
      expect((await store.listLedger(client.account.id)).filter((l) => l.entryType !== "adjustment")).toHaveLength(0);
    } finally { await app.close(); }
  });

  it("applies dynamic all-asset access and selected asset library permissions", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const provider = (await store.listProviders())[0];
    const first = await store.createAssetLibrary({
      name: "First Assets",
      projectKey: "assets-first",
      providerId: provider.id,
      upstreamProjectName: "upstream-first",
      enabled: true,
      description: ""
    });

    const firstList = await app.inject({ method: "GET", url: "/v1/asset-libraries", headers: { authorization: `Bearer ${client.token.token}` } });
    expect(firstList.statusCode).toBe(200);
    expect(firstList.json().data.map((item: { id: string }) => item.id)).toEqual(["assets-first"]);

    await store.createAssetLibrary({
      name: "Second Assets",
      projectKey: "assets-second",
      providerId: provider.id,
      upstreamProjectName: "upstream-second",
      enabled: true,
      description: ""
    });
    const dynamicList = await app.inject({ method: "GET", url: "/v1/asset-libraries", headers: { authorization: `Bearer ${client.token.token}` } });
    expect(dynamicList.json().data.map((item: { id: string }) => item.id).sort()).toEqual(["assets-first", "assets-second"]);

    const unknown = await app.inject({
      method: "POST",
      url: "/?Action=ListAssets&Version=2024-01-01",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: { ProjectName: "assets-unknown" }
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe("asset_library_not_found");

    await store.updateApiToken(client.token.id, { assetLibraryAccessMode: "selected", allowedAssetLibraryKeys: ["assets-first"] });
    const selectedList = await app.inject({ method: "GET", url: "/v1/asset-libraries", headers: { authorization: `Bearer ${client.token.token}` } });
    expect(selectedList.json().data.map((item: { id: string }) => item.id)).toEqual(["assets-first"]);

    const denied = await app.inject({
      method: "POST",
      url: "/?Action=ListAssets&Version=2024-01-01",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: { ProjectName: "assets-second" }
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("asset_library_denied");

    const missing = await app.inject({
      method: "POST",
      url: "/?Action=ListAssets&Version=2024-01-01",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: {}
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe("project_name_required");

    await store.updateAssetLibrary(first.id, { enabled: false });
    const disabled = await app.inject({
      method: "POST",
      url: "/?Action=ListAssets&Version=2024-01-01",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: { ProjectName: "assets-first" }
    });
    expect(disabled.statusCode).toBe(403);
    expect(disabled.json().error.code).toBe("asset_library_disabled");
    await store.updateApiToken(client.token.id, { assetLibraryAccessMode: "all", allowedAssetLibraryKeys: [] });
    await store.updateProvider(provider.id, { status: "disabled" });
    const unavailable = await app.inject({
      method: "POST",
      url: "/?Action=ListAssets&Version=2024-01-01",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: { ProjectName: "assets-second" }
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json().error.code).toBe("asset_service_unavailable");
    await store.updateApiToken(client.token.id, { assetLibraryAccessMode: "selected", allowedAssetLibraryKeys: ["assets-first"] });
    expect((await store.deleteAssetLibrary(first.id))?.id).toBe(first.id);
    expect((await store.getApiToken(client.token.id))?.allowedAssetLibraryKeys).toEqual([]);
    await app.close();
  });

  it("authenticates path passthrough before looking up model ids", async () => {
    const { app } = await testServer();
    const response = await app.inject({
      method: "POST",
      url: "/v1/api/v3/contents/generations/tasks",
      payload: {
        model: "non-existent-model",
        duration: 5
      }
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("missing_api_token");
    await app.close();
  });

  it("authenticates configured image and asset requests before validating input", async () => {
    const { app } = await testServer();
    try {
      const image = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        payload: { model: "non-existent-image-model" }
      });
      expect(image.statusCode).toBe(401);
      expect(image.json().error.code).toBe("missing_api_token");

      const asset = await app.inject({
        method: "POST",
        url: "/?Action=ListAssets&Version=2024-01-01",
        payload: {}
      });
      expect(asset.statusCode).toBe(401);
      expect(asset.json().error.code).toBe("missing_api_token");
    } finally {
      await app.close();
    }
  });

  it("denies revoked API tokens", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    await store.revokeApiToken(client.token.id);
    const response = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${client.token.token}` }
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });
});

describe("billing service", () => {
  it("does not release a reservation that is linked to an asynchronous task by request ID", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const response = await app.inject({
      method: "POST",
      url: "/v1/videos/generations",
      headers: { authorization: `Bearer ${client.token.token}` },
      payload: { model: "video-model", prompt: "keep reserved", duration: 2 }
    });
    expect(response.statusCode).toBe(200);
    const task = (await store.listTasks(client.account.id)).find((item) => item.taskType === "video");
    expect(task).toMatchObject({ status: "processing", billingStatus: "reserved" });
    const orphaned = await store.findOrphanReserveLedger(new Date(Date.now() + 60_000).toISOString());
    expect(orphaned.filter((entry) => entry.accountId === client.account.id)).toEqual([]);
    await app.close();
  });

  it("serializes concurrent prepaid reserves so the account cannot overspend", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    await store.updateCreditAccount(client.account.id, { balanceCredits: 100, reservedCredits: 0 });
    const billing = new BillingService(store);

    const results = await Promise.allSettled([
      billing.reserve(client.account.id, 60, "reserve:concurrent-a"),
      billing.reserve(client.account.id, 60, "reserve:concurrent-b")
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await store.getCreditAccount(client.account.id))?.reservedCredits).toBe(60);
    expect((await store.listLedger(client.account.id)).filter((entry) => entry.entryType === "reserve")).toHaveLength(1);
    await app.close();
  });

  it("keeps concurrent reserve retries idempotent in the database", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const billing = new BillingService(store);

    await Promise.all([
      billing.reserve(client.account.id, 25, "reserve:concurrent-retry"),
      billing.reserve(client.account.id, 25, "reserve:concurrent-retry"),
      billing.reserve(client.account.id, 25, "reserve:concurrent-retry")
    ]);

    expect((await store.getCreditAccount(client.account.id))?.reservedCredits).toBe(25);
    expect((await store.listLedger(client.account.id)).filter((entry) => entry.idempotencyKey === "reserve:concurrent-retry")).toHaveLength(1);
    await app.close();
  });

  it("calculates text credits per million tokens with minimum credits", async () => {
    const { app, store } = await testServer();
    await createClient(store);
    const billing = new BillingService(store);
    const rule = await billing.findActivePricingRule("gpt-4o-proxy", "text");

    expect(
      billing.calculateCredits(rule, {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cachedInputTokens: 100_000
      })
    ).toBeCloseTo(2.92);
    expect(billing.calculateCredits(rule, { inputTokens: 1, outputTokens: 1 })).toBe(0.001);
    await app.close();
  });

  it("does not apply media parameter multipliers to text pricing", async () => {
    const { app, store } = await testServer();
    try {
      await createClient(store);
      const billing = new BillingService(store);
      const rule = await billing.findActivePricingRule("gpt-4o-proxy", "text");

      expect(
        billing.calculateCredits(rule, {
          inputTokens: 1_000_000,
          outputTokens: 500_000,
          settings: { temperature: 99, resolution: "unsupported", duration: -1 }
        })
      ).toBeCloseTo(3);

      await store.updatePricingRule(rule.id, { settingMultipliers: { "$.temperature": { high: 2 } } });
      const invalidRule = await billing.findActivePricingRule("gpt-4o-proxy", "text");
      expect(() => billing.calculateCredits(invalidRule, { inputTokens: 1, outputTokens: 1 })).toThrowError(
        expect.objectContaining({ statusCode: 503, code: "pricing_configuration_invalid" })
      );
    } finally {
      await app.close();
    }
  });

  it("calculates media credits with value based setting multipliers", async () => {
    const { app, store } = await testServer();
    await createClient(store);
    const billing = new BillingService(store);
    const rule = await billing.findActivePricingRule("video-model", "video");
    await store.updatePricingRule(rule.id, {
      billingUnit: "second",
      baseCredits: 1,
      unitCredits: 2,
      settingMultipliers: {
        "$.resolution": { "720p": 2, "1080p": 1.5, "4k": 2 },
        hd: 1.2
      }
    });
    const updatedRule = await billing.findActivePricingRule("video-model", "video");

    expect(billing.calculateCredits(updatedRule, { settings: { durationSec: 5, resolution: "4k" } })).toBe(21);
    expect(billing.calculateCredits(updatedRule, { settings: { durationSec: 5, resolution: "720P" } })).toBe(21);
    expect(billing.calculateCredits(updatedRule, { settings: { durationSec: 5, resolution: " 4K " } })).toBe(21);
    expect(billing.calculateCredits(updatedRule, { settings: { durationSec: 5, resolution: "720p", hd: true } })).toBe(25);

    await store.updatePricingRule(updatedRule.id, {
      settingMultipliers: { "$.resolution": { "4k": 2, "4K": 1.5 } }
    });
    const exactCaseRule = await billing.findActivePricingRule("video-model", "video");
    expect(billing.calculateCredits(exactCaseRule, { settings: { durationSec: 5, resolution: "4K" } })).toBe(16);
    await app.close();
  });

  it("calculates account credits with the assigned group multiplier even after the group is disabled", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const billing = new BillingService(store);
    const rule = await billing.findActivePricingRule("gpt-4o-proxy", "text");
    const group = await store.createCustomerGroup({
      name: "Legacy Discount",
      billingMultiplier: 0.9,
      status: "active",
      description: "Existing customers keep their price"
    });
    await store.updateAccount(client.account.id, { billingGroupId: group.id });
    await store.updateCustomerGroup(group.id, { status: "disabled" });

    expect(
      await billing.calculateAccountCredits(client.account.id, rule, {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cachedInputTokens: 100_000
      })
    ).toBeCloseTo(2.628);
    await app.close();
  });

  it("reserve and capture are idempotent", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    const billing = new BillingService(store);
    await billing.reserve(client.account.id, 3, "reserve:test");
    await billing.reserve(client.account.id, 3, "reserve:test");
    expect((await store.getCreditAccount(client.account.id))?.reservedCredits).toBe(3);

    const task = await store.createTask({
      accountId: client.account.id,
      apiTokenId: client.token.id,
      apiRequestId: null,
      requestId: "req_test",
      taskType: "image",
      provider: "fake",
      model: "image-model",
      status: "completed",
      providerTaskId: null,
      requestPayload: {},
      responsePayload: {},
      outputs: [],
      errorCode: null,
      errorMessage: null,
      estimatedCredits: 3,
      capturedCredits: 0,
      billingStatus: "reserved",
      billingLedgerId: null,
      pollCount: 0,
      nextPollAt: null,
      startedAt: null,
      finishedAt: null
    });

    await billing.capture(task, task.estimatedCredits, "capture:test");
    await billing.capture(task, task.estimatedCredits, "capture:test");
    const credit = await store.getCreditAccount(client.account.id);
    expect(credit?.reservedCredits).toBe(0);
    expect(credit?.balanceCredits).toBe(997);
    await app.close();
  });

  it("allows postpaid accounts to capture charges into a negative balance", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    await store.updateAccount(client.account.id, { billingMode: "postpaid" });
    await store.updateCreditAccount(client.account.id, { balanceCredits: 0, reservedCredits: 0 });
    const billing = new BillingService(store);

    await billing.reserve(client.account.id, 5, "reserve:postpaid");
    expect((await store.getCreditAccount(client.account.id))?.reservedCredits).toBe(5);

    const task = await store.createTask({
      accountId: client.account.id,
      apiTokenId: client.token.id,
      apiRequestId: null,
      requestId: "req_postpaid",
      taskType: "text",
      provider: "fake",
      model: "gpt-4o-proxy",
      status: "completed",
      providerTaskId: null,
      requestPayload: {},
      responsePayload: {},
      outputs: [],
      errorCode: null,
      errorMessage: null,
      estimatedCredits: 5,
      capturedCredits: 0,
      billingStatus: "reserved",
      billingLedgerId: null,
      pollCount: 0,
      nextPollAt: null,
      startedAt: null,
      finishedAt: null
    });
    await billing.capture(task, 7, "capture:postpaid");
    expect((await store.getCreditAccount(client.account.id))?.reservedCredits).toBe(0);
    expect((await store.getCreditAccount(client.account.id))?.balanceCredits).toBe(-7);
    await app.close();
  });

  it("paginates complete customer ledger history beyond 50 rows without mixing accounts", async () => {
    const { app, store } = await testServer();
    try {
      const account = await store.createAccount({ name: "Ledger Customer", initialCredits: 100 });
      const other = await store.createAccount({ name: "Other Ledger Customer", initialCredits: 999 });
      const empty = await store.createAccount({ name: "Empty Ledger Customer", initialCredits: 0 });
      for (let index = 0; index < 65; index += 1) {
        await store.adjustCredits(account.id, 1, "customer history", { idempotencyKey: `customer:ledger:${index}` });
      }
      const login = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "admin@example.com", password: "ChangeMe123!" }
      });
      expect(login.statusCode).toBe(200);
      const headers = { cookie: String(login.headers["set-cookie"]) };
      const path = `/admin/api/customers/${account.id}`;
      const getPage = async (cursor?: string) => {
        const response = await app.inject({
          method: "GET", url: cursor ? `${path}?ledgerCursor=${encodeURIComponent(cursor)}` : path, headers
        });
        expect(response.statusCode).toBe(200);
        return response.json();
      };
      const expected = (await store.listLedger(account.id)).filter((entry) => entry.status === "applied");
      const first = await getPage();
      expect(first.ledger).toHaveLength(20);
      expect(first.ledgerPageInfo).toMatchObject({ limit: 20, hasMore: true, nextCursor: expect.any(String) });
      await store.adjustCredits(account.id, 1, "newer entry", { idempotencyKey: "customer:ledger:new" });
      const collected = [...first.ledger];
      let page = first;
      for (let pages = 1; page.ledgerPageInfo.hasMore && pages < 10; pages += 1) {
        page = await getPage(page.ledgerPageInfo.nextCursor);
        collected.push(...page.ledger);
      }
      expect(page.ledgerPageInfo).toMatchObject({ hasMore: false, nextCursor: null });
      expect(collected.length).toBeGreaterThan(50);
      expect(collected.map((entry) => entry.id)).toHaveLength(expected.length);
      expect(new Set(collected.map((entry) => entry.id))).toEqual(new Set(expected.map((entry) => entry.id)));
      expect(collected.every((entry) => entry.accountId === account.id)).toBe(true);
      const back = await getPage(first.ledgerPageInfo.nextCursor);
      expect(back.ledger.map((entry: { id: string }) => entry.id)).toEqual(collected.slice(20, 40).map((entry) => entry.id));
      const otherPage = await app.inject({ method: "GET", url: `/admin/api/customers/${other.id}`, headers });
      expect(otherPage.json().ledger.every((entry: { accountId: string }) => entry.accountId === other.id)).toBe(true);
      const emptyPage = await app.inject({ method: "GET", url: `/admin/api/customers/${empty.id}`, headers });
      expect(emptyPage.json()).toMatchObject({ ledger: [], ledgerPageInfo: { hasMore: false, nextCursor: null } });
      for (const query of ["ledgerLimit=0", "ledgerLimit=101", "ledgerCursor=invalid"]) {
        const response = await app.inject({ method: "GET", url: `${path}?${query}`, headers });
        expect(response.statusCode).toBe(400);
      }
    } finally {
      await app.close();
    }
  });

  it("paginates ledger rows with stable cursors while new rows are inserted", async () => {
    const { app, store } = await testServer();
    const client = await createClient(store);
    for (let index = 0; index < 105; index += 1) {
      await store.adjustCredits(client.account.id, 1, "pagination test", { idempotencyKey: `adjust:page:${index}` });
    }
    const before = (await store.listLedger(client.account.id)).filter((entry) => entry.status === "applied");
    const first = await store.listLedgerPage({ accountId: client.account.id, status: "applied", limit: 25 });
    expect(first.items).toHaveLength(25);
    expect(first.pageInfo.hasMore).toBe(true);

    await store.adjustCredits(client.account.id, 1, "concurrent pagination insert", { idempotencyKey: "adjust:page:newer" });
    const collected = [...first.items];
    let cursor = first.pageInfo.nextCursor;
    while (cursor) {
      const page = await store.listLedgerPage({ accountId: client.account.id, status: "applied", limit: 25, cursor });
      collected.push(...page.items);
      cursor = page.pageInfo.nextCursor;
    }
    expect(new Set(collected.map((entry) => entry.id)).size).toBe(collected.length);
    expect(new Set(collected.map((entry) => entry.id))).toEqual(new Set(before.map((entry) => entry.id)));
    expect(collected.some((entry) => entry.idempotencyKey === "adjust:page:newer")).toBe(false);

    const exact = await store.listLedgerPage({
      accountId: client.account.id,
      status: "applied",
      search: before[0]!.idempotencyKey,
      limit: 50
    });
    expect(exact.items).toHaveLength(1);
    expect(exact.items[0]?.id).toBe(before[0]?.id);
    expect(exact.summary.entryCount).toBeGreaterThanOrEqual(107);
    await app.close();
  });

  it("encrypts provider API keys in the database and decrypts them after reconnecting", async () => {
    const directory = mkdtempSync(join(tmpdir(), "public-model-gateway-secret-"));
    const databaseUrl = `pglite://${join(directory, "gateway-db")}`;
    let connection = await openDatabase({ databaseUrl, databaseMaxConnections: 1, autoMigrate: true });
    try {
      const store = new DatabaseStore(connection.db, "provider-test-pepper");
      const provider = await store.createProvider({
        name: "Encrypted Provider",
        slug: "encrypted-provider",
        baseUrl: "https://provider.example.com",
        authMode: "bearer",
        secretRef: "plain:super-secret-provider-key",
        commonHeaders: {},
        commonQuery: {},
        status: "available"
      });
      const [persisted] = await connection.db.select().from(providerRows);
      expect(persisted.secretRef).not.toContain("super-secret-provider-key");
      expect(persisted.secretRef).toMatch(/^enc:v1:/);

      await connection.close();
      connection = await openDatabase({ databaseUrl, databaseMaxConnections: 1, autoMigrate: true });
      const reloaded = new DatabaseStore(connection.db, "provider-test-pepper");
      expect((await reloaded.getProvider(provider.id))?.secretRef).toBe("plain:super-secret-provider-key");
    } finally {
      await connection.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
