async function renderVodAdmin(context) { return (await import("./vod-ui.js")).renderVodAdmin(context); }
async function renderVodConsole(context) { return (await import("./vod-ui.js")).renderVodConsole(context); }
const adminPages = [
  ["overview", "总览", "运营与服务健康", "运营"],
  ["textChannels", "文本渠道", "文本模型上游渠道", "模型与计费"],
  ["models", "模型", "图片与视频模型", "模型与计费"],
  ["pricing", "定价", "模型计费规则", "模型与计费"],
  ["assetLibraries", "素材库", "素材库与上游映射", "素材服务"],
  ["accounts", "客户", "账号、余额与生命周期", "客户与权限"],
  ["users", "用户", "平台登录账号", "客户与权限"],
  ["tokens", "API 密钥", "调用凭证", "客户与权限"],
  ["requests", "请求", "调用日志", "监控与财务"],
  ["tasks", "任务", "生成任务", "监控与财务"],
  ["usage", "用量", "用量统计", "监控与财务"],
  ["ledger", "账本", "积分账本", "监控与财务"],
  ["help", "帮助", "API 接入与配置指南", "支持"]
];

const consolePages = [
  ["console", "控制台", "账号与服务摘要", "工作台"],
  ["consoleVod", "VOD 视频", "素材、真人认证与视频生成", "工作台"],
  ["consolePeople", "真人认证", "认证与人物素材管理", "工作台"],
  ["consoleAssetLibraries", "素材库", "可用素材库与接入", "工作台"],
  ["consoleTokens", "API 密钥", "调用凭证", "访问控制"],
  ["consoleRequests", "请求", "调用日志", "调用记录"],
  ["consoleTasks", "任务", "生成任务", "调用记录"],
  ["consoleUsage", "用量", "模型消耗统计", "费用与用量"],
  ["consoleLedger", "账单", "积分变动记录", "费用与用量"],
  ["help", "帮助", "API 接入指南", "支持"]
];

const state = {
  user: null,
  page: "overview",
  accounts: [],
  creditAccounts: [],
  customerGroups: [],
  providers: [],
  assetLibraries: [],
  models: [],
  consoleModels: [],
  consoleAssetLibraries: [],
  pricingRules: [],
  modelCatalog: [],
  imageModelPresets: [],
  selectedAccountId: "",
  selectedCustomerId: "",
  consoleData: null,
  usageSummary: null,
  pricingCapability: "text",
  modelCapability: "image",
  textChannelFilters: { status: "all", query: "" },
  videoModelFilters: { providerId: "all", status: "all", pricing: "all", query: "" },
  assetLibraryFilters: { providerId: "all", status: "all", query: "" },
  pricingFilters: { status: "all", query: "" },
  accountFilters: { status: "all", billingMode: "all", billingGroupId: "all", query: "" },
  userFilters: { role: "all", status: "all", accountId: "all", query: "" },
  tokenFilters: { status: "all", query: "" },
  requestFilters: { type: "all", status: "all", model: "all", accountId: "all", query: "" },
  requestPaging: { cursor: null, history: [] },
  taskFilters: { status: "all", model: "all", accountId: "all", query: "" },
  taskPaging: { cursor: null, history: [] },
  usageRange: "7",
  usageMetric: "requests",
  ledgerFilters: { entryType: "all", accountId: "all", status: "applied", query: "" },
  ledgerPaging: { cursor: null, history: [] },
  consoleRequestFilters: { type: "all", status: "all", model: "all", query: "" },
  consoleRequestPaging: { cursor: null, history: [] },
  consoleTaskFilters: { status: "all", model: "all", query: "" },
  consoleTaskPaging: { cursor: null, history: [] },
  consoleUsageRange: "7",
  consoleUsageMetric: "requests",
  consoleLedgerFilters: { entryType: "all", query: "" },
  consoleLedgerPaging: { cursor: null, history: [] },
  customerDetailTab: "overview",
  customerLedgerPaging: { accountId: null, cursor: null, history: [] },
  tablePages: {},
  tableRenderSeq: 0
};

const nav = document.querySelector("#nav");
const view = document.querySelector("#view");
const title = document.querySelector("#page-title");
const subtitle = document.querySelector("#page-subtitle");
const refresh = document.querySelector("#refresh");

refresh.addEventListener("click", () => render());
document.addEventListener("click", async (event) => {
  const target = event.target instanceof Element ? event.target : null;
  const button = target?.closest("[data-table-page]");
  if (!button) return;
  state.tablePages[button.dataset.tableKey] = Number(button.dataset.tablePage);
  if (button.dataset.tableContext === "customer") {
    await openCustomerDetail(button.dataset.accountId, button.dataset.customerTab);
    return;
  }
  await render();
});

async function api(path, options = {}) {
  const { headers: optionHeaders = {}, ...requestOptions } = options;
  const headers = { ...optionHeaders };
  if (requestOptions.body !== undefined && requestOptions.body !== null && !headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  const response = await fetch(path, {
    credentials: "include",
    ...requestOptions,
    headers
  });
  const responseText = await response.text();
  let data = {};
  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch {
    data = {};
  }
  if (!response.ok) {
    if (response.status === 401 && path !== "/auth/login") {
      state.user = null;
      renderLogin("登录已过期，请重新登录。");
    }
    throw new Error(localizedErrorMessage(data?.error, response.status));
  }
  return data;
}

function localizedErrorMessage(error, status) {
  const messages = {
    invalid_login: "邮箱或密码不正确。",
    login_required: "请先登录平台。",
    session_expired: "登录已过期，请重新登录。",
    user_inactive: "当前用户已停用。",
    admin_forbidden: "当前角色没有管理员权限。",
    console_forbidden: "当前角色不能访问客户控制台。",
    account_required: "该用户尚未绑定客户账号。",
    account_inactive: "客户账号当前已暂停。",
    account_not_found: "客户账号不存在。",
    user_not_found: "用户不存在。",
    user_email_exists: "登录邮箱已存在。",
    current_password_invalid: "当前密码不正确。",
    password_reuse_not_allowed: "新密码不能与当前密码相同。",
    ops_user_management_forbidden: "运营管理员只能创建和维护客户登录账号。",
    cannot_disable_self: "不能停用当前登录账号。",
    last_super_admin: "至少需要保留一个启用的超级管理员。",
    provider_not_found: "所选渠道不存在。",
    provider_slug_exists: "渠道标识已存在。",
    provider_auth_mode_incompatible: "所选鉴权方式不能用于该模型渠道。",
    video_provider_invalid: "视频模型与所选渠道类型不兼容。",
    aliyun_credentials_incomplete: "请同时填写阿里云 AccessKey ID 和 AccessKey Secret。",
    provider_base_url_required: "请填写渠道 Base URL。",
    api_key_required: "该鉴权方式必须填写上游密钥。",
    asset_library_not_found: "素材库不存在。",
    asset_library_project_key_exists: "平台 ProjectName 已存在。",
    asset_library_enabled: "请先停用素材库再删除。",
    asset_library_in_use: "该素材库已有请求记录，只能停用，不能删除。",
    invalid_asset_libraries: "只能选择当前已启用的素材库。",
    model_not_found: "模型不存在。",
    model_in_use: "模型仍有未完成任务或未结算冻结金额，请等待处理完成后再删除。",
    model_unavailable: "所选模型暂时不可用。",
    model_service_unavailable: "所选模型暂时不可用。",
    model_service_unreachable: "模型服务暂时无法连接，请稍后重试。",
    model_not_enabled: "只能为已启用模型执行该操作。",
    model_id_exists: "平台模型 ID 已存在。",
    model_channel_not_found: "模型渠道配置不存在。",
    model_channel_in_use: "渠道仍有未完成任务或未结算冻结金额，暂时不能迁移或删除。",
    model_channel_changed: "渠道归属已变更，请刷新后重试。",
    model_capability_mismatch: "只能关联相同模型类型的平台模型 ID。",
    invalid_route_order: "渠道列表已变更，请刷新后重新排序。",
    pricing_rule_not_found: "定价规则不存在。",
    video_reservation_rule_missing: "保存未完成：视频 token 计费需要配置模型每秒预扣和实际用量规则。",
    video_reserve_rate_missing: "保存未完成：请在模型定价的“模型预扣”中填写大于 0 的每秒预扣积分。",
    video_usage_mapping_missing: "保存未完成：请到模型 → 视频模型 → 模型配置，在“创建响应记录”的“实际输出 token 字段”填写上游真实用量的 JSONPath，例如 $.usage.completion_tokens。",
    pricing_channel_required: "请在模型定价中选择一个渠道模型，售价与预扣均归属于该渠道模型。",
    pricing_route_invalid: "定价规则关联的模型不存在或不匹配，请刷新后重新编辑。",
    models_required: "请至少选择一个已定价模型。",
    invalid_models: "只能选择已启用且已定价的模型。",
    asset_service_unavailable: "所选素材库暂时不可用。",
    asset_service_unreachable: "素材服务暂时无法连接，请稍后重试。",
    token_not_found: "API 密钥不存在。",
    token_inactive: "API 密钥已停用。",
    token_expired: "API 密钥已过期。",
    credit_account_not_found: "客户余额账户不存在。",
    insufficient_credits: "客户余额不足。",
    insufficient_available_credits: "扣款超过客户未冻结的可用余额。",
    customer_group_not_found: "客户分组不存在。",
    customer_group_disabled: "已停用的客户分组不能绑定新客户。",
    customer_group_name_exists: "客户分组名称已存在。",
    customer_group_in_use: "该分组仍有客户使用，不能删除。",
    customer_login_exists: "该客户已经有登录账号，请编辑或重置现有账号。",
    operation_in_progress: "已有管理员正在执行本轮任务查询，请等待完成后再试。",
    invalid_request: "提交的数据不符合要求。",
    route_not_found: "请求地址不存在。"
  };
  return messages[error?.code] || error?.message || `请求失败（${status}）`;
}

async function bootstrap() {
  try {
    const me = await api("/auth/me");
    state.user = me.user;
    state.page = isAdmin() ? "overview" : "console";
    await render();
  } catch {
    renderLogin();
  }
}

function renderLogin(error = "", email = "") {
  document.body.classList.add("auth-page");
  document.title = "登录 · tokenhub";
  nav.innerHTML = "";
  title.textContent = "登录";
  subtitle.textContent = "tokenhub";
  refresh.hidden = true;
  view.innerHTML = `
    <section class="auth-layout">
      <div class="auth-identity">
        <div class="auth-brand-lockup">
          <span class="auth-brand-mark" aria-hidden="true">th</span>
          <div><strong>tokenhub</strong><span>SERVICE CONSOLE</span></div>
        </div>
        <div class="auth-identity-copy">
          <span class="auth-kicker">SECURE ACCESS</span>
          <h2>tokenhub 控制台</h2>
          <p>统一身份入口</p>
        </div>
        <div class="auth-network" aria-hidden="true">
          <span class="auth-network-core">th</span>
          <span class="auth-route auth-route-a"></span>
          <span class="auth-route auth-route-b"></span>
          <span class="auth-route auth-route-c"></span>
          <span class="auth-node auth-node-a"></span>
          <span class="auth-node auth-node-b"></span>
          <span class="auth-node auth-node-c"></span>
        </div>
        <span class="auth-identity-foot">tokenhub · 2026</span>
      </div>
      <div class="auth-entry">
        <form id="login-form" class="auth-form">
          <div class="auth-mobile-brand">
            <span class="auth-brand-mark" aria-hidden="true">th</span>
            <strong>tokenhub</strong>
          </div>
          <div class="auth-form-head">
            <span>账户登录</span>
            <h2>欢迎回来</h2>
            <p>使用平台账号继续</p>
          </div>
          ${error ? `<div class="auth-error" role="alert" aria-live="polite"><span aria-hidden="true">!</span><p>${escapeHtml(error)}</p></div>` : ""}
          <label class="auth-field" for="login-email"><span>邮箱</span><input id="login-email" name="email" type="email" autocomplete="username" placeholder="name@example.com" value="${escapeHtml(email)}" required /></label>
          <div class="auth-field"><label for="login-password">密码</label><div class="auth-password"><input id="login-password" name="password" type="password" autocomplete="current-password" placeholder="请输入密码" required /><button type="button" id="toggle-password" class="auth-password-toggle" aria-label="显示密码">显示</button></div></div>
          <button type="submit" class="auth-submit"><span class="auth-submit-label">登录</span><span class="auth-submit-arrow" aria-hidden="true">→</span></button>
          <p class="auth-entry-note">管理员与客户使用同一入口</p>
        </form>
      </div>
    </section>
  `;
  const loginForm = document.querySelector("#login-form");
  const passwordInput = document.querySelector("#login-password");
  const passwordToggle = document.querySelector("#toggle-password");
  passwordToggle.addEventListener("click", () => {
    const showing = passwordInput.type === "text";
    passwordInput.type = showing ? "password" : "text";
    passwordToggle.textContent = showing ? "显示" : "隐藏";
    passwordToggle.setAttribute("aria-label", showing ? "显示密码" : "隐藏密码");
  });
  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const submit = event.currentTarget.querySelector("button[type='submit']");
    const submitLabel = submit.querySelector(".auth-submit-label");
    submit.disabled = true;
    submit.classList.add("is-loading");
    submitLabel.textContent = "正在登录";
    try {
      const result = await api("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: form.get("email"), password: form.get("password") })
      });
      state.user = result.user;
      state.page = isAdmin() ? "overview" : "console";
      await render();
    } catch (loginError) {
      renderLogin(loginError.message, String(form.get("email") || ""));
    }
  });
  const initialField = email ? passwordInput : document.querySelector("#login-email");
  initialField.focus();
}

async function render() {
  document.body.classList.remove("auth-page");
  refresh.hidden = false;
  if (!state.user) return renderLogin();
  if (isAdmin()) {
    await loadShared();
    if (["textModels", "imageModels", "videoModels"].includes(state.page)) state.page = "models";
    if (["textPricing", "imagePricing", "videoPricing"].includes(state.page)) state.page = "pricing";
    renderNav(adminPages);
    const page = adminPages.find(([key]) => key === state.page) || adminPages[0];
    state.page = page[0];
    document.title = `${page[1]} · tokenhub`;
    state.tableRenderSeq = 0;
    title.textContent = page[1];
    subtitle.textContent = page[2];
    const renderers = {
      overview: renderOverview,
      textChannels: renderTextChannels,
      models: renderModels,
      pricing: renderPricing,
      assetLibraries: renderAssetLibraries,
      users: renderUsers,
      accounts: renderAccounts,
      tokens: renderTokens,
      requests: renderRequests,
      tasks: renderTasks,
      usage: renderUsage,
      ledger: renderLedger,
      help: renderHelp
    };
    await renderers[state.page]();
    return;
  }

  await loadConsole();
  renderNav(consolePages);
  const page = consolePages.find(([key]) => key === state.page) || consolePages[0];
  state.page = page[0];
  document.title = `${page[1]} · tokenhub`;
  state.tableRenderSeq = 0;
  title.textContent = page[1];
  subtitle.textContent = page[2];
  const renderers = {
    consoleVod: () => renderVodConsole({api,view}),
    console: renderConsole,
    consolePeople: renderConsolePeople,
    consoleAssetLibraries: renderConsoleAssetLibraries,
    consoleTokens: renderConsoleTokens,
    consoleRequests: renderConsoleRequests,
    consoleTasks: renderConsoleTasks,
    consoleUsage: renderConsoleUsage,
    consoleLedger: renderConsoleLedger,
    help: renderHelp
  };
  await renderers[state.page]();
}

function renderNav(pages) {
  let currentGroup = "";
  const pageButtons = pages
    .map(([key, label, _subtitle, group]) => {
      const groupLabel = group && group !== currentGroup ? `<div class="nav-group-label">${escapeHtml(group)}</div>` : "";
      currentGroup = group || currentGroup;
      return `${groupLabel}<button class="nav-button ${key === state.page ? "active" : ""}" data-page="${key}"><span class="nav-label">${label}</span><span class="nav-arrow" aria-hidden="true">›</span></button>`;
    })
    .join("");
  nav.innerHTML = `
    <div class="signed-in">
      <div class="signed-in-profile">
        <span class="signed-in-avatar" aria-hidden="true">${escapeHtml((state.user.name || state.user.email || "管").slice(0, 1).toUpperCase())}</span>
        <div><strong>${escapeHtml(state.user.name)}</strong><span>${roleLabel(state.user.role)}</span></div>
      </div>
      <div class="signed-in-actions">
        <button id="change-password" class="secondary" type="button">修改密码</button>
        <button id="logout" class="secondary" type="button">退出登录</button>
      </div>
    </div>
    ${pageButtons}
  `;
  nav.querySelector("#change-password").addEventListener("click", openChangePasswordModal);
  nav.querySelector("#logout").addEventListener("click", async () => {
    await api("/auth/logout", { method: "POST" });
    state.user = null;
    renderLogin();
  });
  nav.querySelectorAll("button[data-page]").forEach((button) => {
    button.addEventListener("click", async () => {
      state.page = button.dataset.page;
      await render();
    });
  });
}

async function loadShared() {
  const [accounts, creditAccounts, customerGroups, providers, assetLibraries, pricingRules, modelCatalog, imageModelPresets] = await Promise.all([
    api("/admin/api/accounts"),
    api("/admin/api/credit-accounts"),
    api("/admin/api/customer-groups"),
    api("/admin/api/providers"),
    api("/admin/api/asset-libraries"),
    api("/admin/api/pricing-rules"),
    api("/admin/api/model-catalog"),
    api("/admin/api/image-model-presets")
  ]);
  state.accounts = accounts;
  state.creditAccounts = creditAccounts;
  state.customerGroups = customerGroups;
  state.providers = providers;
  state.assetLibraries = assetLibraries;
  state.pricingRules = pricingRules;
  state.modelCatalog = modelCatalog;
  state.imageModelPresets = imageModelPresets;
  state.models = modelCatalog;
  if (!accounts.some((account) => account.id === state.selectedAccountId)) {
    state.selectedAccountId = accounts.find((account) => account.status === "active")?.id ?? accounts[0]?.id ?? "";
  }
  if (!accounts.some((account) => account.id === state.selectedCustomerId)) {
    state.selectedCustomerId = accounts.find((account) => account.status === "active")?.id ?? accounts[0]?.id ?? "";
  }
}

async function loadConsole() {
  const [consoleData, models, assetLibraries, usageSummary] = await Promise.all([
    api("/console/api/overview"),
    api("/console/api/models"),
    api("/console/api/asset-libraries"),
    api("/console/api/usage-summary")
  ]);
  state.consoleData = consoleData;
  state.consoleModels = models;
  state.consoleAssetLibraries = assetLibraries;
  state.usageSummary = usageSummary;
}

async function renderOverview() {
  const overview = await api("/admin/api/overview");
  const activity = overview.last24Hours;
  const enabledModels = state.models.filter((model) => model.enabled && model.channel?.enabled && model.provider?.status !== "disabled");
  const saleable = saleableModels();
  const missingPricing = enabledModels.filter((model) => !hasActivePricing(model.modelKey, model.capability) && !model.pricing);
  const processingTaskCount = Number(overview.processingTaskCount || 0);
  const suspendedAccounts = state.accounts.filter((account) => account.status !== "active");
  const availableProviders = state.providers.filter((provider) => provider.status === "available").length;
  const recentRows = overview.recentRequests.map((item) => ({
    ...item,
    customerName: accountName(item.accountId),
    requestType: item.protocol === "asset" ? "素材库" : "模型",
    requestTarget: item.protocol === "asset" ? item.assetLibraryKey : item.model,
    totalTokens: Number(item.inputTokens || 0) + Number(item.outputTokens || 0) + Number(item.cachedInputTokens || 0)
  }));
  const alerts = [
    {
      tone: activity.failedCount ? "danger" : "ok",
      label: "失败请求",
      detail: activity.failedCount ? `近 24 小时有 ${activity.failedCount} 次调用失败，需要查看错误原因。` : "近 24 小时没有失败请求。",
      value: activity.failedCount,
      page: "requests",
      status: activity.failedCount ? "error" : "all",
      action: "查看请求"
    },
    {
      tone: processingTaskCount ? "warn" : "ok",
      label: "处理中任务",
      detail: processingTaskCount ? `${processingTaskCount} 个任务尚未完成。` : "当前没有等待完成的任务。",
      value: processingTaskCount,
      page: "tasks",
      status: processingTaskCount ? "processing" : "all",
      action: "查看任务"
    },
    {
      tone: missingPricing.length ? "warn" : "ok",
      label: "缺少定价",
      detail: missingPricing.length ? `${missingPricing.length} 个已启用模型还不能对客户售卖。` : "所有已启用模型都已配置有效定价。",
      value: missingPricing.length,
      page: "pricing",
      action: "查看定价"
    },
    {
      tone: suspendedAccounts.length ? "neutral" : "ok",
      label: "暂停客户",
      detail: suspendedAccounts.length ? `${suspendedAccounts.length} 个客户账号当前不可调用平台。` : "所有客户账号当前均为启用状态。",
      value: suspendedAccounts.length,
      page: "accounts",
      action: "查看客户"
    }
  ];
  view.innerHTML = `
    <section class="overview-kpis">
      <article class="overview-kpi tone-info">
        <span>近 24 小时请求</span>
        <strong>${formatInteger(activity.totalCount)}</strong>
        <small>${formatInteger(activity.tokenCount)} 令牌</small>
      </article>
      <article class="overview-kpi tone-ok">
        <span>调用成功率</span>
        <strong>${formatNumber(activity.successRate, 1)}%</strong>
        <small>${activity.failedCount} 次失败 · P95 ${formatDuration(activity.p95LatencyMs)}</small>
      </article>
      <article class="overview-kpi tone-neutral">
        <span>近 24 小时扣费</span>
        <strong>${formatCredits(activity.capturedCredits)}</strong>
        <small>${state.accounts.filter((account) => account.status === "active").length} 个启用客户</small>
      </article>
      <article class="overview-kpi tone-warn">
        <span>当前可售模型</span>
        <strong>${saleable.length}</strong>
        <small>${missingPricing.length} 个模型缺少定价</small>
      </article>
    </section>
    <section class="overview-layout">
      <section class="panel overview-trend-panel">
        <div class="panel-head">
          <div>
            <h2>近 7 天调用趋势</h2>
            <p>快速判断调用量是否出现异常变化，完整分析统一放在用量页。</p>
          </div>
          <button class="secondary" type="button" data-overview-page="usage">查看用量</button>
        </div>
        <div class="overview-chart">${usageChartHtml(overview.daily, "requests")}</div>
      </section>
      <section class="panel overview-alert-panel">
        <div class="panel-head">
          <div>
            <h2>待处理事项</h2>
            <p>${availableProviders} / ${state.providers.length} 个渠道可用</p>
          </div>
        </div>
        <div class="overview-alert-list">
          ${alerts
            .map(
              (item) => `
                <div class="overview-alert tone-${item.tone}">
                  <div class="overview-alert-copy">
                    <div><strong>${escapeHtml(item.label)}</strong><span>${escapeHtml(String(item.value))}</span></div>
                    <p>${escapeHtml(item.detail)}</p>
                  </div>
                  <button class="secondary" type="button" data-overview-page="${item.page}" ${item.status ? `data-overview-status="${item.status}"` : ""}>${escapeHtml(item.action)}</button>
                </div>`
            )
            .join("")}
        </div>
      </section>
    </section>
    <section class="panel overview-recent-panel">
      <div class="panel-head">
        <div>
          <h2>最近请求</h2>
          <p>保留最近六条调用作为运行快照，详情页提供完整筛选与审计记录。</p>
        </div>
        <button class="secondary" type="button" data-overview-page="requests">全部请求</button>
      </div>
      ${table(recentRows, ["createdAt", "status", "customerName", "requestType", "requestTarget", "durationMs", "capturedCredits"], requestActions)}
    </section>
  `;
  document.querySelectorAll("[data-overview-page]").forEach((button) => {
    button.addEventListener("click", async () => {
      const nextPage = button.dataset.overviewPage;
      const nextStatus = button.dataset.overviewStatus;
      if (nextPage === "requests" && nextStatus) state.requestFilters = { ...state.requestFilters, status: nextStatus };
      if (nextPage === "tasks" && nextStatus) state.taskFilters = { ...state.taskFilters, status: nextStatus };
      state.page = nextPage;
      await render();
    });
  });
  document.querySelectorAll("[data-request-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const request = overview.recentRequests.find((item) => item.id === button.dataset.requestDetail);
      if (request) showContentModal("请求详情", requestDetailHtml(request));
    });
  });
}

async function renderTextChannels() {
  const channels = textChannelRows();
  const filters = state.textChannelFilters;
  const filtered = channels.filter((channel) => {
    if (filters.status !== "all" && channel.status !== filters.status) return false;
    return matchesQuery(filters.query, [channel.name, channel.slug, channel.baseUrl, channel.protocols]);
  });
  const availableChannels = channels.filter((channel) => channel.status === "available").length;
  const enabledModels = state.models.filter((model) => model.capability === "text" && model.enabled && model.channel?.enabled && model.provider?.status !== "disabled").length;
  const missingPricing = state.models.filter((model) => model.capability === "text" && model.enabled && model.channel?.enabled && model.provider?.status !== "disabled" && !hasActivePricing(model.modelKey, "text")).length;
  view.innerHTML = `
    ${opsSummaryHtml([
      ["文本渠道", channels.length, `${availableChannels} 个可用`],
      ["启用模型", enabledModels, "可参与路由"],
      ["缺少定价", missingPricing, "当前不可售卖"],
      ["筛选结果", filtered.length, filters.status === "all" ? "全部状态" : statusLabel(filters.status)]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head">
        <div>
          <h2>文本渠道</h2>
          <p>这里仅管理上游连接和该渠道承载的文本模型，客户请求路径按官方兼容协议透传。</p>
        </div>
        <button id="open-text-channel">新建文本渠道</button>
      </div>
      <form id="text-channel-filters" class="filter-bar filter-compact">
        <label>状态<select name="status"><option value="all">全部状态</option>${["available", "degraded", "disabled"].map((status) => `<option value="${status}" ${filters.status === status ? "selected" : ""}>${statusLabel(status)}</option>`).join("")}</select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="渠道名称、标识或 Base URL" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-text-channel-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${table(filtered, ["name", "status", "baseUrl", "protocols", "modelCount", "enabledModelCount", "missingPricingCount"], textChannelActions)}
    </section>
    <section class="panel ops-panel">
      <div class="panel-head"><div><h2>文本模型与自动路由</h2><p>同一平台模型 ID 可绑定多个渠道和上游模型。按请求协议路由，可用渠道按优先级主备切换，连接失败、408、429 或 5xx 时自动切换；流式输出开始后不重试。</p></div></div>
      ${table(state.models.filter((model) => model.capability === "text").map((model) => ({
        ...model, platformModelKey: model.modelKey,
        routeSummary: (model.channels ?? []).map((channel) => `${channel.provider?.name ?? "渠道已失效"} → ${channel.upstreamModelKey}${channel.enabled ? "" : "（停用）"}`).join("；") || "未配置路由"
      })), ["platformModelKey", "displayName", "enabled", "routeSummary", "pricingStatus"], (row) => `<div class="row-actions"><button class="secondary" data-text-routes="${escapeHtml(row.modelKey)}">管理路由</button><button class="danger" data-delete-model="${escapeHtml(row.modelKey)}">删除模型</button></div>`)}
    </section>
  `;
  document.querySelector("#open-text-channel")?.addEventListener("click", () => {
    showModal("新建文本渠道", textChannelFormHtml(), async (form) => {
      await createTextChannel(new FormData(form));
      closeModal();
      await render();
    });
  });
  document.querySelector("#text-channel-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.textChannelFilters = { status: form.get("status"), query: String(form.get("query") || "").trim() };
    await renderTextChannels();
  });
  document.querySelector("#reset-text-channel-filters")?.addEventListener("click", async () => {
    state.textChannelFilters = { status: "all", query: "" };
    await renderTextChannels();
  });
  bindTextChannelActions();
  bindModelDeleteActions();
  document.querySelectorAll("[data-text-routes]").forEach((button) => button.addEventListener("click", () => {
    const model = state.models.find((item) => item.modelKey === button.dataset.textRoutes);
    if (model) openTextRoutesModal(model);
  }));
}

function renderModels() {
  const capability = state.modelCapability === "video" ? "video" : "image";
  const capabilityText = capability === "image" ? "图片" : "视频";
  const models = state.models.filter((model) => model.capability === capability);
  const filters = state.videoModelFilters;
  const providers = capability === "image" ? imageChannelProviders() : state.providers;
  const enabled = models.filter((model) => model.enabled && model.channel?.enabled && model.provider?.status !== "disabled").length;
  const missingPricing = models.filter((model) => model.enabled && !hasActivePricing(model.modelKey, capability)).length;
  const providerIds = new Set(models.map((model) => model.provider?.id).filter(Boolean));
  const rows = models
    .map((model) => ({
      ...model,
      platformModelKey: model.modelKey,
      channelName: model.provider?.name ?? "渠道已失效",
      createEndpoint: capability === "image" ? "/v1/images/generations" : model.channel?.endpoint ?? "未配置",
      queryEndpoint: "/v1/tasks/{taskId}",
      providerModel: capability === "image"
        ? model.channel?.requestMapping?.strategy === "tencent-vod-aigc-image"
          ? `${model.channel?.requestMapping?.modelName ?? "-"} · ${model.channel?.requestMapping?.modelVersion ?? "-"}`
          : model.upstreamModelKey
        : model.upstreamModelKey,
      quantityPolicy: capability === "image" ? imageQuantityPolicyLabel(model.channel?.requestMapping?.quantity) : "",
      assetLibraryName: capability === "video"
        ? state.assetLibraries.find((library) => library.id === model.channel?.assetLibraryId)?.name ?? "未绑定"
        : "",
      pricingStatus: model.pricingStatus ?? (model.pricing ? "priced" : "missing")
    }))
    .filter((model) => {
      if (filters.providerId !== "all" && model.provider?.id !== filters.providerId) return false;
      if (filters.status === "enabled" && !(model.enabled && model.channel?.enabled)) return false;
      if (filters.status === "disabled" && model.enabled && model.channel?.enabled) return false;
      if (filters.pricing !== "all" && model.pricingStatus !== filters.pricing) return false;
      return matchesQuery(filters.query, [model.displayName, model.modelKey, model.providerModel, model.channelName, model.assetLibraryName, model.createEndpoint]);
    });
  const imageCount = state.models.filter((model) => model.capability === "image").length;
  const videoCount = state.models.filter((model) => model.capability === "video").length;
  const columns = capability === "image"
    ? ["displayName", "platformModelKey", "providerModel", "channelName", "quantityPolicy", "pricingStatus", "enabled"]
    : ["displayName", "platformModelKey", "channelName", "providerModel", "assetLibraryName", "createEndpoint", "queryEndpoint", "pricingStatus", "enabled"];
  view.innerHTML = `
    ${opsSummaryHtml([
      [`${capabilityText}模型`, models.length, `${providerIds.size} 个主备渠道`],
      ["可调用", enabled, "模型与渠道均可用"],
      ["缺少定价", missingPricing, "当前不可售卖"],
      ["筛选结果", rows.length, "平台模型 ID 唯一路由"]
    ])}
    <section class="panel model-workbench ops-panel">
      <div class="panel-head">
        <div><h2>模型目录</h2><p>图片与视频共享模型目录，但使用各自独立的渠道和模型配置弹窗。</p></div>
        <div class="actions">
          <button id="open-capability-model" ${providers.length ? "" : "disabled"}>新增${capabilityText}模型</button>
          <button id="open-capability-provider" class="secondary">新增${capabilityText}渠道</button>
          ${capability === "video" ? `<button id="manage-video-providers" class="secondary">视频渠道管理</button>` : ""}
        </div>
      </div>
      <div class="segmented-control" role="tablist" aria-label="模型类型">
        <button type="button" class="pricing-tab ${capability === "image" ? "active" : ""}" data-model-capability="image">图片模型 <span>${imageCount}</span></button>
        <button type="button" class="pricing-tab ${capability === "video" ? "active" : ""}" data-model-capability="video">视频模型 <span>${videoCount}</span></button>
      </div>
      <form id="model-filters" class="filter-bar">
        <label>渠道<select name="providerId"><option value="all">全部渠道</option>${providers.map((provider) => `<option value="${provider.id}" ${filters.providerId === provider.id ? "selected" : ""}>${escapeHtml(provider.name)}</option>`).join("")}</select></label>
        <label>状态<select name="status"><option value="all">全部状态</option><option value="enabled" ${filters.status === "enabled" ? "selected" : ""}>启用</option><option value="disabled" ${filters.status === "disabled" ? "selected" : ""}>停用</option></select></label>
        <label>定价<select name="pricing"><option value="all">全部</option><option value="priced" ${filters.pricing === "priced" ? "selected" : ""}>已定价</option><option value="missing" ${filters.pricing === "missing" ? "selected" : ""}>缺定价</option></select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="平台模型 ID、上游模型或渠道" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-model-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${rows.length
        ? table(rows, columns, modelActions, { tableKey: `models-${capability}`, pageSize: 10 })
        : `<div class="empty-state"><strong>${models.length ? `没有符合筛选条件的${capabilityText}模型` : `暂无${capabilityText}模型`}</strong><p>${capability === "image" ? "先创建腾讯 VOD、RightAPI 或通用 Images 渠道，再创建对应图片模型。" : "同一平台模型 ID 可配置多个渠道与上游模型 ID，按主备优先级路由。"}</p></div>`}
    </section>
  `;
  document.querySelectorAll("[data-model-capability]").forEach((button) => {
    button.addEventListener("click", async () => {
      state.modelCapability = button.dataset.modelCapability;
      state.videoModelFilters = { providerId: "all", status: "all", pricing: "all", query: "" };
      await renderModels();
    });
  });
  document.querySelector("#manage-video-providers")?.addEventListener("click", openVideoProviderManager);
  document.querySelector("#open-capability-provider")?.addEventListener("click", () => capability === "image" ? openImageProviderModal() : openVideoProviderModal());
  document.querySelector("#open-capability-model")?.addEventListener("click", () => capability === "image" ? openImageModelModal() : openVideoModelModal());
  document.querySelector("#model-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.videoModelFilters = { providerId: form.get("providerId"), status: form.get("status"), pricing: form.get("pricing"), query: String(form.get("query") || "").trim() };
    await renderModels();
  });
  document.querySelector("#reset-model-filters")?.addEventListener("click", async () => {
    state.videoModelFilters = { providerId: "all", status: "all", pricing: "all", query: "" };
    await renderModels();
  });
  document.querySelectorAll("[data-edit-model]").forEach((button) => {
    button.addEventListener("click", () => {
      const model = state.models.find((item) => item.modelKey === button.dataset.editModel);
      if (model?.capability === "image") openImageModelModal(model);
      else if (model) openVideoModelModal(model);
    });
  });
  document.querySelectorAll("[data-edit-model-provider]").forEach((button) => {
    button.addEventListener("click", () => {
      const provider = state.providers.find((item) => item.id === button.dataset.editModelProvider);
      if (provider?.authMode === "tencent_tc3" && provider.config?.upstreamAccountKey) openVodAdminModal("channel", { providerId: provider.id });
      else if (provider?.authMode === "tencent_tc3") openTencentProviderModal(provider);
      else if (provider?.config?.imageStrategy === "rightapi-images") openRightApiImageProviderModal(provider);
      else if (provider?.config?.imageStrategy === "tiptotip-images-sync") openTiptotipImageProviderModal(provider);
      else if (provider?.config?.imageStrategy === "volcengine-images-sync") openVolcengineSyncImageProviderModal(provider);
      else if (provider?.config?.imageStrategy === "openai-images-sync") openOpenAiSyncImageProviderModal(provider);
      else if (provider?.config?.imageStrategy === "openai-images-async") openOpenAiImageProviderModal(provider);
      else if (provider?.authMode === "aliyun_ak") openAliyunYikeProviderModal(provider);
      else if (provider) openProviderModal(provider);
    });
  });
  bindModelDeleteActions();
  document.querySelectorAll("[data-toggle-model]").forEach((button) => {
    button.addEventListener("click", () => {
      const enabled = button.dataset.nextEnabled === "true";
      showConfirmModal(enabled ? `启用${capabilityText}模型` : `停用${capabilityText}模型`, enabled ? "启用后，在渠道可用且定价生效时客户可以调用该模型。" : "停用后新请求将无法再使用该平台模型 ID。", async () => {
        const model = state.models.find(m => m.modelKey === button.dataset.toggleModel);
        if (enabled) {
          for (const channel of model?.channels ?? []) {
            if (!channel.enabled && channel.requestMapping?.strategy === "tencent-vod-vega-video") {
              await api(`/admin/api/model-adapters/${encodeURIComponent(channel.adapterKey)}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
            }
          }
        }
        await api(`/admin/api/models/${encodeURIComponent(button.dataset.toggleModel)}`, { method: "PATCH", body: JSON.stringify({ enabled }) });
        closeModal();
        await render();
      });
    });
  });
}

function imageChannelProviders() {
  return state.providers.filter(
    (provider) => (provider.authMode === "tencent_tc3" && !provider.config?.upstreamAccountKey) || ["rightapi-images", "openai-images-async", "openai-images-sync", "volcengine-images-sync", "tiptotip-images-sync"].includes(provider.config?.imageStrategy)
  );
}

async function renderAssetLibraries() {
  const filters = state.assetLibraryFilters;
  const rows = state.assetLibraries
    .map((library) => {
      const provider = state.providers.find((item) => item.id === library.providerId);
      const requiresInitialization = referenceAssetLibraryIsBound(library.id);
      return {
        ...library,
        providerName: provider?.name ?? "渠道已失效",
        providerStatus: provider?.status ?? "disabled",
        requiresInitialization,
        readiness: requiresInitialization ? library.readiness ?? (library.enabled ? "pending" : "disabled") : "not_required",
        upstreamGroupId: requiresInitialization ? library.upstreamGroupId ?? "未创建" : "不适用",
        requestCount: Number(library.requestCount || 0),
        lastUsedAt: library.lastUsedAt ?? null
      };
    })
    .filter((library) => {
      if (filters.providerId !== "all" && library.providerId !== filters.providerId) return false;
      if (filters.status === "enabled" && !library.enabled) return false;
      if (filters.status === "disabled" && library.enabled) return false;
      return matchesQuery(filters.query, [library.name, library.projectKey, library.upstreamProjectName, library.providerName, library.description]);
    });
  const recentAssetRequestCount = state.assetLibraries.reduce((sum, library) => sum + Number(library.recentRequestCount || 0), 0);
  const failedRecent = state.assetLibraries.reduce((sum, library) => sum + Number(library.recentFailureCount || 0), 0);
  const linkedProviders = new Set(state.assetLibraries.map((library) => library.providerId)).size;
  view.innerHTML = `
    ${opsSummaryHtml([
      ["素材库", state.assetLibraries.length, `${state.assetLibraries.filter((item) => item.enabled).length} 个启用`],
      ["关联渠道", linkedProviders, `${state.providers.length} 个可用渠道配置`],
      ["近 24 小时调用", recentAssetRequestCount, `${failedRecent} 次失败`],
      ["筛选结果", rows.length, "平台 ProjectName 唯一路由"]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head">
        <div><h2>素材库映射</h2><p>后台 Base URL 是上游路径根；下游 Path、Action 与 Version 相对该路径透传，平台只替换项目名和认证。</p></div>
        <div class="actions"><button id="manage-asset-providers" class="secondary">渠道管理</button><button id="open-asset-library" ${state.providers.length ? "" : "disabled"}>新增素材库</button></div>
      </div>
      <form id="asset-library-filters" class="filter-bar filter-compact-wide">
        <label>渠道<select name="providerId"><option value="all">全部渠道</option>${state.providers.map((provider) => `<option value="${provider.id}" ${filters.providerId === provider.id ? "selected" : ""}>${escapeHtml(provider.name)}</option>`).join("")}</select></label>
        <label>状态<select name="status"><option value="all">全部状态</option><option value="enabled" ${filters.status === "enabled" ? "selected" : ""}>启用</option><option value="disabled" ${filters.status === "disabled" ? "selected" : ""}>停用</option></select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="名称、平台或上游 ProjectName" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-asset-library-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${
        rows.length
          ? table(rows, ["name", "projectKey", "upstreamProjectName", "providerName", "readiness", "upstreamGroupId", "enabled", "requestCount", "lastUsedAt"], assetLibraryActions, { tableKey: "asset-libraries", pageSize: 10 })
          : `<div class="empty-state"><strong>${state.assetLibraries.length ? "没有符合筛选条件的素材库" : "暂无素材库"}</strong><p>${state.providers.length ? "新增后，客户即可使用平台 ProjectName 请求对应的上游素材库。" : "请先在渠道管理中新增包含 Base URL 与 API Key 的上游渠道。"}</p></div>`
      }
    </section>
  `;
  document.querySelector("#open-asset-library")?.addEventListener("click", () => openAssetLibraryModal());
  document.querySelector("#manage-asset-providers")?.addEventListener("click", openAssetProviderManager);
  document.querySelector("#asset-library-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.assetLibraryFilters = {
      providerId: form.get("providerId"),
      status: form.get("status"),
      query: String(form.get("query") || "").trim()
    };
    await renderAssetLibraries();
  });
  document.querySelector("#reset-asset-library-filters")?.addEventListener("click", async () => {
    state.assetLibraryFilters = { providerId: "all", status: "all", query: "" };
    await renderAssetLibraries();
  });
  bindAssetLibraryActions();
}

async function renderPricing() {
  const enabled = state.models.filter((model) => model.enabled && model.channel?.enabled);
  const activeRules = state.pricingRules.filter((rule) => rule.status === "active" && rule.modelAdapterKey);
  const missingPricing = enabled.flatMap((model) => (model.channels ?? []).filter((channel) => channel.enabled)).filter((channel) => !activeRules.some((rule) => rule.modelAdapterKey === channel.adapterKey)).length;
  const capability = ["text", "image", "video"].includes(state.pricingCapability) ? state.pricingCapability : "text";
  const filters = state.pricingFilters;
  const capabilityLabelText = capability === "text" ? "文本" : capability === "image" ? "图片" : "视频";
  const capabilityModels = enabled.filter((model) => model.capability === capability);
  const capabilityRules = state.pricingRules
    .filter((rule) => rule.capability === capability && rule.modelAdapterKey)
    .sort((left, right) => Number(right.status === "active") - Number(left.status === "active") || Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const filteredRules = capabilityRules.filter((rule) => {
    if (filters.status !== "all" && rule.status !== filters.status) return false;
    const model = state.models.find((item) => item.modelKey === rule.model);
    return matchesQuery(filters.query, [rule.model, model?.displayName, rule.modelAdapterKey, pricingChannelLabel(rule), rule.billingUnit]);
  });
  const unpricedModels = pricingChannelModels(capability).filter(({ channel }) => !activeRules.some((rule) => rule.modelAdapterKey === channel.adapterKey));
  const textRuleCount = state.pricingRules.filter((rule) => rule.capability === "text" && rule.modelAdapterKey).length;
  const imageRuleCount = state.pricingRules.filter((rule) => rule.capability === "image" && rule.modelAdapterKey).length;
  const videoRuleCount = state.pricingRules.filter((rule) => rule.capability === "video" && rule.modelAdapterKey).length;
  view.innerHTML = `
    ${opsSummaryHtml([
      ["启用模型", enabled.length, "文本、图片与视频"],
      ["生效定价", activeRules.length, `${state.pricingRules.length} 条全部规则`],
      ["缺少定价", missingPricing, "渠道模型暂不参与调用"],
      ["当前类型", `${capabilityLabelText}模型`, `${filteredRules.length} 条筛选结果`]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head">
        <div>
          <h2>模型定价</h2>
          <p>每个渠道模型独立定价，平台模型跟随实际渠道计费；文本、图片与视频使用各自独立的计费表单。</p>
        </div>
        <div class="actions"><button id="open-pricing" ${unpricedModels.length ? "" : "disabled"}>新增${capabilityLabelText}定价</button>${capability === "video" && state.providers.some(p => p.config?.upstreamAccountKey) ? `<button id="open-video-component-pricing" class="secondary">多组件售价与采购成本</button>` : ""}</div>
      </div>
      <div class="segmented-control" role="tablist" aria-label="定价类型">
        <button type="button" class="pricing-tab ${capability === "text" ? "active" : ""}" data-pricing-capability="text">文本定价 <span>${textRuleCount}</span></button>
        <button type="button" class="pricing-tab ${capability === "image" ? "active" : ""}" data-pricing-capability="image">图片定价 <span>${imageRuleCount}</span></button>
        <button type="button" class="pricing-tab ${capability === "video" ? "active" : ""}" data-pricing-capability="video">视频定价 <span>${videoRuleCount}</span></button>
      </div>
      <form id="pricing-filters" class="filter-bar filter-compact">
        <label>状态<select name="status"><option value="all">全部状态</option><option value="active" ${filters.status === "active" ? "selected" : ""}>启用</option><option value="disabled" ${filters.status === "disabled" ? "selected" : ""}>停用</option></select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="平台模型 ID 或展示名称" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-pricing-filters" class="secondary" type="button">重置</button></div>
      </form>
      <div class="section-head">
        <h3>${capabilityLabelText}定价规则</h3>
        <p>${capability === "text" ? "只按输入、输出和缓存输入的 Token 计费，不使用请求参数倍率。" : capability === "image" ? "成功后按有效图片张数结算，失败释放全部预冻结积分；已配置的参数倍率未覆盖值会被拒绝。" : "按请求、秒数或分钟计费，参数倍率在规则弹窗中维护；未配置的参数值会被拒绝，* 才表示通配。"}</p>
      </div>
      ${filteredRules.length ? pricingRulesTableHtml(filteredRules, capability) : capabilityRules.length ? `<div class="empty-state compact"><strong>没有符合筛选条件的定价规则</strong><p>调整状态或模型搜索条件后再试。</p></div>` : pricingRulesTableHtml(filteredRules, capability)}
    </section>
  `;
  document.querySelectorAll("[data-pricing-capability]").forEach((button) => {
    button.addEventListener("click", async () => {
      state.pricingCapability = button.dataset.pricingCapability;
      await render();
    });
  });
  document.querySelector("#pricing-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.pricingFilters = { status: form.get("status"), query: String(form.get("query") || "").trim() };
    await renderPricing();
  });
  document.querySelector("#reset-pricing-filters")?.addEventListener("click", async () => {
    state.pricingFilters = { status: "all", query: "" };
    await renderPricing();
  });
  document.querySelector("#open-video-component-pricing")?.addEventListener("click", () => openVodAdminModal("pricing"));
  bindPricingCreate(capability, capabilityLabelText);
  bindPricingActions();
}

function pricingChannelLabel(rule) {
  const model = state.models.find((item) => item.modelKey === rule.model);
  const channel = model?.channels?.find((item) => item.adapterKey === rule.modelAdapterKey);
  return channel ? `${state.providers.find((p) => p.id === channel.providerId)?.name ?? channel.providerId} / ${channel.upstreamModelKey ?? channel.modelKey}` : rule.modelAdapterKey ?? "历史平台规则";
}

function pricingRulesTableHtml(rules, capability) {
  const columns =
    capability === "text"
      ? ["model", "channelModel", "inputCreditsPerMillionTokens", "outputCreditsPerMillionTokens", "cachedInputCreditsPerMillionTokens", "minimumCredits", "status"]
      : capability === "video" ? ["model", "channelModel", "pricingSummary", "reserveSummary", "settingMultiplierCount", "status"] : ["model", "channelModel", "billingUnit", "baseCredits", "unitCredits", "settingMultiplierCount", "status"];
  const rows = rules.map((rule) => ({ ...rule, channelModel: pricingChannelLabel(rule), pricingSummary: pricingSummary(rule), reserveSummary: rule.metadata?.videoReserveCreditsPerSecond == null ? "请编辑查看" : `${formatCredits(rule.metadata.videoReserveCreditsPerSecond)} 积分/秒`, settingMultiplierCount: Object.keys(rule.settingMultipliers ?? {}).length }));
  return rows.length ? table(rows, columns, pricingActions) : `<div class="empty-state compact"><strong>暂无${capability === "text" ? "文本" : capability === "image" ? "图片" : "视频"}定价规则</strong><p>为已启用且尚未定价的模型创建规则后，它才会成为可售模型。</p></div>`;
}

function bindPricingCreate(capability, heading) {
  document.querySelector("#open-pricing")?.addEventListener("click", () => {
    if (capability === "video") {
      const available = pricingChannelModels("video").filter(({ channel }) => !state.pricingRules.some(r => r.status === "active" && r.modelAdapterKey === channel.adapterKey));
      if (available.length && available.every(({ channel }) => channel.requestMapping?.strategy === "tencent-vod-vega-video")) return openVodAdminModal("pricing", { providerId: available[0].channel.providerId });
    }
    showModal(`新增${heading}定价`, pricingFormHtml(capability), async (form) => {
      await api("/admin/api/pricing-rules", { method: "POST", body: JSON.stringify(pricingPayload(new FormData(form), capability)) });
      closeModal();
      await render();
    });
    if (capability !== "text") bindPricingMultiplierEditor();
    if (capability === "video") {
      bindVideoPricingEditor();
      const field = document.querySelector('#modal-form [name="modelAdapterKey"]');
      const select = () => {
        const selected = pricingChannelModels("video").find(({ channel }) => channel.adapterKey === field?.value);
        if (selected?.channel.requestMapping?.strategy === "tencent-vod-vega-video") openVodAdminModal("pricing", { providerId: selected.channel.providerId, adapterKey: selected.channel.adapterKey });
      };
      field?.addEventListener("change", select); select();
    }
  });
}

function bindPricingActions() {
  document.querySelectorAll("[data-edit-pricing]").forEach((button) => {
    button.addEventListener("click", () => {
      const rule = state.pricingRules.find((item) => item.id === button.dataset.editPricing);
      if (!rule) return;
      if (rule.metadata?.vod) {
        const channel = state.models.find(m => m.modelKey === rule.model)?.channels?.find(c => c.adapterKey === rule.modelAdapterKey);
        return openVodAdminModal("pricing", { providerId: channel?.providerId, adapterKey: rule.modelAdapterKey });
      }
      showModal(`编辑${rule.capability === "text" ? "文本" : rule.capability === "image" ? "图片" : "视频"}定价`, pricingFormHtml(rule.capability, rule), async (form) => {
        const payload = pricingPayload(new FormData(form), rule.capability, rule.metadata);
        delete payload.model;
        delete payload.capability;
        payload.status = rule.status;
        await api(`/admin/api/pricing-rules/${rule.id}`, { method: "PATCH", body: JSON.stringify(payload) });
        closeModal();
        await render();
      }, "保存");
      if (rule.capability !== "text") bindPricingMultiplierEditor();
      if (rule.capability === "video") bindVideoPricingEditor();
    });
  });
  document.querySelectorAll("[data-toggle-pricing]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextStatus = button.dataset.nextStatus;
      showConfirmModal(nextStatus === "active" ? "启用定价" : "停用定价", nextStatus === "active" ? "启用后该模型会重新成为可售模型。" : "停用后新请求将无法使用该模型。", async () => {
        await api(`/admin/api/pricing-rules/${button.dataset.togglePricing}`, {
          method: "PATCH",
          body: JSON.stringify({ status: nextStatus })
        });
        closeModal();
        await render();
      });
    });
  });
  document.querySelectorAll("[data-delete-pricing]").forEach((button) => {
    button.addEventListener("click", () => {
      showConfirmModal("删除定价规则", "该操作会永久删除规则；如果它当前启用，对应模型将立即停止售卖。", async () => {
        await api(`/admin/api/pricing-rules/${button.dataset.deletePricing}`, { method: "DELETE" });
        closeModal();
        await render();
      });
    });
  });
}

async function renderUsers() {
  const users = await api("/admin/api/users");
  const filters = state.userFilters;
  const canManagePlatformRoles = isSuperAdmin();
  const roleFilters = canManagePlatformRoles ? ["super_admin", "ops_admin", "account_admin"] : ["account_admin"];
  const rows = users
    .map((user) => ({ ...user, customerName: user.accountId ? accountName(user.accountId) : "平台账号" }))
    .filter((user) => {
      if (filters.role !== "all" && user.role !== filters.role) return false;
      if (filters.status !== "all" && user.status !== filters.status) return false;
      if (filters.accountId !== "all" && user.accountId !== filters.accountId) return false;
      return matchesQuery(filters.query, [user.email, user.name, user.customerName]);
    });
  const activeUsers = users.filter((user) => user.status === "active").length;
  const platformAdmins = users.filter((user) => user.role !== "account_admin").length;
  const customerLogins = users.filter((user) => user.role === "account_admin").length;
  view.innerHTML = `
    ${opsSummaryHtml(canManagePlatformRoles
      ? [["登录用户", users.length, `${activeUsers} 个启用`], ["平台管理员", platformAdmins, "超级与运营管理员"], ["客户登录账号", customerLogins, `${state.accounts.length} 个客户，一客一号`], ["筛选结果", rows.length, "按账号与归属管理"]]
      : [["客户登录账号", customerLogins, `${activeUsers} 个启用`], ["已配置客户", customerLogins, `全部 ${state.accounts.length} 个客户`], ["待配置客户", Math.max(state.accounts.length - customerLogins, 0), "一客一号"], ["筛选结果", rows.length, "仅客户登录账号"]])}
    <section class="panel ops-panel">
      <div class="panel-head">
        <div><h2>${canManagePlatformRoles ? "登录用户" : "客户登录账号"}</h2><p>${canManagePlatformRoles ? "管理平台登录身份、角色和账号状态；客户资料与余额仍在客户页维护。" : "运营管理员只能创建和维护客户登录账号，平台管理员由超级管理员管理。"}</p></div>
        <button id="open-user-modal">${canManagePlatformRoles ? "新建用户" : "创建客户账号"}</button>
      </div>
      <form id="user-filters" class="filter-bar">
        <label>角色<select name="role"><option value="all">全部角色</option>${roleFilters.map((role) => `<option value="${role}" ${filters.role === role ? "selected" : ""}>${roleLabel(role)}</option>`).join("")}</select></label>
        <label>状态<select name="status"><option value="all">全部状态</option><option value="active" ${filters.status === "active" ? "selected" : ""}>启用</option><option value="disabled" ${filters.status === "disabled" ? "selected" : ""}>停用</option></select></label>
        <label>客户<select name="accountId"><option value="all">全部归属</option>${state.accounts.map((account) => `<option value="${account.id}" ${filters.accountId === account.id ? "selected" : ""}>${escapeHtml(account.name)}</option>`).join("")}</select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="姓名、邮箱或客户" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-user-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${table(rows, ["email", "name", "role", "customerName", "status", "lastLoginAt"], userActions)}
    </section>
  `;
  document.querySelector("#open-user-modal")?.addEventListener("click", () => {
    showModal(canManagePlatformRoles ? "新建用户" : "创建客户登录账号", userFormHtml(null, users), async (form) => {
      await api("/admin/api/users", { method: "POST", body: JSON.stringify(userPayload(new FormData(form))) });
      closeModal();
      await render();
    });
    bindUserRoleAccount();
  });
  document.querySelector("#user-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.userFilters = {
      role: form.get("role"),
      status: form.get("status"),
      accountId: form.get("accountId"),
      query: String(form.get("query") || "").trim()
    };
    await renderUsers();
  });
  document.querySelector("#reset-user-filters")?.addEventListener("click", async () => {
    state.userFilters = { role: "all", status: "all", accountId: "all", query: "" };
    await renderUsers();
  });
  document.querySelectorAll("[data-edit-user]").forEach((button) => {
    button.addEventListener("click", () => {
      const user = users.find((item) => item.id === button.dataset.editUser);
      if (!user) return;
      showModal("编辑用户", userFormHtml(user, users), async (form) => {
        await api(`/admin/api/users/${user.id}`, { method: "PATCH", body: JSON.stringify(userPayload(new FormData(form), true)) });
        closeModal();
        await render();
      }, "保存");
      bindUserRoleAccount();
    });
  });
  document.querySelectorAll("[data-reset-user-password]").forEach((button) => {
    button.addEventListener("click", () => {
      const user = users.find((item) => item.id === button.dataset.resetUserPassword);
      if (!user) return;
      showModal("重置密码", resetPasswordFormHtml(user), async (form) => {
        await api(`/admin/api/users/${user.id}`, { method: "PATCH", body: JSON.stringify(resetPasswordPayload(new FormData(form))) });
        closeModal();
        await render();
      }, "重置密码");
    });
  });
  document.querySelectorAll("[data-toggle-user]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextStatus = button.dataset.nextStatus;
      showConfirmModal(nextStatus === "active" ? "启用用户" : "停用用户", nextStatus === "active" ? "启用后该用户可以重新登录平台。" : "停用会使该用户现有登录会话失效。", async () => {
        await api(`/admin/api/users/${button.dataset.toggleUser}`, { method: "PATCH", body: JSON.stringify({ status: nextStatus }) });
        closeModal();
        await render();
      });
    });
  });
}

async function renderAccounts() {
  const users = await api("/admin/api/users");
  const filters = state.accountFilters;
  const allRows = state.accounts.map((account) => {
    const credit = creditForAccount(account.id);
    const billingGroup = customerGroupForAccount(account);
    return {
      ...account,
      balanceCredits: credit?.balanceCredits ?? 0,
      reservedCredits: credit?.reservedCredits ?? 0,
      billingGroupSummary: billingGroup ? `${billingGroup.name} · ${billingMultiplierLabel(billingGroup.billingMultiplier)}${billingGroup.status === "disabled" ? " · 已停用" : ""}` : "默认原价",
      loginStatus: users.some((user) => user.role === "account_admin" && user.accountId === account.id) ? "configured" : "missing"
    };
  });
  const rows = allRows.filter((account) => {
    if (filters.status !== "all" && account.status !== filters.status) return false;
    if (filters.billingMode !== "all" && account.billingMode !== filters.billingMode) return false;
    if (filters.billingGroupId !== "all" && (account.billingGroupId ?? "default") !== filters.billingGroupId) return false;
    return matchesQuery(filters.query, [account.name, account.id]);
  });
  const activeCustomers = state.accounts.filter((account) => account.status === "active").length;
  const prepaidCustomers = state.accounts.filter((account) => account.billingMode === "prepaid").length;
  const postpaidCustomers = state.accounts.filter((account) => account.billingMode === "postpaid").length;
  const totalBalance = allRows.reduce((sum, account) => sum + Number(account.balanceCredits || 0), 0);
  const totalReserved = allRows.reduce((sum, account) => sum + Number(account.reservedCredits || 0), 0);
  view.innerHTML = `
    ${opsSummaryHtml([
      ["客户账号", state.accounts.length, `${activeCustomers} 个启用`],
      ["客户余额", formatCredits(totalBalance), `${prepaidCustomers} 个预付 · ${postpaidCustomers} 个后付`],
      ["当前冻结", formatCredits(totalReserved), "等待请求结算"],
      ["计费分组", state.customerGroups.length, `${state.customerGroups.filter((group) => group.status === "active").length} 个可分配`]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head">
        <div>
          <h2>客户目录</h2>
          <p>这里负责开户、唯一登录账号、计费方式、余额和账号状态；调用权限由 API 密钥独立控制。</p>
        </div>
        <div class="actions"><button id="manage-customer-groups" class="secondary">客户分组</button><button id="open-account-modal">新建客户</button></div>
      </div>
      <form id="account-filters" class="filter-bar">
        <label>状态<select name="status"><option value="all">全部状态</option>${["active", "suspended", "deleted"].map((status) => `<option value="${status}" ${filters.status === status ? "selected" : ""}>${statusLabel(status)}</option>`).join("")}</select></label>
        <label>计费方式<select name="billingMode"><option value="all">全部方式</option><option value="prepaid" ${filters.billingMode === "prepaid" ? "selected" : ""}>预付费</option><option value="postpaid" ${filters.billingMode === "postpaid" ? "selected" : ""}>后付费</option></select></label>
        <label>客户分组<select name="billingGroupId"><option value="all">全部分组</option><option value="default" ${filters.billingGroupId === "default" ? "selected" : ""}>默认原价</option>${state.customerGroups.map((group) => `<option value="${group.id}" ${filters.billingGroupId === group.id ? "selected" : ""}>${escapeHtml(group.name)} · ${billingMultiplierLabel(group.billingMultiplier)}${group.status === "disabled" ? " · 已停用" : ""}</option>`).join("")}</select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="客户名称或账号 ID" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-account-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${table(rows, ["name", "status", "billingMode", "billingGroupSummary", "balanceCredits", "reservedCredits", "loginStatus"], customerListActions)}
    </section>
  `;
  document.querySelector("#open-account-modal").addEventListener("click", () =>
    showFormModal("新建客户", customerFormHtml(), "/admin/api/customers", customerPayload)
  );
  document.querySelector("#manage-customer-groups")?.addEventListener("click", openCustomerGroupsModal);
  document.querySelectorAll("[data-open-customer]").forEach((button) => {
    button.addEventListener("click", () => openCustomerDetail(button.dataset.openCustomer, "overview"));
  });
  document.querySelectorAll("[data-edit-account]").forEach((button) => {
    button.addEventListener("click", () => {
      const account = state.accounts.find((item) => item.id === button.dataset.editAccount);
      if (!account) return;
      showModal("编辑客户", customerEditFormHtml(account), async (form) => {
        await api(`/admin/api/accounts/${account.id}`, { method: "PATCH", body: JSON.stringify(customerEditPayload(new FormData(form))) });
        closeModal();
        await render();
      }, "保存");
    });
  });
  document.querySelectorAll("[data-adjust-balance]").forEach((button) => {
    button.addEventListener("click", () => {
      const account = state.accounts.find((item) => item.id === button.dataset.adjustBalance);
      if (account) openBalanceAdjustmentModal(account, render);
    });
  });
  document.querySelectorAll("[data-toggle-account]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextStatus = button.dataset.nextStatus;
      showConfirmModal(nextStatus === "active" ? "启用客户" : "暂停客户", nextStatus === "active" ? "启用后客户可继续调用 API。" : "暂停后客户 API 调用会被拒绝。", async () => {
        await api(`/admin/api/accounts/${button.dataset.toggleAccount}`, {
          method: "PATCH",
          body: JSON.stringify({ status: nextStatus })
        });
        closeModal();
        await render();
      });
    });
  });
  document.querySelector("#account-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.accountFilters = {
      status: form.get("status"),
      billingMode: form.get("billingMode"),
      billingGroupId: form.get("billingGroupId"),
      query: String(form.get("query") || "").trim()
    };
    await renderAccounts();
  });
  document.querySelector("#reset-account-filters")?.addEventListener("click", async () => {
    state.accountFilters = { status: "all", billingMode: "all", billingGroupId: "all", query: "" };
    await renderAccounts();
  });
}

async function renderTokens() {
  const tokens = state.selectedAccountId ? await api(`/admin/api/accounts/${state.selectedAccountId}/api-tokens`) : [];
  view.innerHTML = tokenManagerHtml(tokens, true);
  bindAccountSelect();
  bindTokenFilters(renderTokens);
  if (state.selectedAccountId) bindTokenCreate(`/admin/api/accounts/${state.selectedAccountId}/api-tokens`, renderTokens);
  bindTokenActions(renderTokens, `/admin/api/accounts/${state.selectedAccountId}/api-tokens`, tokens);
}

async function renderProviders() {
  view.innerHTML = `
    <section class="panel">
      <div class="panel-head">
        <h2>供应商列表</h2>
        <div class="actions">
          <button id="open-codex-modal" class="secondary">Codex</button>
          <button id="open-claude-modal" class="secondary">Claude</button>
          <button id="open-provider-modal">新建供应商</button>
        </div>
      </div>
      ${table(state.providers, ["name", "slug", "baseUrl", "authMode", "secretRef", "status", "id"])}
    </section>
  `;
  document.querySelector("#open-provider-modal").addEventListener("click", () => openProviderModal());
  document.querySelector("#open-codex-modal").addEventListener("click", () =>
    showFormModal("Codex 直连", directPresetFormHtml("codex-direct", "Codex Direct", "gpt-5.1-codex"), "/admin/api/provider-presets/codex", directPresetPayload)
  );
  document.querySelector("#open-claude-modal").addEventListener("click", () =>
    showFormModal("Claude 直连", directPresetFormHtml("claude-direct", "Claude Direct", "claude-sonnet-4-5"), "/admin/api/provider-presets/claude", directPresetPayload)
  );
}

async function renderRequests() {
  const filters = state.requestFilters;
  const page = await api(requestPageApiPath("/admin/api/requests", filters, state.requestPaging));
  const requests = page.items;
  const summary = page.summary;
  const models = uniqueValues(state.models.map((item) => item.modelKey));
  const rows = requests.map((item) => ({
    ...item,
    customerName: accountName(item.accountId),
    requestType: item.protocol === "asset" ? "素材库" : "模型",
    requestTarget: item.protocol === "asset" ? `${item.assetLibraryKey || "未知素材库"}${item.assetAction ? ` · ${item.assetAction}` : ""}` : item.model,
    totalTokens: Number(item.inputTokens || 0) + Number(item.outputTokens || 0) + Number(item.cachedInputTokens || 0)
  }));
  view.innerHTML = `
    ${opsSummaryHtml([
      ["筛选后请求", summary.totalCount, `本页 ${requests.length}`],
      ["成功率", `${formatNumber(summary.successRate, 1)}%`, `${summary.failedCount} 次失败`],
      ["P95 延迟", formatDuration(summary.p95LatencyMs), "筛选范围"],
      ["已扣积分", formatCredits(summary.capturedCredits), "筛选范围"]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head">
        <div><h2>请求审计</h2><p>按客户、请求类型、调用对象和状态定位结果，点击记录查看完整错误与计费信息。</p></div>
      </div>
      <form id="request-filters" class="filter-bar">
        <label>类型<select name="type"><option value="all">全部类型</option><option value="model" ${filters.type === "model" ? "selected" : ""}>模型请求</option><option value="asset" ${filters.type === "asset" ? "selected" : ""}>素材库请求</option></select></label>
        <label>状态<select name="status"><option value="all">全部状态</option><option value="error" ${filters.status === "error" ? "selected" : ""}>失败与拒绝</option>${["completed", "failed", "rejected", "processing", "received"].map((status) => `<option value="${status}" ${filters.status === status ? "selected" : ""}>${statusLabel(status)}</option>`).join("")}</select></label>
        <label>模型<select name="model"><option value="all">全部模型</option>${models.map((model) => `<option value="${escapeHtml(model)}" ${filters.model === model ? "selected" : ""}>${escapeHtml(model)}</option>`).join("")}</select></label>
        <label>客户<select name="accountId"><option value="all">全部客户</option>${state.accounts.map((account) => `<option value="${account.id}" ${filters.accountId === account.id ? "selected" : ""}>${escapeHtml(account.name)}</option>`).join("")}</select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="请求 ID、接口、错误" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-request-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${table(rows, ["createdAt", "status", "requestType", "customerName", "requestTarget", "endpoint", "durationMs", "capturedCredits"], requestActions, { pageSize: 100, tableKey: "admin-requests-server" })}
      ${cursorPaginationHtml(page.pageInfo, state.requestPaging, rows.length)}
    </section>
  `;
  document.querySelector("#request-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.requestFilters = { type: form.get("type"), status: form.get("status"), model: form.get("model"), accountId: form.get("accountId"), query: String(form.get("query") || "").trim() };
    resetCursorPaging(state.requestPaging);
    await renderRequests();
  });
  document.querySelector("#reset-request-filters")?.addEventListener("click", async () => {
    state.requestFilters = { type: "all", status: "all", model: "all", accountId: "all", query: "" };
    resetCursorPaging(state.requestPaging);
    await renderRequests();
  });
  document.querySelectorAll("[data-request-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const request = requests.find((item) => item.id === button.dataset.requestDetail);
      if (request) showContentModal("请求详情", requestDetailHtml(request));
    });
  });
  bindCursorPagination(state.requestPaging, page.pageInfo, renderRequests);
}

async function renderTasks() {
  const filters = state.taskFilters;
  const page = await api(taskPageApiPath("/admin/api/tasks", filters, state.taskPaging));
  const tasks = page.items;
  const summary = page.summary;
  const models = uniqueValues(state.models.map((item) => item.modelKey));
  const rows = tasks.map((item) => ({ ...item, customerName: accountName(item.accountId), durationMs: taskDuration(item), outputCount: item.outputs?.length ?? 0 }));
  view.innerHTML = `
    ${opsSummaryHtml([
      ["处理中", summary.processingCount, "等待响应或用户查询"],
      ["已完成", summary.completedCount, `当前筛选 ${summary.totalCount}`],
      ["失败", summary.failedCount, "含已过期任务"],
      ["平均耗时", formatDuration(summary.averageDurationMs), "筛选范围"]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head">
        <div><h2>任务记录</h2><p>文本响应、图片与视频异步任务统一记录；异步状态由用户查询或管理员手动查询一次时更新。</p></div>
        <div class="actions"><button id="open-material-recovery" class="secondary" type="button">素材操作与结算核查</button><button id="poll-processing-media" class="secondary" type="button">轮询处理中图片/视频</button></div>
      </div>
      <div class="segmented-control task-status-tabs" role="tablist" aria-label="任务状态">
        ${[["all", "全部", summary.allStatusCount], ["processing", "处理中", summary.processingCount], ["completed", "已完成", summary.completedCount], ["failed", "失败", summary.failedCount]].map(([value, label, count]) => `<button type="button" class="pricing-tab ${filters.status === value ? "active" : ""}" data-task-status="${value}">${label} <span>${count}</span></button>`).join("")}
      </div>
      <form id="task-filters" class="filter-bar">
        <input name="status" type="hidden" value="${escapeHtml(filters.status)}" />
        <label>模型<select name="model"><option value="all">全部模型</option>${models.map((model) => `<option value="${escapeHtml(model)}" ${filters.model === model ? "selected" : ""}>${escapeHtml(model)}</option>`).join("")}</select></label>
        <label>客户<select name="accountId"><option value="all">全部客户</option>${state.accounts.map((account) => `<option value="${account.id}" ${filters.accountId === account.id ? "selected" : ""}>${escapeHtml(account.name)}</option>`).join("")}</select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="任务 ID、上游任务 ID、错误" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-task-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${table(rows, ["createdAt", "status", "taskType", "customerName", "model", "providerTaskId", "outputCount", "durationMs", "capturedCredits"], taskActions, { pageSize: 100, tableKey: "admin-tasks-server" })}
      ${cursorPaginationHtml(page.pageInfo, state.taskPaging, rows.length)}
    </section>
  `;
  document.querySelector("#open-material-recovery")?.addEventListener("click", () => openVodAdminModal("operations"));
  document.querySelector("#poll-processing-media")?.addEventListener("click", () => {
    showConfirmModal(
      "轮询处理中图片/视频",
      "立即查询处理中图片和视频的上游状态；已受理任务也会由后台对账补齐结算，不会重新生成。",
      async () => {
        const result = await api("/admin/api/tasks/poll-processing", { method: "POST" });
        resetCursorPaging(state.taskPaging);
        await renderTasks();
        showContentModal("任务轮询结果", mediaTaskPollSummaryHtml(result));
      },
      { confirmLabel: "开始轮询", danger: false }
    );
  });
  document.querySelectorAll("[data-task-status]").forEach((button) => {
    button.addEventListener("click", async () => {
      state.taskFilters = { ...state.taskFilters, status: button.dataset.taskStatus };
      resetCursorPaging(state.taskPaging);
      await renderTasks();
    });
  });
  document.querySelector("#task-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.taskFilters = { status: form.get("status"), model: form.get("model"), accountId: form.get("accountId"), query: String(form.get("query") || "").trim() };
    resetCursorPaging(state.taskPaging);
    await renderTasks();
  });
  document.querySelector("#reset-task-filters")?.addEventListener("click", async () => {
    state.taskFilters = { status: "all", model: "all", accountId: "all", query: "" };
    resetCursorPaging(state.taskPaging);
    await renderTasks();
  });
  document.querySelectorAll("[data-task-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const task = tasks.find((item) => item.id === button.dataset.taskDetail);
      if (task) showContentModal("任务详情", taskDetailHtml(task));
    });
  });
  bindCursorPagination(state.taskPaging, page.pageInfo, renderTasks);
}

async function renderUsage() {
  const rangeDays = state.usageRange === "all" ? null : Number(state.usageRange || 7);
  const analytics = await api(`/admin/api/usage?range=${encodeURIComponent(state.usageRange)}`);
  const summary = analytics.summary;
  const totalTokens = Number(summary.inputTokens || 0) + Number(summary.outputTokens || 0) + Number(summary.cachedInputTokens || 0);
  const cachedTokens = Number(summary.cachedInputTokens || 0);
  const daily = analytics.daily;
  const breakdown = analytics.breakdown.map((item) => ({ ...item, successRate: `${formatNumber(item.successRate, 1)}%` }));
  view.innerHTML = `
    ${opsSummaryHtml([
      ["请求数", summary.requestCount, `${summary.successCount} 次成功`],
      ["总令牌", formatInteger(totalTokens), "含缓存输入"],
      ["缓存占比", `${formatNumber(totalTokens ? (cachedTokens / totalTokens) * 100 : 0, 1)}%`, `${formatInteger(cachedTokens)} 令牌`],
      ["已扣积分", formatCredits(summary.capturedCredits), rangeDays ? `最近 ${rangeDays} 天` : "全部时间"]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head">
        <div><h2>用量趋势</h2><p>按日期查看请求、令牌和积分变化，模型排行使用同一时间范围。</p></div>
        <label class="range-control">时间范围<select id="usage-range"><option value="7" ${state.usageRange === "7" ? "selected" : ""}>最近 7 天</option><option value="30" ${state.usageRange === "30" ? "selected" : ""}>最近 30 天</option><option value="all" ${state.usageRange === "all" ? "selected" : ""}>全部时间</option></select></label>
      </div>
      <div class="segmented-control usage-metric-tabs" role="tablist" aria-label="用量指标">
        ${[["requests", "请求"], ["tokens", "令牌"], ["credits", "积分"]].map(([value, label]) => `<button type="button" class="pricing-tab ${state.usageMetric === value ? "active" : ""}" data-usage-metric="${value}">${label}</button>`).join("")}
      </div>
      ${usageChartHtml(daily, state.usageMetric)}
    </section>
    <section class="panel ops-panel">
      <div class="panel-head"><div><h2>模型消耗排行</h2><p>比较不同平台模型的请求量、令牌消耗、成功率和实际扣费。</p></div></div>
      ${table(breakdown, ["model", "requestCount", "successRate", "inputTokens", "outputTokens", "cachedInputTokens", "capturedCredits"])}
    </section>
  `;
  document.querySelector("#usage-range")?.addEventListener("change", async (event) => {
    state.usageRange = event.target.value;
    await renderUsage();
  });
  document.querySelectorAll("[data-usage-metric]").forEach((button) => {
    button.addEventListener("click", async () => {
      state.usageMetric = button.dataset.usageMetric;
      await renderUsage();
    });
  });
}

async function renderLedger() {
  const filters = state.ledgerFilters;
  const page = await api(ledgerApiPath("/admin/api/billing-ledger", filters, state.ledgerPaging));
  const ledger = page.items;
  const summary = page.summary;
  const rows = ledgerWithRunningBalances(ledger).map((item) => ({
    ...item,
    customerName: accountName(item.accountId),
    amountDisplay: ledgerAmountDisplay(item),
    reasonLabel: ledgerReasonLabel(item.reason),
    reference: item.taskId || item.apiRequestId || "账户调整"
  }));
  view.innerHTML = `
    ${opsSummaryHtml([
      [filters.accountId === "all" ? "账户余额合计" : "客户余额", formatCredits(summary.balanceCredits), filters.accountId === "all" ? `${state.accounts.length} 个客户` : accountName(filters.accountId)],
      ["当前冻结", formatCredits(summary.reservedCredits), "等待结算"],
      ["本月流水", formatInteger(summary.entryCount), summary.period],
      ...ledgerConsumptionCards(summary.consumption)
    ])}
    <section class="panel ops-panel">
      <div class="panel-head"><div><h2>积分流水</h2><p>充值、冻结、扣费和释放分别记录，技术字段收纳在详情中。</p></div></div>
      ${ledgerConsumptionNote()}
      <form id="ledger-filters" class="filter-bar">
        <label>类型<select name="entryType"><option value="all">全部类型</option>${["adjustment", "reserve", "capture", "release"].map((type) => `<option value="${type}" ${filters.entryType === type ? "selected" : ""}>${entryTypeLabel(type)}</option>`).join("")}</select></label>
        <label>客户<select name="accountId"><option value="all">全部客户</option>${state.accounts.map((account) => `<option value="${account.id}" ${filters.accountId === account.id ? "selected" : ""}>${escapeHtml(account.name)}</option>`).join("")}</select></label>
        <label>状态<select name="status"><option value="applied" ${filters.status === "applied" ? "selected" : ""}>已入账</option><option value="pending" ${filters.status === "pending" ? "selected" : ""}>待对账</option><option value="failed" ${filters.status === "failed" ? "selected" : ""}>失败</option><option value="ignored" ${filters.status === "ignored" ? "selected" : ""}>已忽略</option><option value="all" ${filters.status === "all" ? "selected" : ""}>全部状态</option></select></label>
        <label class="filter-search">精确查找<input name="query" value="${escapeHtml(filters.query)}" placeholder="流水、请求、任务或幂等 ID" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-ledger-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${table(rows, ["createdAt", "customerName", "entryType", "amountDisplay", "runningBalance", "reasonLabel", "reference", "status"], ledgerActions, { pageSize: 100, tableKey: "admin-ledger-server" })}
      ${cursorPaginationHtml(page.pageInfo, state.ledgerPaging, rows.length)}
    </section>
  `;
  document.querySelector("#ledger-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.ledgerFilters = { entryType: form.get("entryType"), accountId: form.get("accountId"), status: form.get("status"), query: String(form.get("query") || "").trim() };
    resetCursorPaging(state.ledgerPaging);
    await renderLedger();
  });
  document.querySelector("#reset-ledger-filters")?.addEventListener("click", async () => {
    state.ledgerFilters = { entryType: "all", accountId: "all", status: "applied", query: "" };
    resetCursorPaging(state.ledgerPaging);
    await renderLedger();
  });
  document.querySelectorAll("[data-ledger-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const entry = ledger.find((item) => item.id === button.dataset.ledgerDetail);
      if (entry) showContentModal("账本详情", ledgerDetailHtml(entry));
    });
  });
  bindCursorPagination(state.ledgerPaging, page.pageInfo, renderLedger);
}

function opsSummaryHtml(items) {
  return `<section class="ops-summary">${items
    .map(
      ([label, value, detail]) => `<div class="ops-summary-item"><span>${escapeHtml(label)}</span><strong>${escapeHtml(String(value))}</strong><small>${escapeHtml(String(detail || ""))}</small></div>`
    )
    .join("")}</section>`;
}

function ledgerConsumptionCards(consumption) {
  if (!consumption) return [];
  return [
    ["今日消耗积分", formatCredits(consumption.dailyCredits), `${consumption.day} · 北京时间`],
    ["本月消耗积分", formatCredits(consumption.monthlyCredits), `${consumption.month} · 北京时间`],
    ["历史累计消耗积分", formatCredits(consumption.lifetimeCredits), "全部已入账扣费"]
  ];
}

function ledgerConsumptionNote() {
  return '<p class="field-help">消耗按北京时间统计已入账的实际扣费，覆盖全部历史流水；不受翻页、流水类型、状态或精确查找影响，充值、冻结和释放不计入。对账完成后更新统计。</p>';
}

function requestActions(row) {
  return `<button class="secondary" data-request-detail="${escapeHtml(row.id)}">详情</button>`;
}

function taskActions(row) {
  return `<button class="secondary" data-task-detail="${escapeHtml(row.id)}">详情</button>${isAdmin() && row.stage === "submission_unknown" ? `<button class="danger" data-resolve-submission="${escapeHtml(row.id)}">处理提交结果</button>` : ""}`;
}

function ledgerActions(row) {
  return `<button class="secondary" data-ledger-detail="${escapeHtml(row.id)}">详情</button>`;
}

function userActions(row) {
  if (!isSuperAdmin() && row.role !== "account_admin") return "";
  const nextStatus = row.status === "active" ? "disabled" : "active";
  const toggleButton =
    row.id === state.user?.id
      ? ""
      : `<button class="${row.status === "active" ? "danger" : "secondary"}" data-toggle-user="${escapeHtml(row.id)}" data-next-status="${nextStatus}">${row.status === "active" ? "停用" : "启用"}</button>`;
  return `<div class="row-actions"><button class="secondary" data-edit-user="${escapeHtml(row.id)}">编辑</button><button class="secondary" data-reset-user-password="${escapeHtml(row.id)}">重置密码</button>${toggleButton}</div>`;
}

function failureRecordsHtml(records, title = "失败与重试记录") {
  if (!Array.isArray(records) || !records.length) return "";
  const sourceNames = { upstream: "上游返回失败", transport: "连接或传输异常", platform: "平台处理失败" };
  return `<section class="detail-section error-section"><h3>${escapeHtml(title)}（${records.length}）</h3>${records.map((record) => `
    <article>
      <p><strong>${escapeHtml(record.code)}</strong>：${escapeHtml(record.message)}</p>
      ${detailGridHtml([
        ["发生时间", formatDate(record.occurredAt)], ["来源", sourceNames[record.source] || record.source],
        ["处理阶段", record.stage], ["上游 HTTP 状态", record.httpStatus ?? "未收到响应"],
        ["上游请求 ID", record.upstreamRequestId || "上游未提供"],
        ["上游操作", record.action || "无"], ["素材 ID", record.assetId || "无"]
      ])}
      ${record.responseUnavailable ? "<p>未取得上游响应内容。</p>" : `<details class="payload-details"><summary>上游响应（已脱敏）</summary><pre class="json-preview">${escapeHtml(JSON.stringify(record.response, null, 2))}</pre></details>`}
    </article>`).join("")}</section>`;
}

function assetFailuresHtml(preparation) {
  const references = preparation?.references?.filter((reference) => reference.errorCode || reference.failureRecords?.length) || [];
  if (!references.length) return "";
  return `<section class="detail-section"><h3>素材转换失败明细</h3>${references.map((reference) => `
    <p><strong>${escapeHtml(reference.path)}</strong> · ${escapeHtml(reference.assetType)} · ${escapeHtml(reference.assetId || reference.conversionId || "无素材 ID")}</p>
    ${failureRecordsHtml(reference.failureRecords, "素材失败记录") || `<p>${escapeHtml(reference.errorCode || "asset_conversion_failed")}：${escapeHtml(reference.errorMessage || "未记录失败原因")}</p>`}
  `).join("")}</section>`;
}

function requestDetailHtml(request) {
  const totalTokens = Number(request.inputTokens || 0) + Number(request.outputTokens || 0) + Number(request.cachedInputTokens || 0);
  const isAssetRequest = request.protocol === "asset";
  const adminView = isAdmin();
  const usageSource = request.usageSource === "provider"
    ? "供应商"
    : request.usageSource === "reported"
      ? "服务返回"
      : request.usageSource === "estimated"
        ? "本地估算"
        : "未记录";
  const summaryItems = [
    ["状态", `<span class="badge ${statusClass(request.status)}">${statusLabel(request.status)}</span>`, true],
    ["请求时间", formatDate(request.createdAt)],
    ...(adminView ? [["客户", accountName(request.accountId)]] : []),
    ["API 密钥", request.apiTokenNameSnapshot || request.apiTokenId],
    ["请求类型", isAssetRequest ? "素材库" : "模型"],
    [isAssetRequest ? "平台 ProjectName" : "模型", isAssetRequest ? request.assetLibraryKey : request.model],
    ["素材操作", isAssetRequest ? request.assetAction || "未提供 Action" : "不适用"],
    ...(adminView ? [["供应商", request.provider]] : []),
    ["接口", `${request.method} ${request.endpoint}`],
    ["状态码", request.statusCode],
    ["耗时", formatDuration(request.durationMs)],
    ["总令牌", formatInteger(totalTokens)],
    ["输入令牌", formatInteger(request.inputTokens)],
    ["缓存输入", formatInteger(request.cachedInputTokens)],
    ["输出令牌", formatInteger(request.outputTokens)],
    ["实际扣费", isAssetRequest ? formatCredits(request.capturedCredits) : formatCredits(request.capturedCredits)],
    ...(adminView
      ? [
          ["计费分组", request.billingGroupId ? customerGroupName(request.billingGroupId) : "默认原价"],
          ["计费倍率快照", billingMultiplierLabel(request.billingMultiplier ?? 1)]
        ]
      : []),
    ["用量来源", usageSource]
  ];
  const relatedItems = adminView
    ? [["网关请求 ID", request.requestId], ["客户端请求 ID", request.clientRequestId || "无"], ["素材库内部 ID", request.assetLibraryId || "无"], ["任务 ID", request.generationTaskId || "无"], ["定价规则 ID", request.pricingRuleId || "无"], ["来源 IP", request.sourceIp || "无"]]
    : [["请求 ID", request.requestId], ["客户端请求 ID", request.clientRequestId || "无"], ["任务 ID", request.generationTaskId || "无"], ["来源 IP", request.sourceIp || "无"]];
  return `
    ${detailGridHtml(summaryItems)}
    ${request.errorCode || request.errorMessage ? `<section class="detail-section error-section"><h3>失败信息</h3><p><strong>${escapeHtml(request.errorCode || "service_error")}</strong></p><p>${escapeHtml(request.errorMessage || "请求失败")}</p></section>` : ""}
    ${adminView ? failureRecordsHtml(request.failureRecords) : ""}
    <section class="detail-section"><h3>关联标识</h3>${detailGridHtml(relatedItems)}</section>
    <section class="detail-section"><h3>元数据</h3><pre class="json-preview">${escapeHtml(jsonPreview(request.metadata))}</pre></section>
  `;
}

function taskDetailHtml(task) {
  const adminView = isAdmin();
  const visibleTaskId = adminView ? task.providerTaskId : task.taskId;
  return `
    ${detailGridHtml([
      ["状态", `<span class="badge ${statusClass(task.status)}">${statusLabel(task.status)}</span>`, true],
      ["类型", taskTypeLabel(task.taskType)],
      ...(adminView ? [["客户", accountName(task.accountId)]] : []),
      ["平台模型", task.model],
      ["实际上游模型", task.actualModel?.upstreamModel ?? task.routeSnapshot?.adapter?.modelKey ?? "历史记录"],
      ...(adminView ? [["供应商", task.provider]] : []),
      [adminView ? "上游任务 ID" : "任务 ID", visibleTaskId || "无"],
      ["耗时", formatDuration(taskDuration(task))],
      ["预估积分", formatCredits(task.estimatedCredits)],
      ["实际扣费", formatCredits(task.capturedCredits)],
      ...(task.taskType === "image" ? [["实际输出", `${task.outputs?.length ?? 0} 张`]] : []),
      ...(adminView
        ? [
            ["计费分组", task.billingGroupId ? customerGroupName(task.billingGroupId) : "默认原价"],
            ["计费倍率快照", billingMultiplierLabel(task.billingMultiplier ?? 1)]
          ]
        : []),
      ["计费状态", `<span class="badge ${statusClass(task.billingStatus)}">${statusLabel(task.billingStatus)}</span>`, true]
    ])}
    <section class="detail-section"><h3>任务时间线</h3>${taskTimelineHtml(task, adminView)}</section>
    ${task.errorCode || task.errorMessage ? `<section class="detail-section error-section"><h3>失败信息</h3><p><strong>${escapeHtml(task.errorCode || "task_failed")}</strong></p><p>${escapeHtml(task.errorMessage || "任务失败")}</p></section>` : ""}
    ${adminView ? failureRecordsHtml(task.failureRecords) + assetFailuresHtml(task.assetPreparation) : ""}
    <details class="payload-details"><summary>请求内容</summary><pre class="json-preview">${escapeHtml(jsonPreview(task.requestPayload))}</pre></details>
    <details class="payload-details"><summary>响应记录</summary><pre class="json-preview">${escapeHtml(jsonPreview(task.responsePayload ?? task.outputs))}</pre></details>
  `;
}

function mediaTaskPollSummaryHtml(result) {
  const issues = Array.isArray(result.issues) ? result.issues : [];
  return `
    ${detailGridHtml([
      ["本轮选中", `${formatInteger(result.selectedCount)} 个任务`],
      ["实际查询", `${formatInteger(result.attemptedCount)} 个任务`],
      ["图片任务", formatInteger(result.imageCount)],
      ["视频任务", formatInteger(result.videoCount)],
      ["已完成", formatInteger(result.completedCount)],
      ["任务失败", formatInteger(result.failedCount)],
      ["仍在处理", formatInteger(result.remainingProcessingCount)],
      ["跳过", formatInteger(result.skippedCount)],
      ["查询异常", formatInteger(result.queryErrorCount)],
      ["本轮耗时", formatDuration(result.durationMs)],
      ["开始时间", formatDate(result.startedAt)],
      ["结束时间", formatDate(result.finishedAt)]
    ])}
    ${issues.length ? `
      <section class="detail-section error-section">
        <h3>查询异常</h3>
        ${issues.map((item) => `<p><strong>${escapeHtml(taskTypeLabel(item.taskType))} · ${escapeHtml(item.taskId)}</strong><br />${escapeHtml(item.code || "media_task_poll_failed")}：${escapeHtml(item.message || "查询失败")}</p>`).join("")}
        ${Number(result.omittedIssueCount || 0) > 0 ? `<p>另有 ${formatInteger(result.omittedIssueCount)} 条异常未在此处展开。</p>` : ""}
      </section>
    ` : `<section class="success-message"><strong>本轮查询已完成</strong><p>没有发生查询异常。</p></section>`}
  `;
}

function ledgerDetailHtml(entry) {
  return `
    ${detailGridHtml([
      ["流水类型", entryTypeLabel(entry.entryType)],
      ["状态", `<span class="badge ${statusClass(entry.status)}">${statusLabel(entry.status)}</span>`, true],
      ["客户", accountName(entry.accountId)],
      ["积分", ledgerAmountDisplay(entry).text],
      ["变更后余额", entry.balanceAfterCredits == null ? "等待对账" : formatCredits(entry.balanceAfterCredits)],
      ["变更后冻结", entry.reservedAfterCredits == null ? "等待对账" : formatCredits(entry.reservedAfterCredits)],
      ["账户版本", entry.accountVersion ?? "等待对账"],
      ["原因", ledgerReasonLabel(entry.reason)],
      ["创建时间", formatDate(entry.createdAt)],
      ["入账时间", entry.appliedAt ? formatDate(entry.appliedAt) : "尚未入账"],
      ["事务 ID", entry.transactionId],
      ["请求 ID", entry.apiRequestId || "无"],
      ["任务 ID", entry.taskId || "无"],
      ["API 密钥 ID", entry.apiTokenId || "无"],
      ["幂等键", entry.idempotencyKey],
      ["尝试次数", entry.attemptCount],
      ["最近错误", entry.lastError || "无"]
    ])}
    <section class="detail-section"><h3>附加信息</h3><pre class="json-preview">${escapeHtml(jsonPreview(entry.metadata))}</pre></section>
  `;
}

function detailGridHtml(items) {
  return `<dl class="detail-grid">${items
    .map(([label, value, raw]) => `<div><dt>${escapeHtml(label)}</dt><dd>${raw ? value : escapeHtml(String(value ?? ""))}</dd></div>`)
    .join("")}</dl>`;
}

function taskTimelineHtml(task, adminView = isAdmin()) {
  const visibleTaskId = adminView ? task.providerTaskId : task.taskId;
  const items = [
    ["任务已创建", task.createdAt, task.requestId],
    task.startedAt ? [adminView ? "开始调用上游" : "开始处理", task.startedAt, adminView ? task.provider : task.model] : null,
    visibleTaskId ? [adminView ? "上游任务 ID" : "任务 ID", null, visibleTaskId] : null,
    task.finishedAt ? [task.status === "failed" ? "任务失败" : "任务完成", task.finishedAt, task.errorMessage || formatCredits(task.capturedCredits)] : ["等待后续状态", task.updatedAt, ["image", "video"].includes(task.taskType) ? "调用任务查询接口时更新" : adminView ? "等待上游响应" : "等待服务响应"]
  ].filter(Boolean);
  return `<ol class="timeline">${items.map(([label, time, detail]) => `<li><span></span><div><strong>${escapeHtml(label)}</strong>${time ? `<p>${escapeHtml(formatDate(time))}</p>` : ""}<small>${escapeHtml(String(detail || ""))}</small></div></li>`).join("")}</ol>`;
}

function usageChartHtml(series, metric) {
  const labels = { requests: "请求", tokens: "令牌", credits: "积分" };
  const values = series.map((item) => Number(item[metric] || 0));
  const maximum = Math.max(...values, 1);
  return `
    <div class="usage-chart-wrap">
      <div class="chart-caption"><strong>${labels[metric]}</strong><span>峰值 ${formatUsageMetric(maximum, metric)}</span></div>
      <div class="usage-chart">
        ${series.map((item, index) => {
          const value = Number(item[metric] || 0);
          const height = value > 0 ? Math.max((value / maximum) * 100, 4) : 0;
          const showLabel = series.length <= 14 || index % 5 === 0 || index === series.length - 1;
          return `<div class="usage-column" title="${escapeHtml(item.date)} · ${escapeHtml(formatUsageMetric(value, metric))}"><div class="usage-value">${escapeHtml(formatUsageMetric(value, metric))}</div><div class="usage-track"><div class="usage-fill" style="height:${height}%"></div></div><span>${showLabel ? escapeHtml(item.date.slice(5)) : ""}</span></div>`;
        }).join("")}
      </div>
    </div>
  `;
}

function usageDailySeries(requests, rangeDays) {
  const grouped = new Map();
  for (const request of requests) {
    const date = String(request.createdAt).slice(0, 10);
    const current = grouped.get(date) ?? { date, requests: 0, tokens: 0, credits: 0 };
    current.requests += 1;
    current.tokens += Number(request.inputTokens || 0) + Number(request.outputTokens || 0) + Number(request.cachedInputTokens || 0);
    current.credits += Number(request.capturedCredits || 0);
    grouped.set(date, current);
  }
  if (rangeDays) {
    const dates = [];
    for (let offset = rangeDays - 1; offset >= 0; offset -= 1) {
      const date = new Date();
      date.setUTCHours(0, 0, 0, 0);
      date.setUTCDate(date.getUTCDate() - offset);
      const key = date.toISOString().slice(0, 10);
      dates.push(grouped.get(key) ?? { date: key, requests: 0, tokens: 0, credits: 0 });
    }
    return dates;
  }
  return [...grouped.values()].sort((left, right) => left.date.localeCompare(right.date));
}

function usageModelBreakdown(requests) {
  const grouped = new Map();
  for (const request of requests) {
    if (request.protocol === "asset" || !request.model) continue;
    const current = grouped.get(request.model) ?? { model: request.model, requestCount: 0, successCount: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, capturedCredits: 0 };
    current.requestCount += 1;
    current.successCount += request.status === "completed" ? 1 : 0;
    current.inputTokens += Number(request.inputTokens || 0);
    current.outputTokens += Number(request.outputTokens || 0);
    current.cachedInputTokens += Number(request.cachedInputTokens || 0);
    current.capturedCredits += Number(request.capturedCredits || 0);
    grouped.set(request.model, current);
  }
  return [...grouped.values()]
    .map((item) => ({ ...item, successRate: `${formatNumber(item.requestCount ? (item.successCount / item.requestCount) * 100 : 0, 1)}%` }))
    .sort((left, right) => right.capturedCredits - left.capturedCredits || right.requestCount - left.requestCount);
}

function ledgerWithRunningBalances(entries) {
  return [...entries]
    .sort((left, right) => Date.parse(right.appliedAt || right.createdAt) - Date.parse(left.appliedAt || left.createdAt) || String(right.id).localeCompare(String(left.id)))
    .map((entry) => ({ ...entry, runningBalance: entry.balanceAfterCredits }));
}

function ledgerApiPath(basePath, filters, paging) {
  const params = new URLSearchParams({ limit: "50" });
  if (filters.entryType && filters.entryType !== "all") params.set("entryType", filters.entryType);
  if (filters.accountId && filters.accountId !== "all") params.set("accountId", filters.accountId);
  if (filters.status) params.set("status", filters.status);
  if (filters.query) params.set("search", filters.query);
  if (paging.cursor) params.set("cursor", paging.cursor);
  return `${basePath}?${params.toString()}`;
}

function requestPageApiPath(basePath, filters, paging) {
  const params = new URLSearchParams({ limit: "20" });
  if (filters.type && filters.type !== "all") params.set("type", filters.type);
  if (filters.status && filters.status !== "all") params.set("status", filters.status);
  if (filters.model && filters.model !== "all") params.set("model", filters.model);
  if (filters.accountId && filters.accountId !== "all") params.set("accountId", filters.accountId);
  if (filters.query) params.set("search", filters.query);
  if (paging.cursor) params.set("cursor", paging.cursor);
  return `${basePath}?${params.toString()}`;
}

function taskPageApiPath(basePath, filters, paging) {
  const params = new URLSearchParams({ limit: "20" });
  if (filters.status && filters.status !== "all") params.set("status", filters.status);
  if (filters.model && filters.model !== "all") params.set("model", filters.model);
  if (filters.accountId && filters.accountId !== "all") params.set("accountId", filters.accountId);
  if (filters.query) params.set("search", filters.query);
  if (paging.cursor) params.set("cursor", paging.cursor);
  return `${basePath}?${params.toString()}`;
}

function resetCursorPaging(paging) {
  paging.cursor = null;
  paging.history = [];
}

function cursorPaginationHtml(pageInfo, paging, itemCount) {
  return `<div class="pagination cursor-pagination">
    <span>第 ${paging.history.length + 1} 页 · 本页 ${itemCount} 条</span>
    <div class="actions">
      <button class="secondary" type="button" data-cursor-direction="previous" ${paging.history.length ? "" : "disabled"}>上一页</button>
      <button class="secondary" type="button" data-cursor-direction="next" ${pageInfo.hasMore && pageInfo.nextCursor ? "" : "disabled"}>下一页</button>
    </div>
  </div>`;
}

function bindCursorPagination(paging, pageInfo, renderPage, root = document) {
  const previous = root.querySelector('[data-cursor-direction="previous"]');
  const next = root.querySelector('[data-cursor-direction="next"]');
  let loading = false;
  const turnPage = async (direction) => {
    if (loading || (direction === "previous" ? !paging.history.length : !pageInfo.hasMore || !pageInfo.nextCursor)) return;
    const savedCursor = paging.cursor;
    const savedHistory = [...paging.history];
    loading = true;
    if (previous) previous.disabled = true;
    if (next) next.disabled = true;
    if (direction === "previous") {
      paging.cursor = paging.history.pop() ?? null;
    } else {
      paging.history.push(paging.cursor);
      paging.cursor = pageInfo.nextCursor;
    }
    try {
      await renderPage();
    } catch (error) {
      paging.cursor = savedCursor;
      paging.history = savedHistory;
      throw error;
    } finally {
      loading = false;
      if (previous) previous.disabled = !paging.history.length;
      if (next) next.disabled = !pageInfo.hasMore || !pageInfo.nextCursor;
    }
  };
  previous?.addEventListener("click", () => turnPage("previous"));
  next?.addEventListener("click", () => turnPage("next"));
}

function ledgerAmountDisplay(entry) {
  const numericAmount = Number(entry.amountCredits || 0);
  const amount = formatCredits(Math.abs(numericAmount));
  if (entry.entryType === "adjustment") return { text: `${numericAmount < 0 ? "-" : "+"}${amount}`, tone: numericAmount < 0 ? "negative" : "positive" };
  if (entry.entryType === "capture") return { text: `-${amount}`, tone: "negative" };
  if (entry.entryType === "reserve") return { text: `冻结 ${amount}`, tone: "reserved" };
  return { text: `释放 ${amount}`, tone: "released" };
}

function entryTypeLabel(value) {
  return ({ adjustment: "余额调整", reserve: "预冻结", capture: "实际扣费", release: "释放冻结" })[value] || String(value);
}

function ledgerReasonLabel(value) {
  return ({ "request reserve": "请求预冻结", "task completed": "任务完成扣费", "task failed": "任务失败释放", "admin recharge": "后台充值", "后台充值": "后台充值", "后台扣款": "后台扣款", "后台余额调整": "后台余额调整" })[value] || String(value || "无");
}

function taskTypeLabel(value) {
  return ({ text: "文本请求", video: "视频任务", image: "图片任务" })[value] || String(value);
}

function accountName(accountId) {
  return state.accounts.find((account) => account.id === accountId)?.name ?? (state.consoleData?.account?.id === accountId ? state.consoleData.account.name : null) ?? accountId ?? "未知客户";
}

function customerGroupForAccount(account) {
  return account?.billingGroupId ? state.customerGroups.find((group) => group.id === account.billingGroupId) ?? null : null;
}

function customerGroupName(groupId) {
  return state.customerGroups.find((group) => group.id === groupId)?.name ?? groupId;
}

function billingMultiplierLabel(value) {
  const multiplier = Number(value ?? 1);
  if (Math.abs(multiplier - 1) < 1e-9) return "原价";
  if (multiplier < 1) return `${formatNumber(multiplier * 10, 3)} 折`;
  return `${formatNumber(multiplier, 3)} 倍`;
}

function pricingSummary(pricing) {
  if (!pricing) return "未定价";
  if (pricing.metadata?.vod || pricing.vod) { const p = pricing.metadata?.vod || pricing.vod; return p.mode === "tokens" ? "VOD Token 计价（按分辨率和输入类型）" : "VOD 图片、输入秒数和输出秒数计价"; }
  if (pricing.pricingMode === "token" || pricing.capability === "text") {
    if (pricing.capability === "video" && pricing.metadata?.videoTokenPricing && !pricing.metadata?.videoTokenPricingSelection) {
      return Object.entries(pricing.metadata.videoTokenPricing).map(([resolution, pair]) => `${resolution} 无视频 ${formatCredits(pair.withoutVideoInput)} / 有视频 ${formatCredits(pair.withVideoInput)} 积分/1M`).join("；");
    }
    return `输入 ${formatCredits(pricing.inputCreditsPerMillionTokens)} · 输出 ${formatCredits(pricing.outputCreditsPerMillionTokens)} / 1M`;
  }
  return `${formatCredits(pricing.baseCredits)} 基础 + ${formatCredits(pricing.unitCredits)} ${billingUnitLabel(pricing.billingUnit)}`;
}

function uniqueValues(values) {
  return [...new Set(values.filter(Boolean))].sort((left, right) => String(left).localeCompare(String(right)));
}

function matchesQuery(query, values) {
  const target = String(query || "").trim().toLowerCase();
  if (!target) return true;
  return values.some((value) => String(value || "").toLowerCase().includes(target));
}

function withinDays(value, days) {
  if (!days) return true;
  return Date.parse(value) >= Date.now() - days * 24 * 60 * 60 * 1000;
}

function taskDuration(task) {
  const start = Date.parse(task.startedAt || task.createdAt);
  const end = task.finishedAt ? Date.parse(task.finishedAt) : task.status === "processing" ? Date.now() : Date.parse(task.updatedAt);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(end - start, 0) : 0;
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(Math.ceil(sorted.length * ratio) - 1, sorted.length - 1)];
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function sumBy(items, key) {
  return items.reduce((sum, item) => sum + Number(item[key] || 0), 0);
}

function formatNumber(value, digits = 2) {
  return Number(value || 0).toLocaleString("zh-CN", { maximumFractionDigits: digits });
}

function formatInteger(value) {
  return Math.round(Number(value || 0)).toLocaleString("zh-CN");
}

function formatCredits(value) {
  return formatNumber(value, 6);
}

function formatDuration(value) {
  const duration = Number(value || 0);
  if (duration <= 0) return "0 ms";
  if (duration < 1000) return `${Math.round(duration)} ms`;
  if (duration < 60_000) return `${formatNumber(duration / 1000, 2)} 秒`;
  return `${formatNumber(duration / 60_000, 1)} 分钟`;
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || "");
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(date);
}

function dateTimeInputValue(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function formatUsageMetric(value, metric) {
  if (metric === "credits") return formatCredits(value);
  return metric === "tokens" ? formatInteger(value) : formatInteger(value);
}

function jsonPreview(value, limit = 6000) {
  const text = JSON.stringify(value ?? {}, null, 2);
  return text.length > limit ? `${text.slice(0, limit)}\n... 已截断` : text;
}

async function renderConsole() {
  const data = state.consoleData;
  const usage = state.usageSummary || {};
  const billingGroupLabel = data.billingGroup ? `${data.billingGroup.name} · ${billingMultiplierLabel(data.billingGroup.billingMultiplier)}` : "默认原价";
  const postpaid = data.account?.billingMode === "postpaid";
  const recentRequests = data.requests.slice(0, 6).map((item) => ({
    ...item,
    requestType: item.protocol === "asset" ? "素材库" : "模型",
    requestTarget: item.protocol === "asset" ? item.assetLibraryKey : item.model,
    totalTokens: Number(item.inputTokens || 0) + Number(item.outputTokens || 0) + Number(item.cachedInputTokens || 0)
  }));
  const modelRows = state.consoleModels.map((model) => ({ ...model, pricingSummary: [...new Set((model.pricingOptions ?? [model.pricing]).map(pricingSummary))].join("；备选：") }));
  view.innerHTML = `
    ${data.account?.status !== "active" ? `<section class="account-notice danger"><strong>账号当前已暂停</strong><span>你仍可查看历史数据和撤销密钥，但不能创建、编辑或轮换调用凭证。</span></section>` : ""}
    ${opsSummaryHtml([
      [postpaid ? "账户余额" : "可用余额", formatCredits(data.credit?.balanceCredits ?? 0), postpaid ? "负数表示待结算应收" : "预付费账户"],
      ["冻结积分", formatCredits(data.credit?.reservedCredits ?? 0), "等待请求结算"],
      ["本月请求", formatInteger(usage.requests ?? 0), `${tokenRows(data.tokens).filter((token) => token.status === "active").length} 个启用密钥`],
      ["本月消费", formatCredits(usage.capturedCredits ?? 0), `${state.consoleModels.length} 个可用模型`]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head">
        <div><h2>可用模型</h2><p>只展示当前已启用且已定价的文本、图片和视频模型；当前计费分组：${escapeHtml(billingGroupLabel)}。</p></div>
      </div>
      ${table(modelRows, ["displayName", "modelKey", "capability", "pricingSummary"])}
    </section>
    <section class="panel ops-panel">
      <div class="panel-head">
        <div><h2>最近请求</h2><p>快速查看最近六次调用结果，完整记录在请求页。</p></div>
        <div class="actions"><button class="secondary" type="button" data-console-page="consoleTokens">管理密钥</button><button class="secondary" type="button" data-console-page="consoleRequests">全部请求</button></div>
      </div>
      ${table(recentRequests, ["createdAt", "status", "requestType", "requestTarget", "endpoint", "durationMs", "capturedCredits"], requestActions)}
    </section>
  `;
  bindConsolePageLinks();
  document.querySelectorAll("[data-request-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const request = data.requests.find((item) => item.id === button.dataset.requestDetail);
      if (request) showContentModal("请求详情", requestDetailHtml(request));
    });
  });
}

async function renderConsoleAssetLibraries() {
  const libraries = state.consoleAssetLibraries;
  const projectKey = libraries[0]?.projectKey ?? "替换为平台素材库ProjectName";
  const curl = [
    `curl --request POST \\`,
    `  --url '${window.location.origin}/?Action=ListAssets&Version=2024-01-01' \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥' \\`,
    `  --header 'Content-Type: application/json' \\`,
    `  --data '${JSON.stringify({ ProjectName: projectKey }, null, 2)}'`
  ].join("\n");
  view.innerHTML = `
    ${opsSummaryHtml([
      ["可用素材库", libraries.length, "由管理员统一维护"],
      ["调用方式", "统一接口", "按接口规范填写 Action 与 Version"],
      ["素材计费", "0 积分", "仍受 RPM 与并发限制"],
      ["默认权限", "全部素材库", "新素材库自动加入"]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head"><div><h2>可用素材库</h2><p>ProjectName 是素材库的唯一调用标识，具体访问范围由当前 API 密钥决定。</p></div><button class="secondary" type="button" data-console-page="consoleTokens">管理 API 密钥</button></div>
      ${libraries.length ? table(libraries, ["name", "projectKey", "description", "enabled"], null, { tableKey: "console-asset-libraries", pageSize: 10 }) : `<div class="empty-state"><strong>暂无可用素材库</strong><p>管理员启用素材库后会自动显示在这里。</p></div>`}
    </section>
    <section class="panel ops-panel">
      <div class="panel-head"><div><h2>请求示例</h2><p>使用平台 API 根地址，并替换示例中的 API 密钥和 ProjectName。</p></div></div>
      ${helpCodeBlock("查询素材", curl)}
    </section>
  `;
  bindConsolePageLinks();
  bindHelpActions();
}

async function renderConsoleTokens() {
  view.innerHTML = tokenManagerHtml(state.consoleData.tokens, false);
  bindTokenFilters(renderConsoleTokens);
  bindTokenCreate("/console/api/api-tokens", render, false);
  bindTokenActions(render, "/console/api/api-tokens", state.consoleData.tokens);
}

async function renderConsoleRequests() {
  const filters = state.consoleRequestFilters;
  const page = await api(requestPageApiPath("/console/api/requests", filters, state.consoleRequestPaging));
  const requests = page.items;
  const summary = page.summary;
  const models = uniqueValues(state.consoleModels.map((item) => item.modelKey));
  const rows = requests.map((item) => ({
    ...item,
    requestType: item.protocol === "asset" ? "素材库" : "模型",
    requestTarget: item.protocol === "asset" ? `${item.assetLibraryKey || "未知素材库"}${item.assetAction ? ` · ${item.assetAction}` : ""}` : item.model,
    totalTokens: Number(item.inputTokens || 0) + Number(item.outputTokens || 0) + Number(item.cachedInputTokens || 0)
  }));
  view.innerHTML = `
    ${opsSummaryHtml([
      ["请求数量", summary.totalCount, `本页 ${requests.length}`],
      ["成功率", `${formatNumber(summary.successRate, 1)}%`, `${summary.failedCount} 次失败`],
      ["总令牌", formatInteger(summary.tokenCount), "筛选范围"],
      ["已扣积分", formatCredits(summary.capturedCredits), "筛选范围"]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head"><div><h2>请求日志</h2><p>查看本客户全部调用结果、错误与实际计费。</p></div></div>
      <form id="console-request-filters" class="filter-bar filter-compact-wide">
        <label>类型<select name="type"><option value="all">全部类型</option><option value="model" ${filters.type === "model" ? "selected" : ""}>模型请求</option><option value="asset" ${filters.type === "asset" ? "selected" : ""}>素材库请求</option></select></label>
        <label>状态<select name="status"><option value="all">全部状态</option><option value="error" ${filters.status === "error" ? "selected" : ""}>失败与拒绝</option>${["completed", "failed", "rejected", "processing", "received"].map((status) => `<option value="${status}" ${filters.status === status ? "selected" : ""}>${statusLabel(status)}</option>`).join("")}</select></label>
        <label>模型<select name="model"><option value="all">全部模型</option>${models.map((model) => `<option value="${escapeHtml(model)}" ${filters.model === model ? "selected" : ""}>${escapeHtml(model)}</option>`).join("")}</select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="请求 ID、接口或错误" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-console-request-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${table(rows, ["createdAt", "status", "requestType", "requestTarget", "endpoint", "durationMs", "capturedCredits"], requestActions, { pageSize: 100, tableKey: "console-requests-server" })}
      ${cursorPaginationHtml(page.pageInfo, state.consoleRequestPaging, rows.length)}
    </section>
  `;
  document.querySelector("#console-request-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.consoleRequestFilters = { type: form.get("type"), status: form.get("status"), model: form.get("model"), query: String(form.get("query") || "").trim() };
    resetCursorPaging(state.consoleRequestPaging);
    await renderConsoleRequests();
  });
  document.querySelector("#reset-console-request-filters")?.addEventListener("click", async () => {
    state.consoleRequestFilters = { type: "all", status: "all", model: "all", query: "" };
    resetCursorPaging(state.consoleRequestPaging);
    await renderConsoleRequests();
  });
  document.querySelectorAll("[data-request-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const request = requests.find((item) => item.id === button.dataset.requestDetail);
      if (request) showContentModal("请求详情", requestDetailHtml(request));
    });
  });
  bindCursorPagination(state.consoleRequestPaging, page.pageInfo, renderConsoleRequests);
}

async function renderConsoleTasks() {
  const filters = state.consoleTaskFilters;
  const page = await api(taskPageApiPath("/console/api/tasks", filters, state.consoleTaskPaging));
  const tasks = page.items;
  const summary = page.summary;
  const models = uniqueValues(state.consoleModels.map((item) => item.modelKey));
  const rows = tasks.map((item) => ({ ...item, durationMs: taskDuration(item), outputCount: item.outputs?.length ?? 0 }));
  view.innerHTML = `
    ${opsSummaryHtml([
      ["任务数量", summary.totalCount, `本页 ${tasks.length}`],
      ["处理中", summary.processingCount, "等待服务结果"],
      ["已完成", summary.completedCount, `${summary.failedCount} 个失败`],
      ["已扣积分", formatCredits(summary.capturedCredits), "筛选范围"]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head"><div><h2>生成任务</h2><p>查看文本调用、图片与视频异步任务的状态、任务 ID、实际输出数量与计费结果。</p></div></div>
      <form id="console-task-filters" class="filter-bar filter-compact-wide">
        <label>状态<select name="status"><option value="all">全部状态</option>${["processing", "completed", "failed"].map((status) => `<option value="${status}" ${filters.status === status ? "selected" : ""}>${statusLabel(status)}</option>`).join("")}</select></label>
        <label>模型<select name="model"><option value="all">全部模型</option>${models.map((model) => `<option value="${escapeHtml(model)}" ${filters.model === model ? "selected" : ""}>${escapeHtml(model)}</option>`).join("")}</select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="任务 ID、请求 ID 或错误" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-console-task-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${table(rows, ["createdAt", "status", "taskType", "model", "taskId", "outputCount", "durationMs", "capturedCredits"], taskActions, { pageSize: 100, tableKey: "console-tasks-server" })}
      ${cursorPaginationHtml(page.pageInfo, state.consoleTaskPaging, rows.length)}
    </section>
  `;
  document.querySelector("#console-task-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.consoleTaskFilters = { status: form.get("status"), model: form.get("model"), query: String(form.get("query") || "").trim() };
    resetCursorPaging(state.consoleTaskPaging);
    await renderConsoleTasks();
  });
  document.querySelector("#reset-console-task-filters")?.addEventListener("click", async () => {
    state.consoleTaskFilters = { status: "all", model: "all", query: "" };
    resetCursorPaging(state.consoleTaskPaging);
    await renderConsoleTasks();
  });
  document.querySelectorAll("[data-task-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const task = tasks.find((item) => item.id === button.dataset.taskDetail);
      if (task) showContentModal("任务详情", taskDetailHtml(task));
    });
  });
  bindCursorPagination(state.consoleTaskPaging, page.pageInfo, renderConsoleTasks);
}

async function renderConsoleUsage() {
  const rangeDays = state.consoleUsageRange === "all" ? null : Number(state.consoleUsageRange || 7);
  const analytics = await api(`/console/api/usage-analytics?range=${encodeURIComponent(state.consoleUsageRange)}`);
  const summary = analytics.summary;
  const totalTokens = Number(summary.inputTokens || 0) + Number(summary.outputTokens || 0) + Number(summary.cachedInputTokens || 0);
  const cachedTokens = Number(summary.cachedInputTokens || 0);
  const daily = analytics.daily;
  const breakdown = analytics.breakdown.map((item) => ({ ...item, successRate: `${formatNumber(item.successRate, 1)}%` }));
  view.innerHTML = `
    ${opsSummaryHtml([
      ["请求数量", summary.requestCount, rangeDays ? `最近 ${rangeDays} 天` : "全部时间"],
      ["总令牌", formatInteger(totalTokens), "含缓存输入"],
      ["缓存占比", `${formatNumber(totalTokens ? (cachedTokens / totalTokens) * 100 : 0, 1)}%`, `${formatInteger(cachedTokens)} 令牌`],
      ["已扣积分", formatCredits(summary.capturedCredits), "实际结算"]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head"><div><h2>用量趋势</h2><p>按日期查看请求、令牌和积分变化。</p></div><label class="range-control">时间范围<select id="console-usage-range"><option value="7" ${state.consoleUsageRange === "7" ? "selected" : ""}>最近 7 天</option><option value="30" ${state.consoleUsageRange === "30" ? "selected" : ""}>最近 30 天</option><option value="all" ${state.consoleUsageRange === "all" ? "selected" : ""}>全部时间</option></select></label></div>
      <div class="segmented-control usage-metric-tabs" role="tablist" aria-label="用量指标">
        ${[["requests", "请求"], ["tokens", "令牌"], ["credits", "积分"]].map(([value, label]) => `<button type="button" class="pricing-tab ${state.consoleUsageMetric === value ? "active" : ""}" data-console-usage-metric="${value}">${label}</button>`).join("")}
      </div>
      ${usageChartHtml(daily, state.consoleUsageMetric)}
    </section>
    <section class="panel ops-panel"><div class="panel-head"><div><h2>模型消耗</h2><p>比较各模型的请求量、令牌、成功率和实际扣费。</p></div></div>${table(breakdown, ["model", "requestCount", "successRate", "inputTokens", "outputTokens", "cachedInputTokens", "capturedCredits"])}</section>
  `;
  document.querySelector("#console-usage-range")?.addEventListener("change", async (event) => {
    state.consoleUsageRange = event.target.value;
    await renderConsoleUsage();
  });
  document.querySelectorAll("[data-console-usage-metric]").forEach((button) => {
    button.addEventListener("click", async () => {
      state.consoleUsageMetric = button.dataset.consoleUsageMetric;
      await renderConsoleUsage();
    });
  });
}

async function renderConsoleLedger() {
  const filters = state.consoleLedgerFilters;
  const page = await api(ledgerApiPath("/console/api/billing-ledger", filters, state.consoleLedgerPaging));
  const ledger = page.items;
  const summary = page.summary;
  const rows = ledgerWithRunningBalances(ledger).map((item) => ({ ...item, amountDisplay: ledgerAmountDisplay(item), reasonLabel: ledgerReasonLabel(item.reason), reference: item.taskId || item.apiRequestId || "账户调整" }));
  view.innerHTML = `
    ${opsSummaryHtml([
      [state.consoleData.account?.billingMode === "postpaid" ? "账户余额" : "可用余额", formatCredits(summary.balanceCredits), state.consoleData.account?.billingMode === "postpaid" ? "负数表示待结算应收" : state.consoleData.account?.name ?? "当前客户"],
      ["当前冻结", formatCredits(summary.reservedCredits), "等待结算"],
      ["本月流水", formatInteger(summary.entryCount), summary.period],
      ...ledgerConsumptionCards(summary.consumption)
    ])}
    <section class="panel ops-panel">
      <div class="panel-head"><div><h2>积分账单</h2><p>查看充值、冻结、扣费和释放的完整变动记录。</p></div></div>
      ${ledgerConsumptionNote()}
      <form id="console-ledger-filters" class="filter-bar filter-compact-wide">
        <label>类型<select name="entryType"><option value="all">全部类型</option>${["adjustment", "reserve", "capture", "release"].map((type) => `<option value="${type}" ${filters.entryType === type ? "selected" : ""}>${entryTypeLabel(type)}</option>`).join("")}</select></label>
        <label class="filter-search">精确查找<input name="query" value="${escapeHtml(filters.query)}" placeholder="流水、请求或任务 ID" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-console-ledger-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${table(rows, ["createdAt", "entryType", "amountDisplay", "runningBalance", "reasonLabel", "reference", "status"], ledgerActions, { pageSize: 100, tableKey: "console-ledger-server" })}
      ${cursorPaginationHtml(page.pageInfo, state.consoleLedgerPaging, rows.length)}
    </section>
  `;
  document.querySelector("#console-ledger-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.consoleLedgerFilters = { entryType: form.get("entryType"), query: String(form.get("query") || "").trim() };
    resetCursorPaging(state.consoleLedgerPaging);
    await renderConsoleLedger();
  });
  document.querySelector("#reset-console-ledger-filters")?.addEventListener("click", async () => {
    state.consoleLedgerFilters = { entryType: "all", query: "" };
    resetCursorPaging(state.consoleLedgerPaging);
    await renderConsoleLedger();
  });
  document.querySelectorAll("[data-ledger-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const entry = ledger.find((item) => item.id === button.dataset.ledgerDetail);
      if (entry) showContentModal("账单详情", ledgerDetailHtml(entry));
    });
  });
  bindCursorPagination(state.consoleLedgerPaging, page.pageInfo, renderConsoleLedger);
}

async function renderHelp() {
  const origin = window.location.origin;
  const openAiBaseUrl = `${origin}/v1`;
  const availableModels = isAdmin() ? saleableModels() : state.consoleModels;
  const availableAssetLibraries = (isAdmin() ? state.assetLibraries : state.consoleAssetLibraries).filter((library) => library.enabled);
  const helpModels = availableModels.map((model) => ({ ...model, protocol: helpModelProtocol(model) }));
  const chatModel = helpModels.find((model) => model.protocol === "openai-chat-compatible")?.modelKey ?? "your-openai-chat-model-id";
  const responsesModel = helpModels.find((model) => model.protocol === "openai-responses")?.modelKey ?? "your-openai-responses-model-id";
  const anthropicModel = helpModels.find((model) => model.protocol === "anthropic-messages")?.modelKey ?? "your-anthropic-model-id";
  const rightApiImageModel = helpModels.find((model) => model.channel?.requestMapping?.strategy === "rightapi-images")?.modelKey ?? "your-rightapi-image-model-id";
  const genericImageModel = helpModels.find((model) => model.channel?.requestMapping?.strategy === "openai-images-async")?.modelKey ?? "your-openai-images-model-id";
  const tencentImageModel = helpModels.find((model) => model.channel?.requestMapping?.strategy === "tencent-vod-aigc-image")?.modelKey ?? "your-tencent-vod-image-model-id";
  const videoModel = helpModels.find((model) => model.capability === "video")?.modelKey ?? "your-video-model-id";
  const yikeVideoModel = helpModels.find((model) => model.channel?.requestMapping?.strategy === "aliyun-yike-video")?.modelKey ?? "your-yike-video-model-id";
  const assetProjectKey = availableAssetLibraries[0]?.projectKey ?? "your-platform-project-name";
  const modelRows = helpModels.slice(0, 8).map((model) => ({
    ...model,
    pricingSummary: model.pricing ? pricingSummary(model.pricing) : "未定价"
  }));
  const modelsCurl = [
    `curl --request GET \\`,
    `  --url ${origin}/v1/models \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥'`
  ].join("\n");
  const chatCurl = [
    `curl --request POST \\`,
    `  --url ${origin}/v1/chat/completions \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥' \\`,
    `  --header 'Content-Type: application/json' \\`,
    `  --data '${JSON.stringify({ model: chatModel, messages: [{ role: "user", content: "你好，请介绍一下你自己" }], stream: false }, null, 2)}'`
  ].join("\n");
  const responsesCurl = [
    `curl --request POST \\`,
    `  --url ${origin}/v1/responses \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥' \\`,
    `  --header 'Content-Type: application/json' \\`,
    `  --data '${JSON.stringify({ model: responsesModel, input: "请用三句话总结今天的工作", max_output_tokens: 512 }, null, 2)}'`
  ].join("\n");
  const anthropicCurl = [
    `curl --request POST \\`,
    `  --url ${origin}/v1/messages \\`,
    `  --header 'x-api-key: sk-gw-替换为你的密钥' \\`,
    `  --header 'Content-Type: application/json' \\`,
    `  --data '${JSON.stringify({ model: anthropicModel, max_tokens: 512, messages: [{ role: "user", content: "你好" }] }, null, 2)}'`
  ].join("\n");
  const openAiPython = [
    `from openai import OpenAI`,
    ``,
    `client = OpenAI(`,
    `    api_key="sk-gw-替换为你的密钥",`,
    `    base_url="${openAiBaseUrl}",`,
    `)`,
    ``,
    `response = client.chat.completions.create(`,
    `    model="${chatModel}",`,
    `    messages=[{"role": "user", "content": "你好"}],`,
    `)`,
    `print(response.choices[0].message.content)`
  ].join("\n");
  const environmentConfig = [
    `export OPENAI_API_KEY="sk-gw-替换为你的密钥"`,
    `export OPENAI_BASE_URL="${openAiBaseUrl}"`,
    ``,
    `export ANTHROPIC_API_KEY="sk-gw-替换为你的密钥"`,
    `export ANTHROPIC_BASE_URL="${origin}"`
  ].join("\n");
  const genericImageCreateCurl = [
    `curl --request POST \\`,
    `  --url ${origin}/v1/images/generations \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥' \\`,
    `  --header 'Content-Type: application/json' \\`,
    `  --data '${JSON.stringify({ model: genericImageModel, prompt: "参考产品图生成一张高端棚拍主图", reference_images: ["https://example.com/reference.png"], ratio: "16:9", n: 1, response_format: "url", async: true }, null, 2)}'`
  ].join("\n");
  const rightApiImageCreateCurl = [
    `curl --request POST \\`,
    `  --url ${origin}/v1/images/generations \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥' \\`,
    `  --header 'Content-Type: application/json' \\`,
    `  --data '${JSON.stringify({ model: rightApiImageModel, prompt: "参考产品图生成一张高端棚拍主图", image: ["https://example.com/reference.png"], n: 1, size: "1:1", imageSize: "1K", async: true }, null, 2)}'`
  ].join("\n");
  const tencentImageCreateCurl = [
    `curl --request POST \\`,
    `  --url ${origin}/v1/images/generations \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥' \\`,
    `  --header 'Content-Type: application/json' \\`,
    `  --data '${JSON.stringify({ model: tencentImageModel, Prompt: "<<<image_1>>> 参考图片生成", reference_images: ["https://example.com/reference.png"], OutputConfig: { StorageMode: "Temporary", Resolution: "1K", AspectRatio: "1:1", OutputImageCount: 1 } }, null, 2)}'`
  ].join("\n");
  const imageQueryCurl = [
    `curl --request GET \\`,
    `  --url ${origin}/v1/tasks/替换为任务ID \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥'`
  ].join("\n");
  const videoCreateCurl = [
    `curl --request POST \\`,
    `  --url ${origin}/v1/videos/generations \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥' \\`,
    `  --header 'Content-Type: application/json' \\`,
    `  --data '${JSON.stringify({ model: videoModel, content: [{ type: "text", text: "一只金毛犬在金色麦田中奔跑，电影级运镜" }], resolution: "720p", ratio: "16:9", duration: 5 }, null, 2)}'`
  ].join("\n");
  const videoQueryCurl = [
    `curl --request GET \\`,
    `  --url ${origin}/v1/tasks/替换为任务ID \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥'`
  ].join("\n");
  const yikeVideoCreateCurl = [
    `curl --request POST \\`,
    `  --url ${origin}/v1/videos/generations \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥' \\`,
    `  --header 'Content-Type: application/json' \\`,
    `  --data '${JSON.stringify({
      model: yikeVideoModel,
      JobType: "TextToVideo",
      Input: { Prompt: "一只金毛犬在金色麦田中奔跑，电影级运镜" },
      Resolution: "720P",
      AspectRatio: "16:9",
      Duration: 5,
      N: 1
    }, null, 2)}'`
  ].join("\n");
  const assetLibrariesCurl = [
    `curl --request GET \\`,
    `  --url ${origin}/v1/asset-libraries \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥'`
  ].join("\n");
  const assetRequestCurl = [
    `curl --request POST \\`,
    `  --url '${origin}/?Action=ListAssets&Version=2024-01-01' \\`,
    `  --header 'Authorization: Bearer sk-gw-替换为你的密钥' \\`,
    `  --header 'Content-Type: application/json' \\`,
    `  --data '${JSON.stringify({ ProjectName: assetProjectKey }, null, 2)}'`
  ].join("\n");

  view.innerHTML = `
    <div class="help-shell">
      <section class="help-header">
        <div>
          <span class="help-kicker">${isAdmin() ? "管理员与客户接入指南" : "客户 API 接入指南"}</span>
          <h2>只替换 Base URL 和 API 密钥即可接入</h2>
          <p>${isAdmin() ? "文本模型使用标准兼容路径；图片、视频与素材服务使用各自固定入口。" : "使用统一账号、API 密钥和服务地址调用当前账户已开通的能力。"}</p>
        </div>
        <div class="help-base-list">
          ${helpEndpointHtml("OpenAI Base URL", openAiBaseUrl)}
          ${helpEndpointHtml("Anthropic Base URL", origin)}
          ${helpEndpointHtml("平台 API 根地址", origin)}
        </div>
      </section>

      <nav class="help-toc" aria-label="帮助目录">
        <a href="#help-start">快速接入</a>
        <a href="#help-text">文本模型</a>
        <a href="#help-image">图片模型</a>
        <a href="#help-video">视频模型</a>
        <a href="#help-assets">素材库</a>
        <a href="#help-errors">常见错误</a>
        ${isAdmin() ? `<a href="#help-admin">管理员配置</a>` : ""}
      </nav>

      <section id="help-start" class="panel ops-panel help-section">
        <div class="panel-head"><div><h2>快速接入</h2><p>先创建平台 API 密钥，再查询当前密钥真正可调用的模型。</p></div><button class="secondary" data-help-page="${isAdmin() ? "tokens" : "consoleTokens"}">打开 API 密钥</button></div>
        <ol class="help-steps">
          <li><span>1</span><div><strong>创建 API 密钥</strong><p>选择允许模型、预算、RPM、并发和 IP 白名单。密钥原文只展示一次。</p></div></li>
          <li><span>2</span><div><strong>替换 Base URL</strong><p>OpenAI 客户端填写 <code>${escapeHtml(openAiBaseUrl)}</code>，Anthropic 客户端填写 <code>${escapeHtml(origin)}</code>。</p></div></li>
          <li><span>3</span><div><strong>先查询模型</strong><p><code>/v1/models</code> 只返回该密钥允许、已启用且已有生效定价的模型。</p></div></li>
        </ol>
        <div class="help-section-body">
          ${helpCodeBlock("查询可用模型", modelsCurl)}
          <div class="help-models-head"><div><h3>${isAdmin() ? "当前平台可售模型" : "当前账户可用模型"}</h3><p>具体 API 密钥还会受到自身模型白名单限制。</p></div></div>
          ${table(modelRows, ["displayName", "modelKey", "capability", "protocol", "pricingSummary"], null, { tableKey: "help-models", pageSize: 8 })}
        </div>
      </section>

      <section id="help-text" class="panel ops-panel help-section">
        <div class="panel-head"><div><h2>文本模型请求</h2><p>使用标准兼容路径；请求中的 <code>model</code> 必须填写平台模型 ID。</p></div></div>
        <div class="help-note"><strong>${isAdmin() ? "请求处理" : "请求规范"}</strong><span>${isAdmin() ? "平台按模型配置处理认证和目标模型，其余请求字段遵循对应接口规范。" : "除 model 使用平台模型 ID 外，请按对应接口规范传入请求体；请求中不要携带其他服务密钥或 Base URL。"}</span></div>
        <div class="help-code-grid">
          ${helpCodeBlock("OpenAI Chat Completions", chatCurl)}
          ${helpCodeBlock("OpenAI Responses / Codex", responsesCurl)}
          ${helpCodeBlock("Anthropic Messages", anthropicCurl)}
          ${helpCodeBlock("OpenAI Python SDK", openAiPython)}
          ${helpCodeBlock("环境变量配置", environmentConfig)}
        </div>
      </section>

      <section id="help-image" class="panel ops-panel help-section">
        <div class="panel-head"><div><h2>图片模型与任务查询</h2><p>顶层 model 使用平台模型 ID，其余 JSON 字段按该图片渠道协议填写。</p></div></div>
        <div class="help-section-body help-code-grid">
          ${helpCodeBlock("URL 参考图请求", rightApiImageCreateCurl)}
          ${helpCodeBlock("OpenAI Images 兼容请求", genericImageCreateCurl)}
          ${helpCodeBlock("腾讯 VOD 图片请求", tencentImageCreateCurl)}
          ${helpCodeBlock("查询图片任务", imageQueryCurl)}
        </div>
        <div class="help-note"><strong>请求与计费</strong><span>URL 参考图由平台安全下载并转换为上游所需格式；通用渠道只替换 model 和上游认证；腾讯渠道覆盖 SubAppId、ModelName 与 ModelVersion。成功后统一按有效图片张数结算。</span></div>
      </section>

      <section id="help-video" class="panel ops-panel help-section">
        <div class="panel-head"><div><h2>视频模型与任务查询</h2><p>创建任务后，由调用方使用接口返回的任务 ID 主动查询状态。</p></div></div>
        <div class="help-section-body help-code-grid">
          ${helpCodeBlock("创建视频任务", videoCreateCurl)}
          ${helpCodeBlock("阿里云 Yike 视频任务", yikeVideoCreateCurl)}
          ${helpCodeBlock("查询视频任务", videoQueryCurl)}
        </div>
        <div class="help-note"><strong>响应处理</strong><span>${isAdmin() ? "创建和查询结果按服务配置返回，并记录成功/失败、失败消息、任务 ID 和计费信息。Yike 请求只覆盖上游 Model，其余业务字段按 RPC 参数转发。" : "创建与查询接口按服务协议返回结果，平台会记录状态、任务 ID 和计费信息。Yike 请求只覆盖上游 Model，其余业务字段按 RPC 参数转发。"}</span></div>
      </section>

      <section id="help-assets" class="panel ops-panel help-section">
        <div class="panel-head"><div><h2>${isAdmin() ? "素材库接口配置" : "素材库接口"}</h2><p>${isAdmin() ? "后台配置服务地址与 ProjectName 映射；调用方使用平台 ProjectName 和对应接口参数。" : "使用平台 ProjectName 调用素材库；Path、Action、Version 与请求体字段遵循对应接口规范。"}</p></div><button class="secondary" data-help-page="${isAdmin() ? "assetLibraries" : "consoleAssetLibraries"}">查看素材库</button></div>
        <div class="help-code-grid">
          ${helpCodeBlock("查询当前密钥可用素材库", assetLibrariesCurl)}
          ${helpCodeBlock("调用素材库接口", assetRequestCurl)}
        </div>
        <div class="help-note"><strong>权限与计费</strong><span>素材请求不扣积分，但会计入请求次数，并受 API 密钥的 RPM、并发、IP 白名单和素材库范围限制。</span></div>
      </section>

      <section id="help-errors" class="panel ops-panel help-section">
        <div class="panel-head"><div><h2>常见错误</h2><p>先根据错误码定位权限、模型、定价或余额问题，再到请求页查看完整记录。</p></div><button class="secondary" data-help-page="${isAdmin() ? "requests" : "consoleRequests"}">打开请求记录</button></div>
        <div class="table-wrap help-error-table"><table><thead><tr><th>错误码</th><th>含义</th><th>处理方法</th></tr></thead><tbody>
          ${helpErrorRow("missing_api_token / invalid_api_token", "未携带平台密钥或密钥无效", "使用 Authorization: Bearer sk-gw-... 或 x-api-key。")}
          ${helpErrorRow("account_inactive", "客户账号已暂停", "管理员在客户页启用账号。")}
          ${helpErrorRow("model_not_found / model_denied", "模型不存在或密钥无权使用", "先请求 /v1/models，并检查密钥模型白名单。")}
          ${helpErrorRow("pricing_missing", "模型没有生效定价", "管理员为该模型创建并启用定价规则。")}
          ${helpErrorRow("pricing_parameter_out_of_range", "图片或视频参数没有对应的计价项", "检查参数的大小写、层级和取值；文本模型只按 Token 计费，不使用参数倍率。")}
          ${helpErrorRow("pricing_configuration_invalid", "当前定价规则存在非法倍率或计费配置", "暂停该模型售卖，修正定价规则后再启用；平台不会按默认 1 倍继续扣费。")}
          ${helpErrorRow("insufficient_credits", "预付费余额不足", "管理员充值或降低本次请求的预计消耗。")}
          ${isAdmin() ? helpErrorRow("model_service_unavailable", "模型服务不可用", "检查渠道状态、Base URL 和服务密钥。") : helpErrorRow("model_service_unavailable", "模型服务暂不可用", "稍后重试；持续失败时联系管理员。")}
          ${helpErrorRow("project_name_required / asset_library_not_found", "缺少平台 ProjectName 或素材库不存在", "先请求 /v1/asset-libraries，并使用返回的 project_name。")}
          ${helpErrorRow("asset_library_denied / asset_library_disabled", "密钥无素材库权限或素材库已停用", "检查 API 密钥的素材库范围，或联系管理员启用素材库。")}
        </tbody></table></div>
      </section>

      ${isAdmin() ? adminHelpHtml() : ""}
    </div>
  `;
  bindHelpActions();
}

function adminHelpHtml() {
  return `
    <section id="help-admin" class="panel ops-panel help-section">
      <div class="panel-head"><div><h2>管理员配置顺序</h2><p>按照依赖顺序配置，能避免模型已创建但客户仍查询不到的情况。</p></div></div>
      <ol class="help-admin-flow">
        <li><span>1</span><div><strong>文本渠道</strong><p>填写上游 Base URL、鉴权方式和密钥，再批量挂载平台模型 ID 与上游模型 ID。</p><button class="secondary" data-help-page="textChannels">打开文本渠道</button></div></li>
        <li><span>2</span><div><strong>图片与视频模型</strong><p>图片配置腾讯 TC3 渠道与正式模型预设；视频配置固定创建和任务查询路径。</p><button class="secondary" data-help-page="models">打开模型</button></div></li>
        <li><span>3</span><div><strong>模型定价</strong><p>文本按每百万令牌计费；图片按有效张数计费；视频按请求、秒或分钟计费。</p><button class="secondary" data-help-page="pricing">打开定价</button></div></li>
        <li><span>4</span><div><strong>素材库</strong><p>创建平台 ProjectName，绑定固定渠道与上游 ProjectName；素材调用不进入模型定价。</p><button class="secondary" data-help-page="assetLibraries">打开素材库</button></div></li>
        <li><span>5</span><div><strong>客户与权限</strong><p>创建客户登录账号、调整余额、绑定计费分组，再配置模型与素材库权限。</p><button class="secondary" data-help-page="accounts">打开客户</button></div></li>
      </ol>
      <div class="help-checklist">
        <h3>上线前检查</h3>
        <label><input type="checkbox" />渠道状态为可用，上游密钥已保存</label>
        <label><input type="checkbox" />平台模型 ID 唯一；文本模型可配置多渠道自动路由</label>
        <label><input type="checkbox" />模型已有生效定价，可出现在 <code>/v1/models</code></label>
        <label><input type="checkbox" />客户已启用，余额、计费分组和登录账号正确</label>
        <label><input type="checkbox" />API 密钥允许目标模型，预算、限流和 IP 白名单合理</label>
        <label><input type="checkbox" />素材库的平台 ProjectName 唯一，渠道与上游 ProjectName 映射正确</label>
        <label><input type="checkbox" />使用客户密钥完成一次真实请求，并在请求与账本页核对结果</label>
      </div>
    </section>
  `;
}

function helpEndpointHtml(label, value) {
  return `<div><span>${escapeHtml(label)}</span><code>${escapeHtml(value)}</code><button class="secondary" type="button" data-copy-code="${escapeHtml(encodeURIComponent(value))}">复制</button></div>`;
}

function helpModelProtocol(model) {
  if (model.protocol) return model.protocol;
  if (model.capability === "image") return "image-task";
  if (model.capability === "video") return "video-task";
  const strategy = String(model.channel?.requestMapping?.strategy ?? "");
  if (["openai-responses", "anthropic-messages", "openai-chat-compatible"].includes(strategy)) return strategy;
  const endpoint = String(model.channel?.endpoint ?? "");
  if (endpoint.includes("/messages")) return "anthropic-messages";
  if (endpoint.includes("/responses")) return "openai-responses";
  return "openai-chat-compatible";
}

function helpCodeBlock(label, code) {
  return `<div class="help-code-block"><div class="help-code-head"><strong>${escapeHtml(label)}</strong><button class="secondary" type="button" data-copy-code="${escapeHtml(encodeURIComponent(code))}">复制</button></div><pre><code>${escapeHtml(code)}</code></pre></div>`;
}

function helpErrorRow(code, meaning, action) {
  return `<tr><td><code>${escapeHtml(code)}</code></td><td>${escapeHtml(meaning)}</td><td>${escapeHtml(action)}</td></tr>`;
}

function bindHelpActions() {
  document.querySelectorAll("[data-help-page]").forEach((button) => {
    button.addEventListener("click", async () => {
      state.page = button.dataset.helpPage;
      await render();
    });
  });
  document.querySelectorAll("[data-copy-code]").forEach((button) => {
    button.addEventListener("click", async () => {
      const originalLabel = button.textContent;
      try {
        await copyTextToClipboard(decodeURIComponent(button.dataset.copyCode));
        button.textContent = "已复制";
      } catch {
        button.textContent = "复制失败";
      }
      window.setTimeout(() => {
        button.textContent = originalLabel;
      }, 1600);
    });
  });
}

async function copyTextToClipboard(value) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Fall back for embedded browsers that deny the Clipboard API.
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("copy_failed");
}

function bindConsolePageLinks() {
  document.querySelectorAll("[data-console-page]").forEach((button) => {
    button.addEventListener("click", async () => {
      state.page = button.dataset.consolePage;
      await render();
    });
  });
}

function tokenManagerHtml(tokens, withAccountSelect) {
  const filters = state.tokenFilters;
  const selectedAccount = withAccountSelect ? state.accounts.find((account) => account.id === state.selectedAccountId) : state.consoleData?.account;
  const saleableModelCount = saleableModels().length;
  const canCreate = (!withAccountSelect || Boolean(state.selectedAccountId)) && selectedAccount?.status !== "suspended" && selectedAccount?.status !== "deleted" && saleableModelCount > 0;
  const normalizedTokens = tokenRows(tokens);
  const rows = normalizedTokens.filter((token) => {
    if (filters.status !== "all" && token.status !== filters.status) return false;
    return matchesQuery(filters.query, [token.name, token.tokenPrefix, token.modelScopeSummary, token.assetLibraryScopeSummary, token.rateLimitSummary]);
  });
  const activeTokens = normalizedTokens.filter((token) => token.status === "active").length;
  const usedTokens = tokens.filter((token) => token.lastUsedAt).length;
  return `
    ${opsSummaryHtml([
      ["密钥数量", tokens.length, `${activeTokens} 个启用`],
      ["已有调用", usedTokens, "至少使用过一次"],
      ["可售模型", saleableModelCount, "可分配给密钥"],
      ["筛选结果", rows.length, selectedAccount?.name ?? "当前客户"]
    ])}
    <section class="panel ops-panel">
      <div class="panel-head">
        <div><h2>API 密钥</h2><p>每个密钥独立维护模型、素材库、预算、限流和 IP 白名单，原文只展示一次。</p></div>
        <button id="open-token-modal" ${canCreate ? "" : "disabled"}>新建密钥</button>
      </div>
      <form id="token-filters" class="filter-bar filter-token">
        ${withAccountSelect ? `<label>客户${accountSelect()}</label>` : ""}
        <label>状态<select name="status"><option value="all">全部状态</option>${["active", "revoked", "expired"].map((status) => `<option value="${status}" ${filters.status === status ? "selected" : ""}>${statusLabel(status)}</option>`).join("")}</select></label>
        <label class="filter-search">搜索<input name="query" value="${escapeHtml(filters.query)}" placeholder="密钥名称或前缀" /></label>
        <div class="filter-actions"><button type="submit">筛选</button><button id="reset-token-filters" class="secondary" type="button">重置</button></div>
      </form>
      ${withAccountSelect && !state.selectedAccountId ? `<div class="empty-state compact"><strong>还没有客户</strong><p>先创建一个启用客户，再为客户创建 API 密钥。</p></div>` : ""}
      ${saleableModelCount === 0 ? `<div class="account-notice"><strong>暂无可售模型</strong><span>先启用模型并配置生效定价，之后才能创建 API 密钥。</span></div>` : ""}
      ${selectedAccount && selectedAccount.status !== "active" ? `<div class="account-notice danger"><strong>客户已暂停</strong><span>可以查看和撤销现有密钥，但不能创建、编辑或轮换。</span></div>` : ""}
      ${table(rows, ["name", "tokenPrefix", "status", "modelScopeSummary", "assetLibraryScopeSummary", "rateLimitSummary", "budgetSummary", "lastUsedAt"], tokenActions)}
    </section>
  `;
}

function bindTokenFilters(afterFilter) {
  document.querySelector("#token-filters")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    state.tokenFilters = { status: form.get("status"), query: String(form.get("query") || "").trim() };
    await afterFilter();
  });
  document.querySelector("#reset-token-filters")?.addEventListener("click", async () => {
    state.tokenFilters = { status: "all", query: "" };
    await afterFilter();
  });
}

function customerDetailHtml(detail, activeTab = "overview") {
  const account = detail.account;
  const loginUser = detail.users.find((user) => user.role === "account_admin") ?? null;
  const normalizedTab = activeTab === "members" ? "login" : activeTab;
  const billingGroup = detail.billingGroup;
  const credit = detail.credit || {};
  const usage = detail.usageSummary || {};
  const canOperate = account.status === "active";
  const toggleLabel = canOperate ? "暂停" : "启用";
  const nextStatus = canOperate ? "suspended" : "active";
  const balanceLabel = account.billingMode === "postpaid" ? "账户余额" : "可用余额";
  const tabs = [
    ["overview", "概况"],
    ["login", "登录账号"],
    ["tokens", `密钥 ${detail.tokens.length}`],
    ["requests", `请求 ${detail.requests.length}`],
    ["tasks", `任务 ${detail.tasks.length}`],
    ["ledger", "账本"]
  ];
  const tabContent = {
    overview: `
      <div class="customer-profile-actions">
        <div><strong>${escapeHtml(account.name)}</strong><p>${statusLabel(account.status)} · ${billingModeLabel(account.billingMode)} · ${billingGroup ? `${escapeHtml(billingGroup.name)} ${billingMultiplierLabel(billingGroup.billingMultiplier)}${billingGroup.status === "disabled" ? "（已停用）" : ""}` : "默认原价"}</p></div>
        <div class="actions"><button class="secondary" data-edit-account="${account.id}">编辑资料</button>${loginUser ? `<button class="secondary" data-reset-customer-password="${account.id}">重置登录密码</button>` : `<button class="secondary" data-create-customer-login="${account.id}">创建登录账号</button>`}<button class="secondary" data-adjust-balance="${account.id}">调整余额</button><button class="${canOperate ? "danger" : "secondary"}" data-toggle-account="${account.id}" data-next-status="${nextStatus}">${toggleLabel}</button></div>
      </div>
      ${detailGridHtml([
        ["客户账号 ID", account.id],
        ["账号状态", statusLabel(account.status), true],
        ["计费方式", billingModeLabel(account.billingMode)],
        ["计费分组", billingGroup ? billingGroup.name : "默认原价"],
        ["计费倍率", billingMultiplierLabel(billingGroup?.billingMultiplier ?? 1)],
        ["本月请求", formatInteger(usage.requests ?? 0)],
        ["本月消费", formatCredits(usage.capturedCredits ?? 0)],
        ["当前冻结", formatCredits(credit.reservedCredits ?? 0)]
      ])}
    `,
    login: loginUser
      ? `
        <div class="customer-tab-head"><div><h3>客户登录账号</h3><p>每个客户仅有一个网页登录账号，调用权限由 API 密钥独立控制。</p></div><div class="actions"><button class="secondary" data-edit-customer-login="${loginUser.id}">编辑账号</button><button class="secondary" data-reset-customer-password="${account.id}">重置密码</button><button class="${loginUser.status === "active" ? "danger" : "secondary"}" data-toggle-customer-login="${loginUser.id}" data-next-status="${loginUser.status === "active" ? "disabled" : "active"}">${loginUser.status === "active" ? "停用账号" : "启用账号"}</button></div></div>
        <div class="customer-login-identity">
          <div class="customer-login-avatar" aria-hidden="true">${escapeHtml((loginUser.name || loginUser.email || "客").slice(0, 1).toUpperCase())}</div>
          <div><strong>${escapeHtml(loginUser.name)}</strong><span>${escapeHtml(loginUser.email)}</span></div>
          <span class="badge ${statusClass(loginUser.status)}">${statusLabel(loginUser.status)}</span>
        </div>
        ${detailGridHtml([
          ["登录邮箱", loginUser.email],
          ["账号姓名", loginUser.name],
          ["账号状态", `<span class="badge ${statusClass(loginUser.status)}">${statusLabel(loginUser.status)}</span>`, true],
          ["最近登录", loginUser.lastLoginAt ? formatDate(loginUser.lastLoginAt) : "尚未登录"],
          ["创建时间", formatDate(loginUser.createdAt)],
          ["权限方式", "API 密钥控制"]
        ])}
        <div class="customer-login-note"><strong>权限边界</strong><span>网页登录账号只用于查看本客户数据和管理自己的 API 密钥；模型范围、预算、限流和 IP 白名单均在各 API 密钥中配置。</span></div>
      `
      : `
        <div class="customer-tab-head"><div><h3>客户登录账号</h3><p>每个客户仅能创建一个网页登录账号。</p></div><button data-create-customer-login="${account.id}">创建登录账号</button></div>
        <div class="empty-state customer-login-empty"><strong>尚未配置登录账号</strong><p>创建后，客户可以登录控制台查看自己的余额、用量、请求和 API 密钥。</p></div>
    `,
    tokens: `
      <div class="customer-tab-head"><div><h3>API 密钥</h3><p>密钥权限、预算和限流独立维护，原文只在创建或轮换后展示一次。</p></div><button id="open-customer-token" ${canOperate ? "" : "disabled"}>新建密钥</button></div>
      ${table(tokenRows(detail.tokens), ["name", "tokenPrefix", "status", "modelScopeSummary", "rateLimitSummary", "budgetSummary", "lastUsedAt"], tokenActions, { tableKey: `customer:${account.id}:tokens`, context: "customer", accountId: account.id, customerTab: "tokens" })}
    `,
    requests: `
      <div class="customer-tab-head"><div><h3>最近请求</h3><p>最多展示最近 50 条客户调用记录。</p></div></div>
      ${table(detail.requests.map((item) => ({ ...item, totalTokens: Number(item.inputTokens || 0) + Number(item.outputTokens || 0) + Number(item.cachedInputTokens || 0) })), ["createdAt", "status", "model", "endpoint", "durationMs", "totalTokens", "capturedCredits"], requestActions, { tableKey: `customer:${account.id}:requests`, context: "customer", accountId: account.id, customerTab: "requests" })}
    `,
    tasks: `
      <div class="customer-tab-head"><div><h3>最近任务</h3><p>文本调用和视频异步任务统一记录。</p></div></div>
      ${table(detail.tasks.map((item) => ({ ...item, durationMs: taskDuration(item) })), ["createdAt", "status", "taskType", "model", "providerTaskId", "durationMs", "capturedCredits"], taskActions, { tableKey: `customer:${account.id}:tasks`, context: "customer", accountId: account.id, customerTab: "tasks" })}
    `,
    ledger: `
      <div class="customer-tab-head"><div><h3>余额账本</h3><p>全部历史流水按时间倒序分页展示，每页 ${detail.ledgerPageInfo.limit} 条。</p></div></div>
      ${opsSummaryHtml(ledgerConsumptionCards(detail.ledgerSummary?.consumption))}
      ${ledgerConsumptionNote()}
      ${table(
        ledgerWithRunningBalances(detail.ledger).map((item) => ({ ...item, customerName: account.name, amountDisplay: ledgerAmountDisplay(item), reasonLabel: ledgerReasonLabel(item.reason), reference: item.taskId || item.apiRequestId || "账户调整" })),
        ["createdAt", "entryType", "amountDisplay", "runningBalance", "reasonLabel", "reference", "status"],
        ledgerActions,
        { pageSize: detail.ledgerPageInfo.limit, tableKey: `customer:${account.id}:ledger-server` }
      )}
      ${cursorPaginationHtml(detail.ledgerPageInfo, state.customerLedgerPaging, detail.ledger.length)}
    `
  }[normalizedTab] ?? "";
  return `
    <div class="customer-detail-shell">
      <section class="customer-balance-strip">
        <div><span>${balanceLabel}</span><strong>${formatCredits(credit.balanceCredits ?? 0)}</strong></div>
        <div><span>冻结积分</span><strong>${formatCredits(credit.reservedCredits ?? 0)}</strong></div>
        <div><span>本月消费</span><strong>${formatCredits(usage.capturedCredits ?? 0)}</strong></div>
        <div><span>本月请求</span><strong>${formatInteger(usage.requests ?? 0)}</strong></div>
      </section>
      <div class="segmented-control customer-detail-tabs" role="tablist" aria-label="客户详情">
        ${tabs.map(([value, label]) => `<button type="button" class="pricing-tab ${normalizedTab === value ? "active" : ""}" data-customer-tab="${value}">${escapeHtml(label)}</button>`).join("")}
      </div>
      <section class="customer-tab-content">${tabContent}</section>
    </div>
  `;
}

async function openCustomerDetail(accountId, tab = state.customerDetailTab || "overview") {
  const normalizedTab = tab === "members" ? "login" : tab;
  const paging = state.customerLedgerPaging;
  if (paging.accountId !== accountId) {
    resetCursorPaging(paging);
    paging.accountId = accountId;
  }
  state.selectedCustomerId = accountId;
  state.selectedAccountId = accountId;
  state.customerDetailTab = normalizedTab;
  const params = new URLSearchParams({ ledgerLimit: "20" });
  if (normalizedTab === "ledger" && paging.cursor) params.set("ledgerCursor", paging.cursor);
  const detail = await api(`/admin/api/customers/${accountId}?${params.toString()}`);
  showContentModal("客户详情", customerDetailHtml(detail, normalizedTab), () => bindCustomerDetailActions(accountId, detail, normalizedTab));
}

function bindCustomerDetailActions(accountId, detail, activeTab) {
  if (activeTab === "ledger") {
    bindCursorPagination(state.customerLedgerPaging, detail.ledgerPageInfo, () => openCustomerDetail(accountId, "ledger"), document.querySelector(".customer-detail-shell"));
  }
  document.querySelectorAll("[data-customer-tab]").forEach((button) => {
    button.addEventListener("click", () => openCustomerDetail(accountId, button.dataset.customerTab));
  });
  document.querySelectorAll("[data-adjust-balance]").forEach((button) => {
    button.addEventListener("click", () => {
      const account = state.accounts.find((item) => item.id === button.dataset.adjustBalance);
      if (!account) return;
      openBalanceAdjustmentModal(account, async () => {
        await loadShared();
        await openCustomerDetail(accountId, activeTab);
      });
    });
  });
  document.querySelectorAll("[data-reset-customer-password]").forEach((button) => {
    button.addEventListener("click", () => {
      const loginUser = detail.users.find((user) => user.role === "account_admin");
      if (!loginUser) return;
      openCustomerPasswordResetModal(detail.account, loginUser, async () => {
        await openCustomerDetail(accountId, activeTab);
      });
    });
  });
  document.querySelectorAll("[data-create-customer-login]").forEach((button) => {
    button.addEventListener("click", () => {
      showModal("创建客户登录账号", customerUserFormHtml(accountId), async (form) => {
        await api("/admin/api/users", { method: "POST", body: JSON.stringify(customerUserPayload(new FormData(form))) });
        closeModal();
        await openCustomerDetail(accountId, "overview");
      });
    });
  });
  document.querySelectorAll("[data-edit-account]").forEach((button) => {
    button.addEventListener("click", () => {
      showModal("编辑客户", customerEditFormHtml(detail.account), async (form) => {
        await api(`/admin/api/accounts/${accountId}`, { method: "PATCH", body: JSON.stringify(customerEditPayload(new FormData(form))) });
        closeModal();
        await openCustomerDetail(accountId, "overview");
      }, "保存");
    });
  });
  document.querySelectorAll("[data-toggle-account]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextStatus = button.dataset.nextStatus;
      showConfirmModal(nextStatus === "active" ? "启用客户" : "暂停客户", nextStatus === "active" ? "启用后客户可继续调用 API。" : "暂停后客户 API 调用会被拒绝。", async () => {
        await api(`/admin/api/accounts/${button.dataset.toggleAccount}`, {
          method: "PATCH",
          body: JSON.stringify({ status: nextStatus })
        });
        closeModal();
        await openCustomerDetail(accountId, "overview");
      });
    });
  });
  document.querySelector("#open-customer-token")?.addEventListener("click", () => {
    showModal("新建密钥", tokenFormHtml(), async (form) => {
      const token = await api(`/admin/api/accounts/${accountId}/api-tokens`, {
        method: "POST",
        body: JSON.stringify(tokenPayload(new FormData(form)))
      });
      closeModal();
      await render();
      showSecretRevealModal(token.token, "密钥已创建");
    });
    bindTokenModelAccessMode();
  });
  bindTokenActions(() => openCustomerDetail(accountId, "tokens"), `/admin/api/accounts/${accountId}/api-tokens`, detail.tokens);
  document.querySelectorAll("[data-edit-customer-login]").forEach((button) => {
    button.addEventListener("click", () => {
      const user = detail.users.find((item) => item.id === button.dataset.editCustomerLogin);
      if (!user) return;
      showModal("编辑客户登录账号", customerLoginEditFormHtml(user), async (form) => {
        const formData = new FormData(form);
        await api(`/admin/api/users/${user.id}`, {
          method: "PATCH",
          body: JSON.stringify({ email: formData.get("email"), name: formData.get("name"), status: formData.get("status"), role: "account_admin", accountId })
        });
        closeModal();
        await openCustomerDetail(accountId, "login");
      }, "保存");
    });
  });
  document.querySelectorAll("[data-toggle-customer-login]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextStatus = button.dataset.nextStatus;
      showConfirmModal(nextStatus === "active" ? "启用登录账号" : "停用登录账号", nextStatus === "active" ? "启用后客户可以重新登录控制台。" : "停用后客户将无法登录控制台，但现有 API 密钥状态不会被修改。", async () => {
        await api(`/admin/api/users/${button.dataset.toggleCustomerLogin}`, { method: "PATCH", body: JSON.stringify({ status: nextStatus }) });
        closeModal();
        await openCustomerDetail(accountId, "login");
      });
    });
  });
  document.querySelectorAll("[data-request-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const request = detail.requests.find((item) => item.id === button.dataset.requestDetail);
      if (request) showContentModal("请求详情", requestDetailHtml(request));
    });
  });
  document.querySelectorAll("[data-task-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const task = detail.tasks.find((item) => item.id === button.dataset.taskDetail);
      if (task) showContentModal("任务详情", taskDetailHtml(task));
    });
  });
  document.querySelectorAll("[data-ledger-detail]").forEach((button) => {
    button.addEventListener("click", () => {
      const entry = detail.ledger.find((item) => item.id === button.dataset.ledgerDetail);
      if (entry) showContentModal("账本详情", ledgerDetailHtml(entry));
    });
  });
}

function table(rows, columns, actions, options = {}) {
  if (!rows.length) return `<div class="empty">暂无数据</div>`;
  const pageSize = options.pageSize ?? 10;
  const tableKey = options.tableKey ?? `${state.page}:${state.tableRenderSeq++}`;
  const paginationContext = options.context === "customer" ? `data-table-context="customer" data-account-id="${escapeHtml(options.accountId)}" data-customer-tab="${escapeHtml(options.customerTab)}"` : "";
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const currentPage = Math.min(Math.max(Number(state.tablePages[tableKey] || 1), 1), totalPages);
  const start = (currentPage - 1) * pageSize;
  const visibleRows = rows.slice(start, start + pageSize);
  return `
    <div class="table-wrap">
      <table>
        <thead><tr>${columns.map((column) => `<th>${columnLabel(column)}</th>`).join("")}${actions ? "<th>操作</th>" : ""}</tr></thead>
        <tbody>
          ${visibleRows
            .map(
              (row) => `
              <tr>
                ${columns.map((column) => `<td>${formatCell(column, row[column])}</td>`).join("")}
                ${actions ? `<td>${actions(row)}</td>` : ""}
              </tr>`
            )
            .join("")}
        </tbody>
      </table>
    </div>
    ${
      rows.length > pageSize
        ? `<div class="pagination">
            <span>第 ${currentPage} / ${totalPages} 页 · 共 ${rows.length} 条</span>
            <div class="actions">
              <button class="secondary" type="button" data-table-key="${tableKey}" data-table-page="${currentPage - 1}" ${paginationContext} ${currentPage === 1 ? "disabled" : ""}>上一页</button>
              <button class="secondary" type="button" data-table-key="${tableKey}" data-table-page="${currentPage + 1}" ${paginationContext} ${currentPage === totalPages ? "disabled" : ""}>下一页</button>
            </div>
          </div>`
        : ""
    }
  `;
}

function formatCell(column, value) {
  if (value === null || value === undefined || value === "") return "";
  if (["createdAt", "updatedAt", "lastLoginAt", "lastUsedAt", "expiresAt"].includes(column)) return escapeHtml(formatDate(value));
  if (column === "durationMs") return escapeHtml(formatDuration(value));
  if (["inputTokens", "outputTokens", "cachedInputTokens", "totalTokens", "requestCount", "outputCount"].includes(column)) return escapeHtml(formatInteger(value));
  if (["capturedCredits", "estimatedCredits", "runningBalance", "balanceCredits", "reservedCredits"].includes(column)) return escapeHtml(formatCredits(value));
  if (column === "entryType") return escapeHtml(entryTypeLabel(value));
  if (column === "taskType") return escapeHtml(taskTypeLabel(value));
  if (column === "amountDisplay" && typeof value === "object") return `<span class="ledger-amount ${escapeHtml(value.tone)}">${escapeHtml(value.text)}</span>`;
  if (column === "enabled") return `<span class="badge ${value ? "ok" : "danger"}">${value ? "启用" : "停用"}</span>`;
  if (column === "capability") return `<span class="badge">${capabilityLabel(value)}</span>`;
  if (column === "protocol") return protocolLabel(value);
  if (column === "authMode") return authModeLabel(value);
  if (column === "pricingStatus") return `<span class="badge ${value === "priced" ? "ok" : "warn"}">${value === "priced" ? "已定价" : "缺定价"}</span>`;
  if (column === "pricingMode") return value === "token" ? "按令牌" : "按单位";
  if (column === "billingMode") return billingModeLabel(value);
  if (column === "billingMultiplier") return billingMultiplierLabel(value);
  if (column === "description") return escapeHtml(String(value));
  if (column === "loginStatus") return `<span class="badge ${value === "configured" ? "ok" : "warn"}">${value === "configured" ? "已配置" : "未配置"}</span>`;
  if (column === "billingUnit") return billingUnitLabel(value);
  if (column === "readiness") return `<span class="badge ${readinessClass(value)}">${escapeHtml(readinessLabel(value))}</span>`;
  if (column === "upstreamGroupId") return value === "未创建" ? escapeHtml(String(value)) : `<code>${escapeHtml(String(value))}</code>`;
  if (column === "usageSource") return value === "provider" ? "供应商" : value === "reported" ? "服务返回" : "估算";
  if (column === "modelAccessMode") return value === "all" ? "全部可售模型" : "指定模型";
  if (column === "assetLibraryAccessMode") return value === "all" ? "全部素材库" : "指定素材库";
  if (column === "requestType") return `<span class="badge ${value === "素材库" ? "asset" : ""}">${escapeHtml(String(value))}</span>`;
  if (column === "status") return `<span class="badge ${statusClass(value)}">${statusLabel(value)}</span>`;
  if (column === "role") return roleLabel(value);
  if (column === "scopes") return arrayBadges(value, scopeLabel);
  if (column === "allowedCapabilities") return arrayBadges(value, capabilityLabel);
  if (Array.isArray(value)) return arrayBadges(value);
  if (typeof value === "object") return `<code>${escapeHtml(JSON.stringify(value))}</code>`;
  if (String(value).length > 48) return `<code>${escapeHtml(String(value))}</code>`;
  return escapeHtml(String(value));
}

function columnLabel(column) {
  const labels = {
    displayName: "名称",
    adapterKey: "平台模型 ID",
    modelKey: "平台模型 ID",
    platformModelKey: "平台模型 ID",
    upstreamModelKey: "上游模型 ID",
    providerModel: "上游模型",
    quantityPolicy: "数量策略",
    projectKey: "平台 ProjectName",
    upstreamProjectName: "上游 ProjectName",
    providerName: "固定渠道",
    providerStatus: "渠道状态",
    readiness: "素材组状态",
    upstreamGroupId: "上游 GroupId",
    assetLibraryCount: "素材库数",
    assetLibraryName: "参考素材库",
    channelName: "固定渠道",
    routeSummary: "路由渠道与上游模型",
    modelPath: "模型字段",
    createEndpoint: "上游创建路径",
    queryEndpoint: "上游查询路径",
    capability: "类型",
    protocol: "协议",
    pricingStatus: "定价",
    enabled: "状态",
    name: "名称",
    slug: "标识",
    baseUrl: "Base URL",
    protocols: "协议",
    modelCount: "模型数",
    enabledModelCount: "启用模型",
    missingPricingCount: "缺定价",
    authMode: "认证",
    secretRef: "密钥",
    status: "状态",
    type: "类型",
    billingMode: "计费方式",
    billingGroupSummary: "计费分组",
    billingMultiplier: "计费倍率",
    billingMultiplierDisplay: "计费倍率",
    accountCount: "客户数",
    description: "说明",
    balanceCredits: "余额",
    reservedCredits: "冻结",
    accountId: "客户",
    role: "角色",
    email: "邮箱",
    tokenPrefix: "密钥前缀",
    scopes: "权限",
    allowedAdapterKeys: "允许模型",
    allowedModels: "模型范围",
    modelAccessMode: "权限模式",
    lastUsedAt: "最近使用",
    lastLoginAt: "最近登录",
    expiresAt: "过期时间",
    model: "模型",
    pricingMode: "计费模式",
    inputCreditsPerMillionTokens: "输入/百万",
    outputCreditsPerMillionTokens: "输出/百万",
    cachedInputCreditsPerMillionTokens: "缓存输入/百万",
    minimumCredits: "最低积分",
    billingUnit: "计费单位",
    baseCredits: "基础积分",
    unitCredits: "单位积分",
    settingMultipliers: "参数倍率",
    settingMultiplierCount: "倍率组",
    endpoint: "接口路径",
    taskQueryEndpoint: "任务查询接口",
    method: "方法",
    createdAt: "时间",
    statusCode: "状态码",
    inputTokens: "输入令牌",
    outputTokens: "输出令牌",
    capturedCredits: "扣费",
    estimatedCredits: "预估",
    usageSource: "用量来源",
    errorCode: "错误",
    errorMessage: "失败消息",
    taskType: "类型",
    taskId: "任务 ID",
    providerTaskId: "上游任务 ID",
    requestCount: "请求数",
    outputCount: "实际输出",
    reservedCredits: "冻结",
    customerName: "客户",
    loginStatus: "登录账号",
    totalTokens: "总令牌",
    durationMs: "耗时",
    successRate: "成功率",
    cachedInputTokens: "缓存输入",
    entryType: "账本类型",
    amountCredits: "积分",
    amountDisplay: "积分变化",
    runningBalance: "变更后余额",
    reference: "关联记录",
    reason: "原因",
    reasonLabel: "原因",
    modelScopeSummary: "模型范围",
    assetLibraryScopeSummary: "素材库范围",
    requestType: "请求类型",
    requestTarget: "调用对象",
    rateLimitSummary: "限流",
    budgetSummary: "预算",
    pricingSummary: "价格",
    reserveSummary: "模型预扣",
    channelModel: "渠道模型",
    id: "ID"
  };
  return labels[column] || column;
}

function capabilityLabel(value) {
  if (value === "text") return "文本";
  if (value === "image") return "图片";
  if (value === "video") return "视频";
  return escapeHtml(String(value));
}

function protocolLabel(value) {
  const labels = {
    "openai-responses": "OpenAI Responses",
    "anthropic-messages": "Anthropic Messages",
    "openai-chat-compatible": "OpenAI Chat Completions",
    "image-task": "图片任务 API",
    "video-task": "视频任务 API",
    "aliyun-yike-video": "阿里云 Yike 视频",
    "gateway-video": "视频任务 API",
    asset: "素材库接口",
    "volcengine-ark-video": "火山方舟视频",
    "generic-async-video": "通用异步视频",
    "custom-http-async": "自定义异步 HTTP",
    "image-generation": "通用图片生成",
    "volcengine-image": "火山图片生成",
    "custom-http": "自定义 HTTP"
  };
  return labels[value] || String(value);
}

function billingUnitLabel(value) {
  if (value === "image") return "每张";
  if (value === "second") return "每秒";
  if (value === "minute") return "每分钟";
  if (value === "request") return "每次请求";
  return escapeHtml(String(value));
}

function billingModeLabel(value) {
  if (value === "prepaid") return "预付费";
  if (value === "postpaid") return "后付费";
  return escapeHtml(String(value));
}

function authModeLabel(value) {
  const labels = {
    bearer: "Bearer 令牌",
    api_key_header: "请求头密钥",
    api_key_query: "查询参数密钥",
    basic: "Basic 认证",
    custom_headers: "自定义请求头",
    tencent_tc3: "腾讯云 TC3",
    aliyun_ak: "阿里云 AccessKey",
    volcengine_ak: "火山 AK/SK",
    none: "无认证"
  };
  return labels[value] || String(value);
}

function statusClass(value) {
  if (["active", "available", "completed", "applied"].includes(value)) return "ok";
  if (["processing", "queued", "pending", "degraded", "reserved"].includes(value)) return "warn";
  if (["failed", "revoked", "disabled", "suspended", "ignored"].includes(value)) return "danger";
  return "";
}

function statusLabel(value) {
  const labels = {
    active: "启用",
    available: "可用",
    completed: "完成",
    applied: "已入账",
    processing: "处理中",
    queued: "排队中",
    pending: "待对账",
    degraded: "降级",
    reserved: "已冻结",
    failed: "失败",
    revoked: "已撤销",
    disabled: "停用",
    suspended: "暂停",
    expired: "已过期",
    deleted: "已删除",
    received: "已接收",
    rejected: "已拒绝",
    released: "已释放",
    captured: "已扣费",
    ignored: "已忽略"
  };
  return escapeHtml(labels[value] || String(value));
}

function readinessLabel(value) {
  const labels = { pending: "待初始化", ready: "已就绪", error: "初始化失败", disabled: "已停用", not_required: "无需初始化" };
  return labels[value] || String(value || "未知");
}

function readinessClass(value) {
  if (value === "ready") return "ok";
  if (value === "error") return "danger";
  if (value === "disabled") return "neutral";
  return "warn";
}

function roleLabel(value) {
  const labels = {
    super_admin: "超级管理员",
    ops_admin: "运营管理员",
    account_admin: "客户登录账号"
  };
  return escapeHtml(labels[value] || String(value));
}

function scopeLabel(value) {
  const labels = {
    "models:read": "查看模型",
    "text:generate": "文本生成",
    "image:generate": "图片生成",
    "video:generate": "视频生成",
    "tasks:read": "查询任务",
    "usage:read": "查看用量",
    "assets:access": "访问素材库"
  };
  return labels[value] || String(value);
}

function arrayBadges(value, mapper = (item) => String(item)) {
  if (!Array.isArray(value)) return "";
  return value.map((item) => `<span class="badge">${escapeHtml(mapper(item))}</span>`).join(" ");
}

function accountSelect() {
  return `<select id="account-select">${state.accounts.map((account) => `<option value="${account.id}" ${account.id === state.selectedAccountId ? "selected" : ""}>${escapeHtml(account.name)} · ${statusLabel(account.status)}</option>`).join("")}</select>`;
}

function bindAccountSelect() {
  document.querySelector("#account-select")?.addEventListener("change", (event) => {
    state.selectedAccountId = event.target.value;
    renderTokens();
  });
}

function bindTokenCreate(path, afterCreate, requiresAccountSelection = true) {
  document.querySelector("#open-token-modal")?.addEventListener("click", () => {
    if (requiresAccountSelection && !state.selectedAccountId) return;
    showModal("新建密钥", tokenFormHtml(), async (form) => {
      const payload = tokenPayload(new FormData(form));
      const token = await api(path, { method: "POST", body: JSON.stringify(payload) });
      closeModal();
      await afterCreate();
      showSecretRevealModal(token.token, "密钥已创建");
    });
    bindTokenModelAccessMode();
  });
}

function bindTokenActions(afterAction, basePath = `/admin/api/accounts/${state.selectedAccountId}/api-tokens`, tokens = []) {
  document.querySelectorAll("[data-edit-token]").forEach((button) => {
    button.addEventListener("click", () => {
      const token = tokens.find((item) => item.id === button.dataset.editToken);
      if (!token) return;
      showModal("编辑密钥权限", tokenFormHtml(token), async (form) => {
        await api(`${basePath}/${token.id}`, { method: "PATCH", body: JSON.stringify(tokenPayload(new FormData(form))) });
        closeModal();
        await afterAction();
      }, "保存");
      bindTokenModelAccessMode();
    });
  });
  document.querySelectorAll("[data-revoke]").forEach((button) => {
    button.addEventListener("click", async () => {
      showConfirmModal("撤销密钥", "撤销后该密钥将无法继续调用开放 API。", async () => {
        await api(`${basePath}/${button.dataset.revoke}`, { method: "DELETE" });
        closeModal();
        await afterAction();
      });
    });
  });
  document.querySelectorAll("[data-rotate]").forEach((button) => {
    button.addEventListener("click", async () => {
      showConfirmModal("轮换密钥", "轮换后旧密钥将失效，新密钥原文只展示一次。", async () => {
        const token = await api(`${basePath}/${button.dataset.rotate}/rotate`, { method: "POST" });
        closeModal();
        await afterAction();
        showSecretRevealModal(token.token, "密钥已轮换");
      });
    });
  });
}

function tokenActions(row) {
  const account = isAdmin() ? state.accounts.find((item) => item.id === row.accountId) : state.consoleData?.account;
  const accountActive = account?.status === "active";
  const editButton = accountActive && row.status !== "revoked" ? `<button class="secondary" data-edit-token="${row.id}">${row.status === "expired" ? "更新期限" : "编辑权限"}</button>` : "";
  const rotateButton = accountActive && row.status !== "expired" ? `<button class="secondary" data-rotate="${row.id}">${row.status === "active" ? "轮换" : "重新生成"}</button>` : "";
  const revokeButton = ["active", "expired"].includes(row.status) ? `<button class="danger" data-revoke="${row.id}">撤销</button>` : "";
  return `<div class="row-actions">${editButton}${rotateButton}${revokeButton}</div>`;
}

function tokenRows(tokens) {
  return tokens.map((token) => {
    const status = token.status === "active" && token.expiresAt && Date.parse(token.expiresAt) <= Date.now() ? "expired" : token.status;
    return {
      ...token,
      status,
      modelAccessMode: token.modelAccessMode ?? "selected",
      allowedModels: token.modelAccessMode === "all" ? "自动包含全部可售模型" : token.allowedAdapterKeys,
      modelScopeSummary: token.modelAccessMode === "all" ? "全部可售模型" : `${token.allowedAdapterKeys?.length ?? 0} 个指定模型`,
      assetLibraryAccessMode: token.assetLibraryAccessMode ?? "all",
      assetLibraryScopeSummary:
        (token.assetLibraryAccessMode ?? "all") === "all" ? "全部素材库" : `${token.allowedAssetLibraryKeys?.length ?? 0} 个指定素材库`,
      rateLimitSummary: `${token.rateLimit?.rpm ?? 0} RPM · ${token.rateLimit?.concurrency ?? 0} 并发`,
      budgetSummary: `日 ${formatCredits(token.budget?.dailyCredits ?? 0)} · 月 ${formatCredits(token.budget?.monthlyCredits ?? 0)}`
    };
  });
}

function textChannelRows() {
  return state.providers
    .map((provider) => {
      const models = state.models.filter((model) => model.capability === "text").flatMap((model) => (model.channels ?? [model.channel]).filter((channel) => channel?.providerId === provider.id).map((channel) => ({ ...model, channel })));
      const protocols = [...new Set(models.map((model) => model.channel?.requestMapping?.strategy).filter(Boolean))];
      const enabledModels = models.filter((model) => model.enabled && model.channel?.enabled);
      return {
        ...provider,
        protocols: protocols.length ? protocols.map(protocolLabel).join("、") : "未挂模型",
        modelCount: models.length,
        enabledModelCount: enabledModels.length,
        missingPricingCount: enabledModels.filter((model) => !hasActivePricing(model.modelKey, "text")).length
      };
    })
    .filter((row) => row.modelCount > 0 || row.config?.kind === "text" || row.slug.includes("openai") || row.slug.includes("claude") || row.slug.includes("text"));
}

function textChannelActions(row) {
  const nextStatus = row.status === "disabled" ? "available" : "disabled";
  return `<div class="row-actions"><button class="secondary" data-edit-provider="${row.id}">渠道配置</button><button class="secondary" data-channel-models="${row.id}">批量挂模型</button><button class="${row.status === "disabled" ? "secondary" : "danger"}" data-toggle-provider="${row.id}" data-next-status="${nextStatus}">${row.status === "disabled" ? "启用" : "停用"}</button></div>`;
}

function bindTextChannelActions() {
  document.querySelectorAll("[data-edit-provider]").forEach((button) => {
    button.addEventListener("click", () => openProviderModal(state.providers.find((provider) => provider.id === button.dataset.editProvider)));
  });
  document.querySelectorAll("[data-channel-models]").forEach((button) => {
    button.addEventListener("click", () => {
      showModal(
        "管理文本模型",
        batchTextModelsFormHtml(button.dataset.channelModels),
        async (form) => {
          await batchCreateTextModels(new FormData(form));
          closeModal();
          await render();
        },
        "保存"
      );
    });
  });
  document.querySelectorAll("[data-toggle-provider]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextStatus = button.dataset.nextStatus;
      showConfirmModal(nextStatus === "available" ? "启用文本渠道" : "停用文本渠道", nextStatus === "available" ? "启用后该渠道可继续承载文本模型调用。" : "停用后该渠道下模型将不可调用。", async () => {
        await api(`/admin/api/providers/${button.dataset.toggleProvider}`, {
          method: "PATCH",
          body: JSON.stringify({ status: nextStatus })
        });
        closeModal();
        await render();
      });
    });
  });
}

function bindModelDeleteActions() {
  document.querySelectorAll("[data-delete-model]").forEach((button) => button.addEventListener("click", () => {
    const modelKey = button.dataset.deleteModel;
    showConfirmModal("删除模型", `确定删除模型 ${modelKey}？渠道映射、定价和密钥中的该模型授权会一并移除，历史调用与计费记录会保留。`, async () => {
      await api(`/admin/api/models/${encodeURIComponent(modelKey)}`, { method: "DELETE" });
      closeModal();
      await render();
    });
  }));
}

function textRouteRowHtml(channel = {}) {
  const providers = textChannelRows();
  return `<section class="form-section" data-text-route data-adapter-key="${escapeHtml(channel.adapterKey ?? "")}">
    <div class="form-grid">
      <label>渠道<select name="routeProvider" required>${providers.map((provider) => `<option value="${escapeHtml(provider.id)}" ${provider.id === channel.providerId ? "selected" : ""}>${escapeHtml(provider.name)} · ${statusLabel(provider.status)}</option>`).join("")}</select></label>
      <label>上游模型 ID<input name="routeModel" value="${escapeHtml(channel.upstreamModelKey ?? "")}" required /></label>
      <label>兼容协议<select name="routeProtocol">${textProtocolOptions(channel.requestMapping?.strategy ?? "openai-chat-compatible")}</select></label>
      <label>路由状态<select name="routeEnabled"><option value="true" ${channel.enabled === false ? "" : "selected"}>启用</option><option value="false" ${channel.enabled === false ? "selected" : ""}>停用</option></select></label>
    </div>
    <button type="button" class="danger" data-remove-text-route>移除此路由</button>
  </section>`;
}

function openLegacyTextRoutesModal(model) {
  const original = [...(model.channels ?? [])];
  showModal("管理文本模型路由", `
    <section class="form-section"><div class="form-section-head"><h3>${escapeHtml(model.modelKey)}</h3><span>同协议渠道按优先级主备切换；优先使用可用渠道，降级渠道作为备用。密钥权限绑定平台模型 ID，计费使用实际渠道模型价格。</span></div>
      <div class="form-grid"><label>展示名<input name="displayName" value="${escapeHtml(model.displayName)}" required /></label><label>模型状态<select name="enabled"><option value="true" ${model.enabled ? "selected" : ""}>启用</option><option value="false" ${model.enabled ? "" : "selected"}>停用</option></select></label></div>
    </section>
    <div id="text-route-rows">${original.map(textRouteRowHtml).join("")}</div>
    <button id="add-text-route" type="button" class="secondary">新增路由</button>
  `, async (form) => {
    const path = `/admin/api/models/${encodeURIComponent(model.modelKey)}`;
    const data = new FormData(form);
    const rows = [...form.querySelectorAll("[data-text-route]")];
    for (const row of rows) {
      const key = row.dataset.adapterKey;
      const previous = original.find((channel) => channel.adapterKey === key);
      const result = await api(`${path}/channels${key ? `/${encodeURIComponent(key)}` : ""}`, {
        method: key ? "PATCH" : "POST",
        body: JSON.stringify({ providerId: row.querySelector('[name="routeProvider"]').value,
          upstreamModelKey: row.querySelector('[name="routeModel"]').value.trim(),
          enabled: row.querySelector('[name="routeEnabled"]').value === "true",
          requestMapping: { ...(previous?.requestMapping ?? {}), strategy: row.querySelector('[name="routeProtocol"]').value, modelPath: previous?.requestMapping?.modelPath ?? "$.model" }
        })
      });
      if (!key) {
        const created = result.channels.find((channel) => !original.some((item) => item.adapterKey === channel.adapterKey));
        if (created) { row.dataset.adapterKey = created.adapterKey; original.push(created); }
      }
    }
    const retained = new Set(rows.map((row) => row.dataset.adapterKey));
    for (const channel of original.filter((item) => !retained.has(item.adapterKey))) {
      await api(`${path}/channels/${encodeURIComponent(channel.adapterKey)}`, { method: "DELETE" });
    }
    await api(path, { method: "PATCH", body: JSON.stringify({ displayName: data.get("displayName"), enabled: data.get("enabled") === "true" }) });
    closeModal();
    await render();
  }, "保存路由");
  const container = document.querySelector("#text-route-rows");
  container.addEventListener("click", (event) => event.target.closest("[data-remove-text-route]")?.closest("[data-text-route]")?.remove());
  document.querySelector("#add-text-route").addEventListener("click", () => container.insertAdjacentHTML("beforeend", textRouteRowHtml()));
}

function customerListActions(row) {
  const nextStatus = row.status === "active" ? "suspended" : "active";
  return `<div class="row-actions"><button class="secondary" data-open-customer="${row.id}">详情</button><button class="secondary" data-edit-account="${row.id}">编辑</button><button class="secondary" data-adjust-balance="${row.id}">调整余额</button><button class="${row.status === "active" ? "danger" : "secondary"}" data-toggle-account="${row.id}" data-next-status="${nextStatus}">${row.status === "active" ? "暂停" : "启用"}</button></div>`;
}

function accountActions(row) {
  return `<button class="secondary" data-adjust-balance="${row.id}">调整余额</button>`;
}

function pricingActions(row) {
  const nextStatus = row.status === "active" ? "disabled" : "active";
  return `<div class="row-actions"><button class="secondary" data-edit-pricing="${row.id}">编辑</button><button class="secondary" data-toggle-pricing="${row.id}" data-next-status="${nextStatus}">${row.status === "active" ? "停用" : "启用"}</button><button class="danger" data-delete-pricing="${row.id}">删除</button></div>`;
}

function modelActions(row) {
  const channelButton = row.provider?.id
    ? `<button class="secondary" data-edit-model-provider="${escapeHtml(row.provider.id)}">渠道配置</button>`
    : "";
  const nextEnabled = !row.enabled;
  return `<div class="row-actions"><button class="secondary" data-edit-model="${escapeHtml(row.modelKey)}">模型配置</button>${channelButton}<button class="secondary" data-manage-routes="${escapeHtml(row.modelKey)}">主备渠道设置</button><button class="${row.enabled ? "danger" : "secondary"}" data-toggle-model="${escapeHtml(row.modelKey)}" data-next-enabled="${nextEnabled}">${row.enabled ? "停用" : "启用"}</button><button class="danger" data-delete-model="${escapeHtml(row.modelKey)}">删除</button></div>`;
}

function imageQuantityPolicyLabel(quantity = {}) {
  const maximum = Number(quantity?.max || 1);
  return quantity?.reserveStrategy === "requested" ? `按请求张数 · 最多 ${maximum}` : `按上限预冻结 · ${maximum} 张`;
}

function assetLibraryActions(row) {
  const nextEnabled = !row.enabled;
  const initialize = row.enabled && row.requiresInitialization && row.readiness !== "ready"
    ? `<button class="secondary" data-initialize-asset-library="${escapeHtml(row.id)}">${row.readiness === "error" ? "重试" : "初始化"}</button>`
    : "";
  return `<div class="row-actions"><button class="secondary" data-edit-asset-library="${escapeHtml(row.id)}">编辑</button>${initialize}<button class="${row.enabled ? "danger" : "secondary"}" data-toggle-asset-library="${escapeHtml(row.id)}" data-next-enabled="${nextEnabled}">${row.enabled ? "停用" : "启用"}</button><button class="danger" data-delete-asset-library="${escapeHtml(row.id)}" ${row.enabled ? "disabled" : ""}>删除</button></div>`;
}

function bindAssetLibraryActions() {
  document.querySelectorAll("[data-edit-asset-library]").forEach((button) => {
    button.addEventListener("click", () => openAssetLibraryModal(state.assetLibraries.find((item) => item.id === button.dataset.editAssetLibrary)));
  });
  document.querySelectorAll("[data-toggle-asset-library]").forEach((button) => {
    button.addEventListener("click", () => {
      const enabled = button.dataset.nextEnabled === "true";
      showConfirmModal(enabled ? "启用素材库" : "停用素材库", enabled ? "启用后，拥有权限的 API 密钥可以立即调用该素材库。" : "停用后所有 API 密钥都无法继续调用该素材库。", async () => {
        await api(`/admin/api/asset-libraries/${button.dataset.toggleAssetLibrary}`, {
          method: "PATCH",
          body: JSON.stringify({ enabled })
        });
        closeModal();
        await render();
      });
    });
  });
  document.querySelectorAll("[data-initialize-asset-library]").forEach((button) => {
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await api(`/admin/api/asset-libraries/${button.dataset.initializeAssetLibrary}/initialize`, { method: "POST" });
        await render();
      } finally {
        button.disabled = false;
      }
    });
  });
  document.querySelectorAll("[data-delete-asset-library]").forEach((button) => {
    button.addEventListener("click", () => {
      showConfirmModal("删除素材库", "仅未产生请求记录的停用素材库可以删除，删除后无法恢复。", async () => {
        await api(`/admin/api/asset-libraries/${button.dataset.deleteAssetLibrary}`, { method: "DELETE" });
        closeModal();
        await render();
      });
    });
  });
}

function saleableModels() {
  if (!isAdmin()) return state.consoleModels;
  const priced = new Set(state.pricingRules.filter((rule) => rule.status === "active").map((rule) => rule.model));
  return state.models.filter((model) => model.enabled && model.channel?.enabled && (priced.has(model.modelKey) || model.pricing));
}

function creditForAccount(accountId) {
  return state.creditAccounts.find((credit) => credit.accountId === accountId);
}

function hasActivePricing(adapterKey, capability) {
  return state.pricingRules.some((rule) => rule.status === "active" && rule.model === adapterKey && rule.capability === capability);
}

function submitJson(path, mapper) {
  return async (event) => {
    event.preventDefault();
    await api(path, { method: "POST", body: JSON.stringify(mapper(new FormData(event.currentTarget))) });
    await render();
  };
}

function showFormModal(modalTitle, bodyHtml, path, mapper) {
  showModal(modalTitle, bodyHtml, async (form) => {
    await api(path, { method: "POST", body: JSON.stringify(mapper(new FormData(form))) });
    closeModal();
    await render();
  });
}

function showConfirmModal(modalTitle, message, onConfirm, options = {}) {
  const existing = document.querySelector(".modal-backdrop");
  existing?.remove();
  document.body.insertAdjacentHTML(
    "beforeend",
    `
      <div class="modal-backdrop" role="presentation">
        <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <header class="modal-head">
            <h2 id="modal-title">${escapeHtml(modalTitle)}</h2>
            <button class="secondary modal-close icon-button" type="button" aria-label="关闭">×</button>
          </header>
          <p>${escapeHtml(message)}</p>
          <p class="error modal-error" hidden></p>
          <footer class="modal-foot">
            <button class="secondary modal-close" type="button">取消</button>
            <button id="modal-confirm" class="${options.danger === false ? "" : "danger"}" type="button">${escapeHtml(options.confirmLabel || "确认")}</button>
          </footer>
        </section>
      </div>
    `
  );
  document.querySelectorAll(".modal-close").forEach((button) => button.addEventListener("click", closeModal));
  const confirmButton = document.querySelector("#modal-confirm");
  confirmButton.addEventListener("click", async () => {
    const errorBox = document.querySelector(".modal-error");
    if (errorBox) {
      errorBox.hidden = true;
      errorBox.textContent = "";
    }
    confirmButton.disabled = true;
    try {
      await onConfirm();
    } catch (error) {
      if (errorBox) {
        errorBox.textContent = error instanceof Error ? error.message : "操作失败";
        errorBox.hidden = false;
      }
    } finally {
      confirmButton.disabled = false;
    }
  });
}

function showContentModal(modalTitle, bodyHtml, afterRender) {
  const existing = document.querySelector(".modal-backdrop");
  existing?.remove();
  document.body.insertAdjacentHTML(
    "beforeend",
    `
      <div class="modal-backdrop" role="presentation">
        <section class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <header class="modal-head">
            <h2 id="modal-title">${escapeHtml(modalTitle)}</h2>
            <button class="secondary modal-close icon-button" type="button" aria-label="关闭">×</button>
          </header>
          <div class="modal-body">${bodyHtml}</div>
          <footer class="modal-foot">
            <button class="secondary modal-close" type="button">关闭</button>
          </footer>
        </section>
      </div>
    `
  );
  document.querySelectorAll(".modal-close").forEach((button) => button.addEventListener("click", closeModal));
  afterRender?.();
}

function showSecretRevealModal(secret, modalTitle = "密钥原文") {
  showContentModal(
    modalTitle,
    `
      <section class="secret-reveal">
        <div><strong>请立即保存</strong><p>关闭后平台不会再次展示这段密钥原文。</p></div>
        <code>${escapeHtml(secret)}</code>
        <button id="copy-secret" type="button">复制密钥</button>
      </section>
    `,
    () => {
      document.querySelector("#copy-secret")?.addEventListener("click", async (event) => {
        await navigator.clipboard.writeText(secret);
        event.currentTarget.textContent = "已复制";
      });
    }
  );
}

function showModal(modalTitle, bodyHtml, onSubmit, submitLabel = "创建") {
  const existing = document.querySelector(".modal-backdrop");
  existing?.remove();
  document.body.insertAdjacentHTML(
    "beforeend",
    `
      <div class="modal-backdrop" role="presentation">
        <form class="modal" id="modal-form" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <header class="modal-head">
            <h2 id="modal-title">${escapeHtml(modalTitle)}</h2>
            <button class="secondary modal-close icon-button" type="button" aria-label="关闭">×</button>
          </header>
          <p class="error modal-error" hidden></p>
          <div class="modal-body">${bodyHtml}</div>
          <footer class="modal-foot">
            <button class="secondary modal-close" type="button">取消</button>
            <button type="submit">${escapeHtml(submitLabel)}</button>
          </footer>
        </form>
      </div>
    `
  );
  document.querySelectorAll(".modal-close").forEach((button) => button.addEventListener("click", closeModal));
  document.querySelector("#modal-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submitButton = form.querySelector('button[type="submit"]');
    const errorBox = form.querySelector(".modal-error");
    if (errorBox) {
      errorBox.hidden = true;
      errorBox.textContent = "";
    }
    if (submitButton) submitButton.disabled = true;
    try {
      await onSubmit(form);
    } catch (error) {
      if (errorBox) {
        errorBox.textContent = error instanceof Error ? error.message : "提交失败";
        errorBox.hidden = false;
      }
    } finally {
      if (submitButton) submitButton.disabled = false;
    }
  });
  document.querySelector(".modal input, .modal select, .modal textarea")?.focus();
}

function closeModal() {
  document.querySelector(".modal-backdrop")?.remove();
}

function userFormHtml(existingUser = null, users = []) {
  const canManagePlatformRoles = isSuperAdmin();
  const role = existingUser?.role ?? (canManagePlatformRoles ? "ops_admin" : "account_admin");
  const status = existingUser?.status ?? "active";
  const editingSelf = existingUser?.id === state.user?.id;
  const availableCustomerAccounts = state.accounts.filter(
    (account) => !users.some((user) => user.id !== existingUser?.id && user.role === "account_admin" && user.accountId === account.id)
  );
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>登录身份</h3><span>邮箱用于登录，姓名用于后台识别</span></div>
      <div class="form-grid">
        <label>邮箱<input name="email" type="email" value="${escapeHtml(existingUser?.email ?? "")}" required /></label>
        <label>姓名<input name="name" value="${escapeHtml(existingUser?.name ?? "")}" required /></label>
        ${existingUser ? "" : `<label>初始密码<input name="password" type="password" minlength="8" required /></label>`}
        <label>状态<select name="status" ${editingSelf ? "disabled" : ""}><option value="active" ${status === "active" ? "selected" : ""}>启用</option><option value="disabled" ${status === "disabled" ? "selected" : ""}>停用</option></select>${editingSelf ? `<input name="status" type="hidden" value="${status}" />` : ""}</label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>角色与归属</h3><span>每个客户只能绑定一个客户登录账号</span></div>
      <div class="form-grid">
        ${canManagePlatformRoles
          ? `<label>角色<select name="role"><option value="ops_admin" ${role === "ops_admin" ? "selected" : ""}>运营管理员</option><option value="super_admin" ${role === "super_admin" ? "selected" : ""}>超级管理员</option><option value="account_admin" ${role === "account_admin" ? "selected" : ""}>客户登录账号</option></select></label>`
          : `<label>角色<select disabled><option>客户登录账号</option></select><input name="role" type="hidden" value="account_admin" /></label>`}
        <label data-user-account>客户<select name="accountId"><option value="">请选择尚未绑定账号的客户</option>${availableCustomerAccounts.map((account) => `<option value="${account.id}" ${existingUser?.accountId === account.id ? "selected" : ""}>${escapeHtml(account.name)}</option>`).join("")}</select></label>
      </div>
    </section>
  `;
}

function bindUserRoleAccount() {
  const modal = document.querySelector(".modal");
  const role = modal?.querySelector('[name="role"]');
  const accountField = modal?.querySelector("[data-user-account]");
  const account = accountField?.querySelector("select");
  if (!role || !accountField || !account) return;
  const sync = () => {
    const customerUser = role.value === "account_admin";
    accountField.hidden = !customerUser;
    account.disabled = !customerUser;
    account.required = customerUser;
    if (!customerUser) account.value = "";
  };
  role.addEventListener("change", sync);
  sync();
}

function resetPasswordFormHtml(user) {
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>${escapeHtml(user.name)}</h3><span>${escapeHtml(user.email)}</span></div>
      <div class="form-grid">
        <label>新密码<input name="password" type="password" minlength="8" autocomplete="new-password" required /></label>
        <label>确认新密码<input name="passwordConfirm" type="password" minlength="8" autocomplete="new-password" required /></label>
      </div>
    </section>
  `;
}

function changePasswordFormHtml() {
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>验证当前身份</h3><span>${escapeHtml(state.user?.email || "当前登录账号")}</span></div>
      <div class="form-grid">
        <label class="field-wide">当前密码<input name="currentPassword" type="password" autocomplete="current-password" required /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>设置新密码</h3><span>至少 8 个字符；更新后其他设备的登录会话将失效</span></div>
      <div class="form-grid">
        <label>新密码<input name="newPassword" type="password" minlength="8" maxlength="128" autocomplete="new-password" required /></label>
        <label>确认新密码<input name="newPasswordConfirm" type="password" minlength="8" maxlength="128" autocomplete="new-password" required /></label>
      </div>
    </section>
  `;
}

function openChangePasswordModal() {
  showModal(
    "修改登录密码",
    changePasswordFormHtml(),
    async (form) => {
      const result = await api("/auth/change-password", {
        method: "POST",
        body: JSON.stringify(changePasswordPayload(new FormData(form)))
      });
      state.user = result.user;
      closeModal();
      showContentModal(
        "密码已更新",
        `<section class="success-message"><strong>登录密码修改成功</strong><p>其他设备上的旧登录会话已退出，本设备会话已安全刷新。</p></section>`
      );
    },
    "更新密码"
  );
}

function customerPasswordResetFormHtml(account, loginUser) {
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>${escapeHtml(account.name)}</h3><span>重置唯一客户登录账号的密码</span></div>
      ${detailGridHtml([["登录邮箱", loginUser.email], ["账号姓名", loginUser.name], ["当前状态", statusLabel(loginUser.status)]])}
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>设置新密码</h3><span>保存后该账号现有网页登录会话将全部失效</span></div>
      <div class="form-grid">
        <label>新密码<input name="password" type="password" minlength="8" autocomplete="new-password" required /></label>
        <label>确认新密码<input name="passwordConfirm" type="password" minlength="8" autocomplete="new-password" required /></label>
      </div>
    </section>
  `;
}

function openCustomerPasswordResetModal(account, loginUser, afterAction) {
  showModal(
    `重置 ${account.name} 的登录密码`,
    customerPasswordResetFormHtml(account, loginUser),
    async (form) => {
      const formData = new FormData(form);
      await api(`/admin/api/accounts/${account.id}/users/${loginUser.id}/reset-password`, {
        method: "POST",
        body: JSON.stringify(resetPasswordPayload(formData))
      });
      closeModal();
      await afterAction();
    },
    "重置密码"
  );
}

function customerUserFormHtml(accountId) {
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>客户登录账号</h3><span>每个客户仅能创建一个网页登录账号</span></div>
      <div class="form-grid">
        <label>登录邮箱<input name="email" type="email" autocomplete="email" required /></label>
        <label>账号姓名<input name="name" required /></label>
        <label>初始密码<input name="password" type="password" minlength="8" autocomplete="new-password" required /></label>
        <input name="accountId" type="hidden" value="${escapeHtml(accountId)}" />
      </div>
    </section>
    <div class="form-note"><strong>权限由 API 密钥控制</strong><span>账号只用于登录客户控制台。模型范围、预算、限流和 IP 白名单请在 API 密钥中配置。</span></div>
  `;
}

function customerLoginEditFormHtml(user) {
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>登录账号资料</h3><span>客户归属保持不变，调用权限由 API 密钥控制</span></div>
      <div class="form-grid">
        <label>登录邮箱<input name="email" type="email" value="${escapeHtml(user.email)}" required /></label>
        <label>账号姓名<input name="name" value="${escapeHtml(user.name)}" required /></label>
        <label>状态<select name="status"><option value="active" ${user.status === "active" ? "selected" : ""}>启用</option><option value="disabled" ${user.status === "disabled" ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
  `;
}

function customerFormHtml() {
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>客户账户</h3><span>创建独立的计费与调用主体</span></div>
      <div class="form-grid">
        <label>客户名称<input name="accountName" required /></label>
        <label>计费方式<select name="billingMode"><option value="prepaid">预付费</option><option value="postpaid">后付费</option></select></label>
        <label>计费分组<select name="billingGroupId">${customerGroupOptions()}</select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>客户登录账号</h3><span>每个客户仅有一个网页登录账号；调用权限由 API 密钥控制</span></div>
      <div class="form-grid">
        <label>登录邮箱<input name="userEmail" type="email" required /></label>
        <label>登录姓名<input name="userName" required /></label>
        <label>初始密码<input name="password" type="password" minlength="8" required /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>初始余额</h3><span>开户后仍可在客户页继续调整</span></div>
      <div class="form-grid"><label>初始充值积分<input name="initialCredits" type="number" min="0" step="0.0001" value="0" /></label></div>
    </section>
  `;
}

function customerEditFormHtml(account) {
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>客户资料</h3><span>登录账号和 API 密钥请从客户详情分别管理</span></div>
      <div class="form-grid">
        <label>客户名称<input name="name" value="${escapeHtml(account.name)}" required /></label>
        <label>计费方式<select name="billingMode"><option value="prepaid" ${account.billingMode === "prepaid" ? "selected" : ""}>预付费</option><option value="postpaid" ${account.billingMode === "postpaid" ? "selected" : ""}>后付费</option></select></label>
        <label>计费分组<select name="billingGroupId">${customerGroupOptions(account.billingGroupId)}</select></label>
        <label>账号状态<select name="status"><option value="active" ${account.status === "active" ? "selected" : ""}>启用</option><option value="suspended" ${account.status === "suspended" ? "selected" : ""}>暂停</option></select></label>
      </div>
    </section>
  `;
}

function customerGroupOptions(selectedId = null) {
  const groups = state.customerGroups.filter((group) => group.status === "active" || group.id === selectedId);
  return `<option value="" ${selectedId ? "" : "selected"}>默认原价（1 倍）</option>${groups
    .map(
      (group) =>
        `<option value="${group.id}" ${group.id === selectedId ? "selected" : ""}>${escapeHtml(group.name)} · ${billingMultiplierLabel(group.billingMultiplier)}${group.status === "disabled" ? " · 已停用" : ""}</option>`
    )
    .join("")}`;
}

function balanceAdjustmentFormHtml(account, credit) {
  const balance = Number(credit?.balanceCredits || 0);
  const reserved = Number(credit?.reservedCredits || 0);
  const maxDeductible = Math.max(balance - reserved, 0);
  return `
    <section class="balance-adjustment-summary">
      <div><span>当前余额</span><strong>${formatCredits(balance)}</strong></div>
      <div><span>冻结积分</span><strong>${formatCredits(reserved)}</strong></div>
      <div><span>未冻结余额</span><strong>${formatCredits(Math.max(balance - reserved, 0))}</strong></div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>调整类型</h3><span>扣款使用正数输入，平台会自动记为负向流水</span></div>
      <div class="segmented-control balance-operation" role="group" aria-label="余额调整类型">
        <button class="pricing-tab active" type="button" data-balance-operation="credit" aria-pressed="true">充值</button>
        <button class="pricing-tab" type="button" data-balance-operation="debit" aria-pressed="false">扣款</button>
      </div>
      <input name="operation" type="hidden" value="credit" />
    </section>
    <section class="form-section">
      <div class="form-grid">
        <label><span data-balance-amount-label>充值积分</span><div class="input-with-action"><input name="amountCredits" type="number" min="0.000001" step="0.000001" required /><button class="secondary" type="button" data-deduct-all data-max-deductible="${maxDeductible}" hidden>全部扣完</button></div></label>
        <label>备注<input name="reason" value="后台充值" required /></label>
      </div>
      <p class="field-help" data-balance-help>充值后积分立即进入客户可用余额。</p>
      <div class="balance-preview"><span>调整后余额</span><strong data-balance-preview>${formatCredits(balance)}</strong></div>
    </section>
  `;
}

function openBalanceAdjustmentModal(account, afterAction) {
  const credit = creditForAccount(account.id);
  if (!credit) return;
  const idempotencyKey = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  showModal(
    `调整 ${account.name} 的余额`,
    balanceAdjustmentFormHtml(account, credit),
    async (form) => {
      await api(`/admin/api/accounts/${account.id}/credits`, {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: JSON.stringify(balanceAdjustmentPayload(new FormData(form)))
      });
      closeModal();
      await afterAction();
    },
    "确认调整"
  );
  bindBalanceAdjustmentForm(account, credit);
}

function bindBalanceAdjustmentForm(account, credit) {
  const modal = document.querySelector(".modal");
  const operationInput = modal?.querySelector('[name="operation"]');
  const amountInput = modal?.querySelector('[name="amountCredits"]');
  const reasonInput = modal?.querySelector('[name="reason"]');
  const amountLabel = modal?.querySelector("[data-balance-amount-label]");
  const help = modal?.querySelector("[data-balance-help]");
  const preview = modal?.querySelector("[data-balance-preview]");
  const deductAll = modal?.querySelector("[data-deduct-all]");
  const operationButtons = modal?.querySelectorAll("[data-balance-operation]") ?? [];
  if (!operationInput || !amountInput || !reasonInput || !amountLabel || !help || !preview || !deductAll) return;
  const balance = Number(credit.balanceCredits || 0);
  const reserved = Number(credit.reservedCredits || 0);
  const maxDeductible = Number(deductAll.dataset.maxDeductible || 0);
  const syncPreview = () => {
    const amount = Math.max(Number(amountInput.value || 0), 0);
    preview.textContent = formatCredits(operationInput.value === "debit" ? balance - amount : balance + amount);
  };
  const setOperation = (operation) => {
    operationInput.value = operation;
    operationButtons.forEach((button) => {
      const active = button.dataset.balanceOperation === operation;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    const deducting = operation === "debit";
    amountLabel.textContent = deducting ? "扣款积分" : "充值积分";
    reasonInput.value = deducting ? "后台扣款" : "后台充值";
    deductAll.hidden = !deducting;
    deductAll.disabled = maxDeductible <= 0;
    if (deducting && account.billingMode === "prepaid") amountInput.max = String(maxDeductible);
    else amountInput.removeAttribute("max");
    help.textContent = deducting
      ? account.billingMode === "prepaid"
        ? `最多可扣 ${formatCredits(maxDeductible)} 积分，冻结的 ${formatCredits(reserved)} 积分不可扣除。`
        : "后付费允许调整为负余额；“全部扣完”只会把当前正余额清零。"
      : "充值后积分立即进入客户可用余额。";
    amountInput.value = "";
    syncPreview();
    amountInput.focus();
  };
  operationButtons.forEach((button) => button.addEventListener("click", () => setOperation(button.dataset.balanceOperation)));
  amountInput.addEventListener("input", syncPreview);
  deductAll.addEventListener("click", () => {
    if (maxDeductible <= 0) return;
    amountInput.value = String(maxDeductible);
    syncPreview();
  });
}

function customerGroupFormHtml(group = null) {
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>分组规则</h3><span>1 代表原价，0.9 代表九折，1.2 代表加价 20%</span></div>
      <div class="form-grid">
        <label>分组名称<input name="name" value="${escapeHtml(group?.name ?? "")}" required /></label>
        <label>计费倍率<input name="billingMultiplier" type="number" min="0.000001" max="10" step="0.01" value="${group?.billingMultiplier ?? 1}" required /></label>
        <label>状态<select name="status"><option value="active" ${group?.status !== "disabled" ? "selected" : ""}>启用</option><option value="disabled" ${group?.status === "disabled" ? "selected" : ""}>停用</option></select></label>
        <label class="field-wide">说明<textarea name="description" placeholder="例如：年度合作客户统一九折">${escapeHtml(group?.description ?? "")}</textarea></label>
      </div>
    </section>
  `;
}

function customerGroupManagerHtml() {
  const rows = state.customerGroups.map((group) => ({
    ...group,
    billingMultiplierDisplay: billingMultiplierLabel(group.billingMultiplier),
    accountCount: state.accounts.filter((account) => account.billingGroupId === group.id).length
  }));
  return `
    <section class="group-manager-head">
      <div><h3>计费分组</h3><p>倍率应用于模型原价、请求预估、密钥预算与最终扣费。停用后老客户继续沿用，新客户不可绑定。</p></div>
      <button id="open-customer-group-create">新建分组</button>
    </section>
    ${table(rows, ["name", "billingMultiplierDisplay", "accountCount", "status", "description"], customerGroupActions, { tableKey: "customer-groups", pageSize: 1000 })}
  `;
}

function customerGroupActions(group) {
  const nextStatus = group.status === "active" ? "disabled" : "active";
  return `<div class="row-actions"><button class="secondary" data-edit-customer-group="${group.id}">编辑</button><button class="secondary" data-toggle-customer-group="${group.id}" data-next-status="${nextStatus}">${group.status === "active" ? "停用" : "启用"}</button><button class="danger" data-delete-customer-group="${group.id}" ${group.accountCount ? "disabled" : ""}>删除</button></div>`;
}

function openCustomerGroupsModal() {
  showContentModal("客户分组", customerGroupManagerHtml(), bindCustomerGroupActions);
}

function bindCustomerGroupActions() {
  document.querySelector("#open-customer-group-create")?.addEventListener("click", () => {
    showModal("新建客户分组", customerGroupFormHtml(), async (form) => {
      await api("/admin/api/customer-groups", { method: "POST", body: JSON.stringify(customerGroupPayload(new FormData(form))) });
      closeModal();
      await loadShared();
      openCustomerGroupsModal();
    });
  });
  document.querySelectorAll("[data-edit-customer-group]").forEach((button) => {
    button.addEventListener("click", () => {
      const group = state.customerGroups.find((item) => item.id === button.dataset.editCustomerGroup);
      if (!group) return;
      showModal("编辑客户分组", customerGroupFormHtml(group), async (form) => {
        await api(`/admin/api/customer-groups/${group.id}`, { method: "PATCH", body: JSON.stringify(customerGroupPayload(new FormData(form))) });
        closeModal();
        await loadShared();
        openCustomerGroupsModal();
      }, "保存");
    });
  });
  document.querySelectorAll("[data-toggle-customer-group]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextStatus = button.dataset.nextStatus;
      showConfirmModal(
        nextStatus === "active" ? "启用客户分组" : "停用客户分组",
        nextStatus === "active" ? "启用后可继续为新客户选择该分组。" : "停用后已绑定客户仍沿用原倍率，但新客户不能再选择。",
        async () => {
          await api(`/admin/api/customer-groups/${button.dataset.toggleCustomerGroup}`, { method: "PATCH", body: JSON.stringify({ status: nextStatus }) });
          closeModal();
          await loadShared();
          openCustomerGroupsModal();
        }
      );
    });
  });
  document.querySelectorAll("[data-delete-customer-group]").forEach((button) => {
    button.addEventListener("click", () => {
      showConfirmModal("删除客户分组", "删除后无法恢复。仍有客户使用的分组不能删除。", async () => {
        await api(`/admin/api/customer-groups/${button.dataset.deleteCustomerGroup}`, { method: "DELETE" });
        closeModal();
        await loadShared();
        openCustomerGroupsModal();
      });
    });
  });
}

function providerFormHtml(existingProvider = null) {
  const authMode = existingProvider?.authMode ?? "bearer";
  const status = existingProvider?.status ?? "available";
  const config = existingProvider?.config ?? {};
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>渠道连接</h3><span>文本路径由客户透传，视频路径由模型配置；Base URL 可包含公共前缀</span></div>
      <div class="form-grid">
        <label>渠道名称<input name="name" value="${escapeHtml(existingProvider?.name ?? "")}" required /></label>
        <label>渠道标识<input name="slug" value="${escapeHtml(existingProvider?.slug ?? "")}" required /></label>
        <label class="field-wide">上游 Base URL<input name="baseUrl" value="${escapeHtml(existingProvider?.baseUrl ?? "")}" placeholder="https://api.example.com 或 https://api.example.com/v1" required /></label>
        <label>鉴权方式<select name="authMode"><option value="bearer" ${authMode === "bearer" ? "selected" : ""}>Authorization Bearer</option><option value="api_key_header" ${authMode === "api_key_header" ? "selected" : ""}>x-api-key</option><option value="api_key_query" ${authMode === "api_key_query" ? "selected" : ""}>api_key 查询参数</option><option value="basic" ${authMode === "basic" ? "selected" : ""}>Basic</option><option value="custom_headers" ${authMode === "custom_headers" ? "selected" : ""}>仅固定请求头</option><option value="none" ${authMode === "none" ? "selected" : ""}>无鉴权</option></select></label>
        <label>上游密钥<input name="apiKey" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已配置，留空保持原密钥" : "密钥保存在平台后台"}" /></label>
        <label>上游账号标识<input name="upstreamAccountKey" value="${escapeHtml(config.upstreamAccountKey ?? "")}" /></label><label>上游项目<input name="projectName" value="${escapeHtml(config.projectName ?? "default")}" /></label><label>请求并发<input name="requestConcurrency" type="number" min="1" max="100" step="1" value="${escapeHtml(config.requestConcurrency ?? 1)}" required /></label>
        <label>请求超时（秒）<input name="requestTimeoutSeconds" type="number" min="1" max="1800" step="1" value="${escapeHtml((config.requestTimeoutMs ?? (state.page === "textChannels" || config.kind === "text" ? 1800000 : 120000)) / 1000)}" required /></label>
        <label>状态<select name="status"><option value="available" ${status === "available" ? "selected" : ""}>可用</option><option value="degraded" ${status === "degraded" ? "selected" : ""}>降级</option><option value="disabled" ${status === "disabled" ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>固定参数</h3><span>仅用于上游要求的固定请求头或查询参数</span></div>
      <div class="form-grid">
        <input type="hidden" name="providerConfig" value="${escapeHtml(JSON.stringify(config))}" />
        <label class="field-wide">固定请求头 JSON<textarea name="commonHeaders" placeholder='{"anthropic-version":"2023-06-01"}'>${escapeHtml(JSON.stringify(existingProvider?.commonHeaders ?? {}))}</textarea></label>
        <label class="field-wide">固定查询参数 JSON<textarea name="commonQuery" placeholder='{"api-version":"2024-01-01"}'>${escapeHtml(JSON.stringify(existingProvider?.commonQuery ?? {}))}</textarea></label>
      </div>
    </section>
  `;
}

function tencentProviderFormHtml(existingProvider = null) {
  const status = existingProvider?.status ?? "available";
  const config = existingProvider?.config ?? {};
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>腾讯云身份</h3><span>每个渠道固定绑定一套 SecretId、SecretKey 与 SubAppId</span></div>
      <div class="form-grid">
        <label>渠道名称<input name="name" value="${escapeHtml(existingProvider?.name ?? "")}" placeholder="腾讯 VOD 图片生产" required /></label>
        <label>渠道标识<input name="slug" value="${escapeHtml(existingProvider?.slug ?? "")}" placeholder="tencent-vod-image-prod" required /></label>
        <label>SecretId<input name="secretId" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "腾讯云 SecretId"}" ${existingProvider ? "" : "required"} /></label>
        <label>SecretKey<input name="secretKey" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "腾讯云 SecretKey"}" ${existingProvider ? "" : "required"} /></label>
        <label>SubAppId<input name="subAppId" type="number" min="1" step="1" value="${escapeHtml(config.subAppId ?? "")}" required /></label>
        <label>Region<input name="region" value="${escapeHtml(config.region ?? "")}" placeholder="可选，例如 ap-guangzhou" /></label>
        <label>请求并发<input name="requestConcurrency" type="number" min="1" max="100" step="1" value="${escapeHtml(config.requestConcurrency ?? 1)}" required /></label>
        <label>状态<select name="status"><option value="available" ${status === "available" ? "selected" : ""}>可用</option><option value="degraded" ${status === "degraded" ? "selected" : ""}>降级</option><option value="disabled" ${status === "disabled" ? "selected" : ""}>停用</option></select></label>
        <label class="field-wide">服务地址<input value="https://vod.tencentcloudapi.com/" readonly /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>签名配置</h3><span>服务固定为 VOD，接口版本固定为 2018-07-17；平台按每次最终请求体生成 TC3 签名</span></div>
      <div class="form-grid">
        <label>服务<input value="vod" readonly /></label>
        <label>接口版本<input value="2018-07-17" readonly /></label>
      </div>
    </section>
  `;
}

function openAiImageProviderFormHtml(existingProvider = null) {
  const status = existingProvider?.status ?? "available";
  const config = existingProvider?.config ?? {};
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>渠道连接</h3><span>Bearer Key 由平台加密保存并在转发时注入</span></div>
      <div class="form-grid">
        <label>渠道名称<input name="name" value="${escapeHtml(existingProvider?.name ?? "")}" placeholder="通用图片生产渠道" required /></label>
        <label>渠道标识<input name="slug" value="${escapeHtml(existingProvider?.slug ?? "")}" placeholder="generic-image-prod" required /></label>
        <label class="field-wide">上游 Base URL<input name="baseUrl" value="${escapeHtml(existingProvider?.baseUrl ?? "")}" placeholder="https://api.example.com" required /></label>
        <label class="field-wide">Bearer Key<input name="apiKey" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "上游 API Key"}" ${existingProvider ? "" : "required"} /></label>
        <label>请求并发<input name="requestConcurrency" type="number" min="1" max="100" step="1" value="${escapeHtml(config.requestConcurrency ?? 4)}" required /></label>
        <label>状态<select name="status"><option value="available" ${status === "available" ? "selected" : ""}>可用</option><option value="degraded" ${status === "degraded" ? "selected" : ""}>降级</option><option value="disabled" ${status === "disabled" ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
  `;
}

function rightApiImageProviderFormHtml(existingProvider = null) {
  const status = existingProvider?.status ?? "available";
  const config = existingProvider?.config ?? {};
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>RightAPI 渠道连接</h3><span>独立适配异步图片任务、参考图转换和无状态成功响应</span></div>
      <div class="form-grid">
        <label>渠道名称<input name="name" value="${escapeHtml(existingProvider?.name ?? "")}" placeholder="RightAPI 图片生产" required /></label>
        <label>渠道标识<input name="slug" value="${escapeHtml(existingProvider?.slug ?? "")}" placeholder="rightapi-image-prod" required /></label>
        <label class="field-wide">上游 Base URL<input name="baseUrl" value="${escapeHtml(existingProvider?.baseUrl ?? "https://www.rightapi.ai")}" placeholder="https://www.rightapi.ai" required /></label>
        <label class="field-wide">Bearer Key<input name="apiKey" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "RightAPI API Key"}" ${existingProvider ? "" : "required"} /></label>
        <label>请求并发<input name="requestConcurrency" type="number" min="1" max="100" step="1" value="${escapeHtml(config.requestConcurrency ?? 4)}" required /></label>
        <label>状态<select name="status"><option value="available" ${status === "available" ? "selected" : ""}>可用</option><option value="degraded" ${status === "degraded" ? "selected" : ""}>降级</option><option value="disabled" ${status === "disabled" ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>固定协议</h3><span>Base URL 可调整，创建与查询路径由专用适配器管理</span></div>
      <div class="form-grid">
        <label class="field-wide">创建路径<input value="/draw/v1/images/generations" readonly /></label>
        <label class="field-wide">查询路径<input value="/v1/tasks/{taskId}" readonly /></label>
      </div>
    </section>
  `;
}

function volcengineAssetProviderFormHtml(existingProvider = null) {
  const status = existingProvider?.status ?? "available";
  const config = existingProvider?.config ?? {};
  const authMode = existingProvider?.authMode ?? "volcengine_ak";
  const usesAccessKey = authMode === "volcengine_ak";
  const usesApiKey = !["volcengine_ak", "custom_headers", "none"].includes(authMode);
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>素材协议与认证</h3><span>接口使用火山素材协议；认证方式按渠道实际要求选择</span></div>
      <div class="form-grid">
        <label>渠道名称<input name="name" value="${escapeHtml(existingProvider?.name ?? "")}" placeholder="火山素材库渠道" required /></label>
        <label>渠道标识<input name="slug" value="${escapeHtml(existingProvider?.slug ?? "")}" placeholder="volcengine-assets-prod" required /></label>
        <label class="field-wide">素材 API Base URL<input name="baseUrl" value="${escapeHtml(existingProvider?.baseUrl ?? "https://ark.cn-beijing.volcengineapi.com/")}" placeholder="https://ark.cn-beijing.volcengineapi.com/" required /></label>
        <label>鉴权方式<select name="authMode"><option value="volcengine_ak" ${authMode === "volcengine_ak" ? "selected" : ""}>火山 AK/SK 签名</option><option value="bearer" ${authMode === "bearer" ? "selected" : ""}>Authorization Bearer</option><option value="api_key_header" ${authMode === "api_key_header" ? "selected" : ""}>x-api-key</option><option value="basic" ${authMode === "basic" ? "selected" : ""}>Basic</option><option value="custom_headers" ${authMode === "custom_headers" ? "selected" : ""}>仅固定请求头</option><option value="none" ${authMode === "none" ? "selected" : ""}>无鉴权</option></select></label>
        <label data-volcengine-api-key ${usesApiKey ? "" : "hidden"}>上游密钥<input name="apiKey" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "上游 API Key"}" /></label>
        <label data-volcengine-access-key ${usesAccessKey ? "" : "hidden"}>AccessKey ID<input name="accessKeyId" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "火山 AccessKey ID"}" /></label>
        <label data-volcengine-access-key ${usesAccessKey ? "" : "hidden"}>AccessKey Secret<input name="accessKeySecret" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "火山 AccessKey Secret"}" /></label>
        <label>上游账号标识<input name="upstreamAccountKey" value="${escapeHtml(config.upstreamAccountKey ?? "")}" required /></label><label>上游项目<input name="projectName" value="${escapeHtml(config.projectName ?? "default")}" required /></label><label>Region<input name="region" value="${escapeHtml(config.region ?? "cn-beijing")}" required /></label>
        <label>请求并发<input name="requestConcurrency" type="number" min="1" max="300" step="1" value="${escapeHtml(config.requestConcurrency ?? 300)}" required /></label>
        <label>单次请求超时（毫秒）<input name="fetchTimeoutMs" type="number" min="1000" max="120000" step="1000" value="${escapeHtml(config.fetchTimeoutMs ?? 30000)}" required /></label>
        <label>状态<select name="status"><option value="available" ${status === "available" ? "selected" : ""}>可用</option><option value="degraded" ${status === "degraded" ? "selected" : ""}>降级</option><option value="disabled" ${status === "disabled" ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>素材接口</h3><span>字段可按官方版本调整；默认使用 Ark Assets API</span></div>
      <div class="form-grid">
        <label>服务<input name="service" value="${escapeHtml(config.service ?? "ark")}" required /></label>
        <label>接口版本<input name="version" value="${escapeHtml(config.version ?? "2024-01-01")}" required /></label>
        <label class="field-wide">请求路径<input name="assetEndpoint" value="${escapeHtml(config.assetEndpoint ?? "/")}" placeholder="/" required /></label>
        <label>创建素材组 Action<input name="createAssetGroupAction" value="${escapeHtml(config.createAssetGroupAction ?? "CreateAssetGroup")}" required /></label>
        <label>创建素材 Action<input name="createAssetAction" value="${escapeHtml(config.createAssetAction ?? "CreateAsset")}" required /></label>
        <label>查询素材 Action<input name="getAssetAction" value="${escapeHtml(config.getAssetAction ?? "GetAsset")}" required /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>固定参数</h3><span>不会覆盖平台生成的签名头或素材接口参数</span></div>
      <div class="form-grid">
        <label class="field-wide">固定请求头 JSON<textarea name="commonHeaders" placeholder='{}'>${escapeHtml(JSON.stringify(existingProvider?.commonHeaders ?? {}))}</textarea></label>
        <label class="field-wide">固定查询参数 JSON<textarea name="commonQuery" placeholder='{}'>${escapeHtml(JSON.stringify(existingProvider?.commonQuery ?? {}))}</textarea></label>
      </div>
    </section>
  `;
}

function assetLibraryFormHtml(existingLibrary = null) {
  const enabled = existingLibrary?.enabled ?? true;
  const selectedProviderId = existingLibrary?.providerId ?? "";
  const requiresInitialization = existingLibrary ? referenceAssetLibraryIsBound(existingLibrary.id) : false;
  const readiness = requiresInitialization ? existingLibrary?.readiness ?? (enabled ? "pending" : "disabled") : "not_required";
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>平台标识</h3><span>平台 ProjectName 全局唯一，创建后不可修改</span></div>
      <div class="form-grid">
        <label>素材库名称<input name="name" value="${escapeHtml(existingLibrary?.name ?? "")}" required /></label>
        <label>平台 ProjectName<input name="projectKey" value="${escapeHtml(existingLibrary?.projectKey ?? "")}" ${existingLibrary ? "readonly" : "required"} placeholder="team-assets-prod" /></label>
        <label class="field-wide">管理备注<textarea name="description" placeholder="可选，仅管理员和当前客户可见">${escapeHtml(existingLibrary?.description ?? "")}</textarea></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>上游映射</h3><span>请求时只替换 ProjectName 和上游认证</span></div>
      <div class="form-grid">
        <label>固定渠道<select name="providerId" required>${state.providers.map((provider) => `<option value="${provider.id}" ${provider.id === selectedProviderId ? "selected" : ""}>${escapeHtml(provider.name)} · ${authModeLabel(provider.authMode)} · ${statusLabel(provider.status)}</option>`).join("")}</select></label>
        <label>上游 ProjectName（VOD 留空）<input name="upstreamProjectName" value="${escapeHtml(existingLibrary?.upstreamProjectName ?? "")}" /></label>
        <label>状态<select name="enabled"><option value="true" ${enabled ? "selected" : ""}>启用</option><option value="false" ${enabled ? "" : "selected"}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>素材组状态</h3><span>创建或启用时自动初始化，失败后可在列表中重试</span></div>
      <div class="model-capability-note">
        <span><strong>当前状态</strong>${escapeHtml(readinessLabel(readiness))}</span>
        <span><strong>GroupId</strong>${escapeHtml(requiresInitialization ? existingLibrary?.upstreamGroupId ?? "初始化后自动创建" : "不适用")}</span>
        <span><strong>最近检查</strong>${escapeHtml(existingLibrary?.lastCheckedAt ? formatDate(existingLibrary.lastCheckedAt) : "尚未检查")}</span>
      </div>
      ${existingLibrary?.readinessError ? `<p class="error">${escapeHtml(existingLibrary.readinessError)}</p>` : ""}
    </section>
  `;
}

function openAssetLibraryModal(existingLibrary = null) {
  showModal(
    existingLibrary ? "编辑素材库" : "新增素材库",
    assetLibraryFormHtml(existingLibrary),
    async (form) => {
      const data = new FormData(form);
      const payload = {
        name: data.get("name"),
        providerId: data.get("providerId"),
        upstreamProjectName: data.get("upstreamProjectName"),
        enabled: data.get("enabled") === "true",
        description: data.get("description")
      };
      if (!existingLibrary) payload.projectKey = data.get("projectKey");
      await api(existingLibrary ? `/admin/api/asset-libraries/${existingLibrary.id}` : "/admin/api/asset-libraries", {
        method: existingLibrary ? "PATCH" : "POST",
        body: JSON.stringify(payload)
      });
      closeModal();
      await render();
    },
    existingLibrary ? "保存" : "创建"
  );
}

function openAssetProviderManager() {
  const rows = state.providers.map((provider) => ({
    ...provider,
    assetLibraryCount: state.assetLibraries.filter((library) => library.providerId === provider.id).length
  }));
  showContentModal(
    "素材渠道管理",
    `<div class="content-modal-toolbar"><div><strong>复用平台渠道</strong><p>渠道密钥加密保存，可同时被模型或多个素材库复用。</p></div><button id="add-asset-provider">新增渠道</button></div>${table(rows, ["name", "slug", "baseUrl", "authMode", "status", "assetLibraryCount"], assetProviderActions, { tableKey: "asset-providers", pageSize: 8 })}`,
    () => {
      document.querySelector("#add-asset-provider")?.addEventListener("click", openAssetProviderTypeModal);
      document.querySelectorAll("[data-edit-asset-provider]").forEach((button) => {
        button.addEventListener("click", () => openProviderModal(state.providers.find((provider) => provider.id === button.dataset.editAssetProvider)));
      });
      document.querySelectorAll("[data-configure-volcengine-assets]").forEach((button) => {
        button.addEventListener("click", () => openVolcengineAssetProviderModal(state.providers.find((provider) => provider.id === button.dataset.configureVolcengineAssets)));
      });
      document.querySelectorAll("[data-toggle-asset-provider]").forEach((button) => {
        button.addEventListener("click", () => {
          const status = button.dataset.nextStatus;
          showConfirmModal(status === "available" ? "启用素材渠道" : "停用素材渠道", status === "available" ? "启用后绑定素材库可以继续调用。" : "停用后该渠道绑定的所有素材库将暂时不可用。", async () => {
            await api(`/admin/api/providers/${button.dataset.toggleAssetProvider}`, { method: "PATCH", body: JSON.stringify({ status }) });
            closeModal();
            await render();
          });
        });
      });
    }
  );
}

function assetProviderActions(row) {
  const nextStatus = row.status === "disabled" ? "available" : "disabled";
  const configureAssets = `<button class="secondary" data-configure-volcengine-assets="${escapeHtml(row.id)}">转换配置</button>`;
  return `<div class="row-actions"><button class="secondary" data-edit-asset-provider="${escapeHtml(row.id)}">编辑</button>${configureAssets}<button class="${row.status === "disabled" ? "secondary" : "danger"}" data-toggle-asset-provider="${escapeHtml(row.id)}" data-next-status="${nextStatus}">${row.status === "disabled" ? "启用" : "停用"}</button></div>`;
}

function openProviderModal(existingProvider = null) {
  if (existingProvider?.authMode === "tencent_tc3" && existingProvider.config?.upstreamAccountKey) return openVodAdminModal("channel", { providerId: existingProvider.id });
  if (existingProvider?.authMode === "tencent_tc3") return openTencentProviderModal(existingProvider);
  if (existingProvider?.authMode === "volcengine_ak") return openVolcengineAssetProviderModal(existingProvider);
  if (existingProvider?.config?.imageStrategy === "rightapi-images") return openRightApiImageProviderModal(existingProvider);
  if (existingProvider?.config?.imageStrategy === "tiptotip-images-sync") return openTiptotipImageProviderModal(existingProvider);
  if (existingProvider?.config?.imageStrategy === "volcengine-images-sync") return openVolcengineSyncImageProviderModal(existingProvider);
  if (existingProvider?.config?.imageStrategy === "openai-images-sync") return openOpenAiSyncImageProviderModal(existingProvider);
  if (existingProvider?.config?.imageStrategy === "openai-images-async") return openOpenAiImageProviderModal(existingProvider);
  if (existingProvider?.authMode === "aliyun_ak") return openAliyunYikeProviderModal(existingProvider);
  showModal(
    existingProvider ? "渠道配置" : "新建渠道",
    providerFormHtml(existingProvider),
    async (form) => {
      await api(existingProvider ? `/admin/api/providers/${existingProvider.id}` : "/admin/api/providers", {
        method: existingProvider ? "PATCH" : "POST",
        body: JSON.stringify(providerPayload(new FormData(form)))
      });
      closeModal();
      await render();
    },
    existingProvider ? "保存" : "创建"
  );
}

function openAssetProviderTypeModal() {
  showContentModal(
    "选择素材渠道类型",
    `
      <div class="integration-choice-grid">
        <button id="choose-volcengine-asset-provider" class="integration-choice" type="button"><strong>火山引擎素材库</strong><span>AK/SK 或 Bearer、CreateAsset 与异步状态查询</span></button>
        <button id="choose-generic-asset-provider" class="integration-choice" type="button"><strong>通用素材库渠道</strong><span>保留素材库原始路径和请求体透传</span></button>
      </div>
    `,
    () => {
      document.querySelector("#choose-volcengine-asset-provider")?.addEventListener("click", () => openVolcengineAssetProviderModal());
      document.querySelector("#choose-generic-asset-provider")?.addEventListener("click", () => openProviderModal());
    }
  );
}

function openVolcengineAssetProviderModal(existingProvider = null) {
  showModal(
    existingProvider ? "配置火山引擎素材渠道" : "新增火山引擎素材渠道",
    volcengineAssetProviderFormHtml(existingProvider),
    async (form) => {
      const data = new FormData(form);
      const authMode = data.get("authMode");
      await api(existingProvider ? `/admin/api/providers/${existingProvider.id}` : "/admin/api/providers", {
        method: existingProvider ? "PATCH" : "POST",
        body: JSON.stringify({
          name: data.get("name"),
          slug: data.get("slug"),
          baseUrl: data.get("baseUrl"),
          authMode,
          apiKey: data.get("apiKey") || undefined,
          accessKeyId: data.get("accessKeyId") || undefined,
          accessKeySecret: data.get("accessKeySecret") || undefined,
          commonHeaders: parseStringMap(data.get("commonHeaders"), "固定请求头"),
          commonQuery: parseStringMap(data.get("commonQuery"), "固定查询参数"),
          config: {
            ...(existingProvider?.config ?? {}),
            upstreamAccountKey: String(data.get("upstreamAccountKey") || "").trim(),
            projectName: String(data.get("projectName") || "default").trim(),
            service: String(data.get("service") || "ark").trim(),
            version: String(data.get("version") || "2024-01-01").trim(),
            region: String(data.get("region") || "cn-beijing").trim(),
            assetEndpoint: String(data.get("assetEndpoint") || "/").trim(),
            createAssetGroupAction: String(data.get("createAssetGroupAction") || "CreateAssetGroup").trim(),
            createAssetAction: String(data.get("createAssetAction") || "CreateAsset").trim(),
            getAssetAction: String(data.get("getAssetAction") || "GetAsset").trim(),
            requestConcurrency: Number(data.get("requestConcurrency") || 10),
            fetchTimeoutMs: Number(data.get("fetchTimeoutMs") || 30000)
          },
          status: data.get("status")
        })
      });
      closeModal();
      await render();
    },
    existingProvider ? "保存" : "创建"
  );
  bindVolcengineAssetAuthFields();
}

function bindVolcengineAssetAuthFields() {
  const form = document.querySelector("#modal-form");
  const authMode = form?.elements.namedItem("authMode");
  if (!form || !authMode) return;
  const sync = () => {
    const usesAccessKey = authMode.value === "volcengine_ak";
    const usesApiKey = !["volcengine_ak", "custom_headers", "none"].includes(authMode.value);
    form.querySelectorAll("[data-volcengine-access-key]").forEach((field) => { field.hidden = !usesAccessKey; });
    form.querySelectorAll("[data-volcengine-api-key]").forEach((field) => { field.hidden = !usesApiKey; });
  };
  authMode.addEventListener("change", sync);
  sync();
}

function aliyunYikeProviderFormHtml(existingProvider = null) {
  const status = existingProvider?.status ?? "available";
  const config = existingProvider?.config ?? {};
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>阿里云 Yike 身份</h3><span>AccessKey 仅加密保存；每个渠道固定绑定一套凭证</span></div>
      <div class="form-grid">
        <label>渠道名称<input name="name" value="${escapeHtml(existingProvider?.name ?? "")}" placeholder="阿里云视频渠道" required /></label>
        <label>渠道标识<input name="slug" value="${escapeHtml(existingProvider?.slug ?? "")}" placeholder="aliyun-yike-video-prod" required /></label>
        <label class="field-wide">Yike Base URL<input name="baseUrl" value="${escapeHtml(existingProvider?.baseUrl ?? "")}" placeholder="按实际上游文档填写完整地址" required /></label>
        <label>AccessKey ID<input name="accessKeyId" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "AccessKey ID"}" ${existingProvider ? "" : "required"} /></label>
        <label>AccessKey Secret<input name="accessKeySecret" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "AccessKey Secret"}" ${existingProvider ? "" : "required"} /></label>
        <label>接口版本<input name="version" value="${escapeHtml(config.version ?? "2026-07-07")}" required /></label>
        <label>Region ID<input name="regionId" value="${escapeHtml(config.regionId ?? "")}" placeholder="按渠道要求填写，可留空" /></label>
        <label>请求并发<input name="requestConcurrency" type="number" min="1" max="100" step="1" value="${escapeHtml(config.requestConcurrency ?? 1)}" required /></label>
        <label>状态<select name="status"><option value="available" ${status === "available" ? "selected" : ""}>可用</option><option value="degraded" ${status === "degraded" ? "selected" : ""}>降级</option><option value="disabled" ${status === "disabled" ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>请求规则</h3><span>平台只替换模型字段，Base URL 与路径完全以这里的配置为准</span></div>
      <div class="form-grid">
        <label class="field-wide">固定请求头 JSON<textarea name="commonHeaders" placeholder="可选，例如 {&quot;accept&quot;:&quot;application/json&quot;}">${escapeHtml(JSON.stringify(existingProvider?.commonHeaders ?? {}))}</textarea></label>
        <label class="field-wide">固定查询参数 JSON<textarea name="commonQuery" placeholder="可选，例如 {&quot;安全参数&quot;:&quot;值&quot;}">${escapeHtml(JSON.stringify(existingProvider?.commonQuery ?? {}))}</textarea></label>
      </div>
    </section>
  `;
}

function openAliyunYikeProviderModal(existingProvider = null) {
  showModal(
    existingProvider ? "配置阿里云 Yike 视频渠道" : "新增阿里云 Yike 视频渠道",
    aliyunYikeProviderFormHtml(existingProvider),
    async (form) => {
      const data = new FormData(form);
      await api(existingProvider ? `/admin/api/providers/${existingProvider.id}` : "/admin/api/providers", {
        method: existingProvider ? "PATCH" : "POST",
        body: JSON.stringify({
          name: data.get("name"),
          slug: data.get("slug"),
          baseUrl: data.get("baseUrl"),
          authMode: "aliyun_ak",
          accessKeyId: data.get("accessKeyId") || undefined,
          accessKeySecret: data.get("accessKeySecret") || undefined,
          commonHeaders: parseStringMap(data.get("commonHeaders"), "固定请求头"),
          commonQuery: parseStringMap(data.get("commonQuery"), "固定查询参数"),
          config: {
            service: "yike",
            version: String(data.get("version") || "2026-07-07").trim(),
            regionId: String(data.get("regionId") || "").trim(),
            requestConcurrency: Number(data.get("requestConcurrency") || 1)
          },
          status: data.get("status")
        })
      });
      closeModal();
      await render();
    },
    existingProvider ? "保存" : "创建"
  );
}

function openVideoProviderModal() {
  showContentModal(
    "选择视频渠道类型",
    `
      <div class="integration-choice-grid">
        <button id="choose-vod-video-provider" class="integration-choice" type="button"><strong>腾讯 VOD WAND-Vega</strong><span>SecretId、SecretKey、SubAppId 与独立素材库</span></button>
        <button id="choose-yike-video-provider" class="integration-choice" type="button"><strong>阿里云 Yike</strong><span>AccessKey 签名、路径和版本可配置</span></button>
        <button id="choose-generic-video-provider" class="integration-choice" type="button"><strong>通用视频渠道</strong><span>Bearer/API Key 与自定义路径透传</span></button>
      </div>
    `,
    () => {
      document.querySelector("#choose-vod-video-provider")?.addEventListener("click", () => openVodProviderSetup().catch((error) => alert(error.message)));
      document.querySelector("#choose-yike-video-provider")?.addEventListener("click", () => openAliyunYikeProviderModal());
      document.querySelector("#choose-generic-video-provider")?.addEventListener("click", () => openProviderModal());
    }
  );
}

function openVodAdminModal(area, options = {}) {
  const labels = { channel: "腾讯 VOD 视频渠道配置", pricing: "视频多组件定价与采购成本", operations: "素材操作与视频结算核查" };
  showContentModal(labels[area], '<div id="vod-settings-body">正在加载…</div>', () => {
    const target = document.querySelector("#vod-settings-body");
    let changed = false;
    document.querySelectorAll(".modal-close").forEach(button => button.addEventListener("click", async () => { if (changed) await render(); }));
    renderVodAdmin({ api, view: target, area, ...options, onChange: async () => { changed = true; await loadShared(); } }).then(() => {
      if (options.createProvider) {
        const form = target.querySelector("#vod-provider-create");
        const details = form?.closest("details");
        if (details) details.open = true;
        form?.querySelector('[name="name"]')?.focus();
      }
    }).catch(error => { target.textContent = error.message; });
  });
}

async function openVodProviderSetup() {
  openVodAdminModal("channel", { createProvider: true });
}

function openVideoProviderManager() {
  const providers = state.providers.filter(p => p.authMode === "aliyun_ak" || isGenericVideoProvider(p) || (p.authMode === "tencent_tc3" && p.config?.upstreamAccountKey));
  showContentModal("视频渠道管理", `<div class="content-modal-toolbar"><p>上游连接统一管理，模型和定价分别在现有目录配置。</p><button id="add-video-provider">新增视频渠道</button></div>${table(providers, ["name", "slug", "authMode", "status"], p => `<button type="button" class="secondary" data-video-provider="${escapeHtml(p.id)}">渠道配置</button>`, { tableKey: "video-providers" })}`, () => {
    document.querySelector("#add-video-provider")?.addEventListener("click", openVideoProviderModal);
    document.querySelectorAll("[data-video-provider]").forEach(button => button.addEventListener("click", () => openProviderModal(state.providers.find(p => p.id === button.dataset.videoProvider))));
  });
}

function vodVideoModelFormHtml(existingModel = null) {
  const channel = existingModel?.channel ?? {};
  const providers = state.providers.filter(p => p.authMode === "tencent_tc3" && p.config?.upstreamAccountKey);
  return `<section class="form-section"><div class="form-section-head"><h3>视频模型</h3><span>创建后先到“定价 → 视频定价”配置售价，再启用。</span></div><div class="form-grid">
    ${platformModelField("video", existingModel)}
    <label>显示名称<input name="displayName" value="${escapeHtml(existingModel?.displayName ?? "")}" required /></label>
    <label>渠道<select name="providerId" required>${providers.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === channel.providerId ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join("")}</select></label>
    <label>版本<select name="modelVersion">${["1.0-lite", "1.5-lite", "1.0-pro", "1.0-pro-fast", "1.0-pro-mini", "1.5-pro"].map(v => `<option value="${v}" ${v === channel.requestMapping?.modelVersion ? "selected" : ""}>${v}</option>`).join("")}</select></label>
    <label>素材库<select name="assetLibraryId"><option value="">仅文生视频</option>${state.assetLibraries.filter(l => l.providerType === "tencent_vod").map(l => `<option value="${escapeHtml(l.id)}" data-provider="${escapeHtml(l.providerId)}" ${l.id === channel.assetLibraryId ? "selected" : ""}>${escapeHtml(l.name)}</option>`).join("")}</select></label>
    <input type="hidden" name="enabled" value="${existingModel?.enabled === true}" />
    </div><p>上游模型固定为 wand-vega-video；只可使用同渠道范围的素材库。素材库在“素材服务 → 素材库”创建。</p></section>`;
}

function openVodVideoModelModal(existingModel = null) {
  showModal(existingModel ? "配置视频模型 · 腾讯 VOD" : "新增视频模型 · 腾讯 VOD", vodVideoModelFormHtml(existingModel), async form => {
    const data = new FormData(form);
    const library = state.assetLibraries.find(l => l.id === data.get("assetLibraryId"));
    if (library && library.providerId !== data.get("providerId")) throw new Error("请选择当前渠道的素材库。");
    const channel = existingModel?.channel;
    await saveConfiguredModel(existingModel, data, "video", {
      providerId: data.get("providerId"), upstreamModelKey: "wand-vega-video", endpoint: "/", method: "POST",
      enabled: channel?.enabled ?? false, assetLibraryId: data.get("assetLibraryId") || null,
      requestMapping: { ...channel?.requestMapping, strategy: "tencent-vod-vega-video", modelVersion: data.get("modelVersion") }
    });
    closeModal(); await render();
  }, existingModel ? "保存" : "创建");
  const provider = document.querySelector('#modal-form [name="providerId"]');
  const library = document.querySelector('#modal-form [name="assetLibraryId"]');
  const sync = () => {
    library?.querySelectorAll("option[data-provider]").forEach(option => { option.disabled = option.dataset.provider !== provider?.value; });
    if (library?.selectedOptions[0]?.disabled) library.value = "";
  };
  provider?.addEventListener("change", sync); sync();
}

function openTencentProviderModal(existingProvider = null) {
  showModal(
    existingProvider ? "配置腾讯图片渠道" : "新增腾讯图片渠道",
    tencentProviderFormHtml(existingProvider),
    async (form) => {
      const data = new FormData(form);
      await api(existingProvider ? `/admin/api/providers/${existingProvider.id}` : "/admin/api/providers", {
        method: existingProvider ? "PATCH" : "POST",
        body: JSON.stringify({
          name: data.get("name"),
          slug: data.get("slug"),
          baseUrl: "https://vod.tencentcloudapi.com/",
          authMode: "tencent_tc3",
          secretId: data.get("secretId") || undefined,
          secretKey: data.get("secretKey") || undefined,
          commonHeaders: {},
          commonQuery: {},
          config: {
            service: "vod",
            version: "2018-07-17",
            subAppId: Number(data.get("subAppId")),
            region: String(data.get("region") || "").trim(),
            requestConcurrency: Number(data.get("requestConcurrency") || 1)
          },
          status: data.get("status")
        })
      });
      closeModal();
      await render();
    },
    existingProvider ? "保存" : "创建"
  );
}

function openOpenAiImageProviderModal(existingProvider = null) {
  showModal(
    existingProvider ? "配置通用图片渠道" : "新增通用图片渠道",
    openAiImageProviderFormHtml(existingProvider),
    async (form) => {
      const data = new FormData(form);
      await api(existingProvider ? `/admin/api/providers/${existingProvider.id}` : "/admin/api/providers", {
        method: existingProvider ? "PATCH" : "POST",
        body: JSON.stringify({
          name: data.get("name"),
          slug: data.get("slug"),
          baseUrl: data.get("baseUrl"),
          authMode: "bearer",
          apiKey: data.get("apiKey") || undefined,
          commonHeaders: {},
          commonQuery: {},
          config: {
            kind: "image",
            imageStrategy: "openai-images-async",
            requestConcurrency: Number(data.get("requestConcurrency") || 4)
          },
          status: data.get("status")
        })
      });
      closeModal();
      await render();
    },
    existingProvider ? "保存" : "创建"
  );
}

function openOpenAiSyncImageProviderModal(existingProvider = null) {
  showModal(
    existingProvider ? "配置官方同步图像渠道" : "新增官方同步图像渠道",
    openAiSyncImageProviderFormHtml(existingProvider),
    async (form) => {
      const data = new FormData(form);
      await api(existingProvider ? `/admin/api/providers/${existingProvider.id}` : "/admin/api/providers", {
        method: existingProvider ? "PATCH" : "POST",
        body: JSON.stringify({
          name: data.get("name"), slug: data.get("slug"), baseUrl: data.get("baseUrl"), authMode: "bearer",
          apiKey: data.get("apiKey") || undefined, commonHeaders: {}, commonQuery: {},
          config: {
            kind: "image",
            imageStrategy: "openai-images-sync",
            requestConcurrency: Number(data.get("requestConcurrency") || 4),
            requestTimeoutMs: Number(data.get("requestTimeoutSeconds") || 600) * 1000
          },
          status: data.get("status")
        })
      });
      closeModal();
      await render();
    },
    existingProvider ? "保存" : "创建"
  );
}

function openAiSyncImageProviderFormHtml(existingProvider = null) {
  const status = existingProvider?.status ?? "available";
  const config = existingProvider?.config ?? {};
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>官方同步图像协议</h3><span>固定调用 GPT Image 2；API Key 由平台加密保存</span></div>
      <div class="form-grid">
        <label>渠道名称<input name="name" value="${escapeHtml(existingProvider?.name ?? "官方同步图像渠道")}" required /></label>
        <label>渠道标识<input name="slug" value="${escapeHtml(existingProvider?.slug ?? "official-sync-image")}" required /></label>
        <label class="field-wide">上游 Base URL<input name="baseUrl" value="${escapeHtml(existingProvider?.baseUrl ?? "http://101.37.165.153/v1")}" placeholder="http://101.37.165.153/v1" required /></label>
        <label class="field-wide">Bearer API Key<input name="apiKey" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "填写 GPT Image 2 API Key"}" ${existingProvider ? "" : "required"} /></label>
        <label>请求并发<input name="requestConcurrency" type="number" min="1" max="100" step="1" value="${escapeHtml(config.requestConcurrency ?? 4)}" required /></label>
        <label>上游请求超时（秒）<input name="requestTimeoutSeconds" type="number" min="1" max="1800" step="1" value="${escapeHtml(Math.round((config.requestTimeoutMs ?? 600000) / 1000))}" required /></label>
        <label>状态<select name="status"><option value="available" ${status === "available" ? "selected" : ""}>可用</option><option value="degraded" ${status === "degraded" ? "selected" : ""}>降级</option><option value="disabled" ${status === "disabled" ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>固定能力</h3><span>平台根据 reference_images 自动选择生成或编辑接口</span></div>
      <div class="form-grid">
        <label>文生图路径<input value="/images/generations" readonly /></label>
        <label>图生图路径<input value="/images/edits" readonly /></label>
        <label>平台输出数量<input value="1" readonly /></label>
        <label>默认上游模型 ID<input value="gpt-image-2" readonly /></label>
      </div>
    </section>
  `;
}

function openTiptotipImageProviderModal(existingProvider = null) {
  showModal(
    existingProvider ? "配置 Tiptotip 生图渠道" : "新增 Tiptotip 生图渠道",
    tiptotipImageProviderFormHtml(existingProvider),
    async (form) => {
      const data = new FormData(form);
      await api(existingProvider ? `/admin/api/providers/${existingProvider.id}` : "/admin/api/providers", {
        method: existingProvider ? "PATCH" : "POST",
        body: JSON.stringify({
          name: data.get("name"),
          slug: data.get("slug"),
          baseUrl: data.get("baseUrl"),
          authMode: "bearer",
          apiKey: data.get("apiKey") || undefined,
          commonHeaders: {},
          commonQuery: {},
          config: {
            kind: "image",
            imageStrategy: "tiptotip-images-sync",
            requestConcurrency: Number(data.get("requestConcurrency") || 4),
            requestTimeoutMs: Number(data.get("requestTimeoutSeconds") || 600) * 1000
          },
          status: data.get("status")
        })
      });
      closeModal();
      await render();
    },
    existingProvider ? "保存" : "创建"
  );
}

function tiptotipImageProviderFormHtml(existingProvider = null) {
  const status = existingProvider?.status ?? "available";
  const config = existingProvider?.config ?? {};
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>Tiptotip 图像生成 API</h3><span>同步 JSON 接口由平台后台执行，并对外包装为 taskId 异步任务</span></div>
      <div class="form-grid">
        <label>渠道名称<input name="name" value="${escapeHtml(existingProvider?.name ?? "Tiptotip 生图渠道")}" required /></label>
        <label>渠道标识<input name="slug" value="${escapeHtml(existingProvider?.slug ?? "tiptotip-images")}" required /></label>
        <label class="field-wide">上游 Base URL<input name="baseUrl" value="${escapeHtml(existingProvider?.baseUrl ?? "https://ai.tiptotip.cn/v1")}" placeholder="https://ai.tiptotip.cn/v1" required /></label>
        <label class="field-wide">API Key<input name="apiKey" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "填写上游 API Key"}" ${existingProvider ? "" : "required"} /></label>
        <label>请求超时（秒）<input name="requestTimeoutSeconds" type="number" min="1" max="1800" step="1" value="${escapeHtml((config.requestTimeoutMs ?? 600000) / 1000)}" required /></label>
        <label>请求并发<input name="requestConcurrency" type="number" min="1" max="100" step="1" value="${escapeHtml(config.requestConcurrency ?? 4)}" required /></label>
        <label>状态<select name="status"><option value="available" ${status === "available" ? "selected" : ""}>可用</option><option value="degraded" ${status === "degraded" ? "selected" : ""}>降级</option><option value="disabled" ${status === "disabled" ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>固定协议</h3><span>Bearer 鉴权；文生图与图生图统一调用 JSON 接口</span></div>
      <div class="form-grid">
        <label>上游路径<input value="POST /images/generations" readonly /></label>
        <label>参考图字段<input value="image: string | string[]" readonly /></label>
        <label>上游响应<input value="data[].url / data[].b64_json" readonly /></label>
        <label>平台响应<input value="202 + taskId" readonly /></label>
      </div>
    </section>`;
}

function openVolcengineSyncImageProviderModal(existingProvider = null) {
  showModal(
    existingProvider ? "配置火山方舟同步图片渠道" : "新增火山方舟同步图片渠道",
    volcengineSyncImageProviderFormHtml(existingProvider),
    async (form) => {
      const data = new FormData(form);
      await api(existingProvider ? `/admin/api/providers/${existingProvider.id}` : "/admin/api/providers", {
        method: existingProvider ? "PATCH" : "POST",
        body: JSON.stringify({
          name: data.get("name"),
          slug: data.get("slug"),
          baseUrl: data.get("baseUrl"),
          authMode: "bearer",
          apiKey: data.get("apiKey") || undefined,
          commonHeaders: {},
          commonQuery: {},
          config: {
            kind: "image",
            imageStrategy: "volcengine-images-sync",
            requestConcurrency: Number(data.get("requestConcurrency") || 4)
          },
          status: data.get("status")
        })
      });
      closeModal();
      await render();
    },
    existingProvider ? "保存" : "创建"
  );
}

function volcengineSyncImageProviderFormHtml(existingProvider = null) {
  const status = existingProvider?.status ?? "available";
  const config = existingProvider?.config ?? {};
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>火山方舟图片生成 API</h3><span>同步 JSON 接口由平台后台执行，并对外包装为 taskId 异步任务</span></div>
      <div class="form-grid">
        <label>渠道名称<input name="name" value="${escapeHtml(existingProvider?.name ?? "火山方舟同步图片渠道")}" required /></label>
        <label>渠道标识<input name="slug" value="${escapeHtml(existingProvider?.slug ?? "volcengine-ark-images")}" required /></label>
        <label class="field-wide">上游 Base URL<input name="baseUrl" value="${escapeHtml(existingProvider?.baseUrl ?? "https://ark.cn-beijing.volces.com/api/v3")}" placeholder="https://ark.cn-beijing.volces.com/api/v3" required /></label>
        <label class="field-wide">API Key<input name="apiKey" type="password" autocomplete="new-password" placeholder="${existingProvider ? "已加密保存，留空保持不变" : "填写 ARK_API_KEY"}" ${existingProvider ? "" : "required"} /></label>
        <label>请求并发<input name="requestConcurrency" type="number" min="1" max="100" step="1" value="${escapeHtml(config.requestConcurrency ?? 4)}" required /></label>
        <label>状态<select name="status"><option value="available" ${status === "available" ? "selected" : ""}>可用</option><option value="degraded" ${status === "degraded" ? "selected" : ""}>降级</option><option value="disabled" ${status === "disabled" ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>固定协议</h3><span>Bearer 鉴权；文生图与图生图统一调用 JSON 接口</span></div>
      <div class="form-grid">
        <label>上游路径<input value="POST /images/generations" readonly /></label>
        <label>参考图字段<input value="image: string | string[]" readonly /></label>
        <label>上游响应<input value="data[].url" readonly /></label>
        <label>平台响应<input value="202 + taskId" readonly /></label>
      </div>
    </section>`;
}

function openRightApiImageProviderModal(existingProvider = null) {
  showModal(
    existingProvider ? "配置 RightAPI 图片渠道" : "新增 RightAPI 图片渠道",
    rightApiImageProviderFormHtml(existingProvider),
    async (form) => {
      const data = new FormData(form);
      await api(existingProvider ? `/admin/api/providers/${existingProvider.id}` : "/admin/api/providers", {
        method: existingProvider ? "PATCH" : "POST",
        body: JSON.stringify({
          name: data.get("name"),
          slug: data.get("slug"),
          baseUrl: data.get("baseUrl"),
          authMode: "bearer",
          apiKey: data.get("apiKey") || undefined,
          commonHeaders: {},
          commonQuery: {},
          config: {
            kind: "image",
            imageStrategy: "rightapi-images",
            requestConcurrency: Number(data.get("requestConcurrency") || 4)
          },
          status: data.get("status")
        })
      });
      closeModal();
      await render();
    },
    existingProvider ? "保存" : "创建"
  );
}

function openImageProviderModal() {
  showContentModal(
    "选择图片渠道类型",
    `
      <div class="integration-choice-grid">
        <button id="choose-tencent-image-provider" class="integration-choice" type="button"><strong>腾讯 VOD TC3</strong><span>SecretId、SecretKey 与 SubAppId</span></button>
        <button id="choose-rightapi-image-provider" class="integration-choice" type="button"><strong>RightAPI 图片渠道</strong><span>URL 参考图转 Base64 与专用任务状态判断</span></button>
        <button id="choose-openai-image-provider" class="integration-choice" type="button"><strong>通用 Bearer 图片渠道</strong><span>可变 Base URL、Bearer Key 与自定义路径</span></button>
        <button id="choose-openai-sync-image-provider" class="integration-choice" type="button"><strong>官方同步图像渠道</strong><span>固定 GPT Image 2、生成与编辑接口，返回平台图片 URL</span></button>
        <button id="choose-tiptotip-image-provider" class="integration-choice" type="button"><strong>Tiptotip 生图渠道</strong><span>支持 URL 参考图、多张结果与平台异步任务</span></button>
        <button id="choose-volcengine-sync-image-provider" class="integration-choice" type="button"><strong>火山方舟同步图片渠道</strong><span>Base URL 与 API Key 可替换，平台包装为 taskId 异步任务</span></button>
      </div>
    `,
    () => {
      document.querySelector("#choose-tencent-image-provider")?.addEventListener("click", () => openTencentProviderModal());
      document.querySelector("#choose-rightapi-image-provider")?.addEventListener("click", () => openRightApiImageProviderModal());
      document.querySelector("#choose-openai-image-provider")?.addEventListener("click", () => openOpenAiImageProviderModal());
      document.querySelector("#choose-openai-sync-image-provider")?.addEventListener("click", () => openOpenAiSyncImageProviderModal());
      document.querySelector("#choose-tiptotip-image-provider")?.addEventListener("click", () => openTiptotipImageProviderModal());
      document.querySelector("#choose-volcengine-sync-image-provider")?.addEventListener("click", () => openVolcengineSyncImageProviderModal());
    }
  );
}

function directPresetFormHtml(adapterKey, displayName, modelKey) {
  return `
    <div class="form-grid">
      <label>平台模型 ID<input name="adapterKey" value="${escapeHtml(adapterKey)}" required /></label>
      <label>展示名<input name="displayName" value="${escapeHtml(displayName)}" required /></label>
      <label>供应商模型 ID<input name="modelKey" value="${escapeHtml(modelKey)}" required /></label>
      <label>供应商密钥<input name="apiKey" type="password" autocomplete="new-password" required /></label>
      <label>基础地址<input name="baseUrl" placeholder="留空使用官方默认地址" /></label>
    </div>
  `;
}

const textProtocolChoices = [
  ["anthropic-messages", "Anthropic Messages（Claude）"],
  ["openai-responses", "OpenAI Responses（Codex）"],
  ["openai-chat-compatible", "OpenAI Chat Completions 兼容"]
];

function textProtocolOptions(selected = "anthropic-messages") {
  return textProtocolChoices
    .map(([value, label]) => `<option value="${value}" ${value === selected ? "selected" : ""}>${label}</option>`)
    .join("");
}

function textChannelFormHtml() {
  return `
    <section class="form-section">
      <div class="form-section-head">
        <h3>上游渠道</h3>
        <span>文本模型采用官方兼容路径，客户只需要替换 Base URL</span>
      </div>
      <div class="form-grid">
        <label>渠道名称<input name="name" placeholder="Claude 官方渠道" required /></label>
        <label>渠道标识<input name="slug" placeholder="claude-official" required /></label>
        <label>兼容协议<select name="protocol">${textProtocolOptions()}</select></label>
        <label class="field-wide">上游 Base URL<input name="baseUrl" placeholder="https://api.anthropic.com/v1" required /></label>
        <label class="field-wide">供应商密钥<input name="apiKey" type="password" autocomplete="new-password" required /></label>
        <label>状态<select name="status"><option value="available">可用</option><option value="disabled">停用</option></select></label>
        <label>模型默认状态<select name="enabled"><option value="true">启用</option><option value="false">停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head">
        <h3>批量模型</h3>
        <span>每行填写“平台模型 ID = 上游模型 ID”；Responses、Chat Completions 与 Messages 均保留官方调用路径</span>
      </div>
      <label class="field-wide">模型映射列表<textarea name="modelIds" placeholder="claude-sonnet-official = claude-sonnet-4-5&#10;claude-opus-official = claude-opus-4-1&#10;claude-haiku-4-5" required></textarea></label>
    </section>
  `;
}

function batchTextModelsFormHtml(selectedProviderId = "") {
  const existingModels = state.models
    .filter((model) => model.capability === "text")
    .flatMap((model) => (model.channels ?? [model.channel]).filter((channel) => channel?.providerId === selectedProviderId).map((channel) => ({ ...model, channel, upstreamModelKey: channel.upstreamModelKey })))
    .sort((left, right) => left.modelKey.localeCompare(right.modelKey));
  const protocol = existingModels[0]?.channel?.requestMapping?.strategy ?? state.providers.find((provider) => provider.id === selectedProviderId)?.config?.protocol ?? "anthropic-messages";
  const enabled = existingModels[0]?.channel?.enabled !== false;
  const mappings = existingModels.filter((model) => model.channel?.requestMapping?.strategy === protocol)
    .map((model) => `${model.modelKey} = ${model.upstreamModelKey ?? model.modelKey}`).join("\n");
  return `
    <section class="form-section">
      <div class="form-section-head">
        <h3>公共配置</h3>
        <span>同一渠道、同一协议的文本模型统一保存；已有模型 ID 会追加或更新当前渠道的路由</span>
      </div>
      <div class="form-grid">
        <label>渠道<select name="providerId">${state.providers.map((provider) => `<option value="${provider.id}" ${provider.id === selectedProviderId ? "selected" : ""}>${escapeHtml(provider.name)}</option>`).join("")}</select></label>
        <label>兼容协议<select name="protocol">${textProtocolOptions(protocol)}</select></label>
        <label>启用<select name="enabled"><option value="true" ${enabled ? "selected" : ""}>启用</option><option value="false" ${enabled ? "" : "selected"}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head">
        <h3>模型 ID</h3>
        <span>保存会新增或更新列表中的模型；移除一行不会删除已有模型</span>
      </div>
      <label class="field-wide">模型映射<textarea name="modelIds" placeholder="claude-sonnet-official = claude-sonnet-4-5&#10;claude-sonnet-channel-b = claude-sonnet-4-5&#10;claude-haiku-4-5" required>${escapeHtml(mappings)}</textarea></label>
    </section>
  `;
}

function adapterFormHtml(existingModel = null) {
  const selectedProviderId = existingModel?.provider?.id ?? "";
  const channel = existingModel?.channel ?? {};
  const requestMapping = channel.requestMapping ?? {};
  const responseMapping = channel.responseMapping ?? {};
  const poll = channel.poll ?? {};
  const strategy = videoStrategy(requestMapping.strategy);
  const isYike = strategy === "aliyun-yike-video";
  const selectedAssetLibraryId = channel.assetLibraryId ?? "";
  const assetLibraries = videoReferenceAssetLibraries(selectedAssetLibraryId);
  const referenceAssets = videoReferenceAssetRows(requestMapping);
  return `
    <section class="form-section">
      <div class="form-section-head">
        <h3>模型信息</h3>
        <span>权限和日志关联平台模型 ID，售价和预扣以实际渠道模型的定价为准</span>
      </div>
      <div class="form-grid">
        <label>渠道<select name="providerId" required>${videoProviderOptionsHtml(strategy, selectedProviderId)}</select></label>
        <label>展示名<input name="displayName" value="${escapeHtml(existingModel?.displayName ?? "")}" required /></label>
        ${platformModelField("video", existingModel)}
        <label>上游模型 ID<input name="modelKey" value="${escapeHtml(existingModel?.upstreamModelKey ?? "")}" required /></label>
        <input name="capability" type="hidden" value="video" />
        <label>接入策略<select name="strategy"><option value="volcengine-seedance" ${strategy === "volcengine-seedance" ? "selected" : ""}>火山官方 Seedance</option><option value="generic-async-video" ${strategy === "generic-async-video" ? "selected" : ""}>通用异步视频</option><option value="aliyun-yike-video" ${isYike ? "selected" : ""}>阿里云 Yike 视频</option></select></label>
        <label>启用<select name="enabled"><option value="true" ${existingModel?.enabled === false ? "" : "selected"}>启用</option><option value="false" ${existingModel?.enabled === false ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head">
        <h3>参考素材转换</h3>
        <span>绑定后，平台先把命中路径的 URL 批量转换为 asset:// URI，再提交视频任务</span>
      </div>
      <div class="form-grid">
        <label class="field-wide">参考素材库<select name="assetLibraryId">
          <option value="">不转换参考素材</option>
          ${assetLibraries
            .map((library) => `<option value="${escapeHtml(library.id)}" ${library.id === selectedAssetLibraryId ? "selected" : ""}>${escapeHtml(library.name)} · ${escapeHtml(library.upstreamProjectName)} · ${escapeHtml(readinessLabel(library.readiness ?? "pending"))}</option>`)
            .join("")}
        </select></label>
      </div>
      <div id="reference-asset-editor" class="multiplier-editor" ${selectedAssetLibraryId ? "" : "hidden"}>
        <div class="multiplier-editor-head">
          <div><strong>参考素材路径</strong><span>数组使用 [*]；图片、视频、音频使用相同转换流程并保持原始顺序</span></div>
          <button id="add-reference-asset-rule" class="secondary" type="button">新增路径</button>
        </div>
        <div id="reference-asset-rows">${referenceAssets.map(referenceAssetRowHtml).join("")}</div>
      </div>
      ${assetLibraries.length ? "" : '<div class="empty compact">请先在素材库页面创建并启用素材库。</div>'}
    </section>
    <section class="form-section">
      <div class="form-section-head">
        <h3>平台调用入口</h3>
        <span>视频使用平台固定入口，上游路径由当前模型配置</span>
      </div>
      <div class="form-grid">
        <label>视频创建入口<input value="/v1/videos/generations" readonly /></label>
        <label>任务查询入口<input value="/v1/tasks/{taskId}" readonly /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head">
        <h3>上游接口</h3>
        <span data-video-upstream-note>${isYike ? "Yike 仅保留上游路径配置，平台使用官方 Action 和任务字段映射。" : "平台收到请求后转发到这里，除平台模型 ID 外其余业务字段保持原值。"}</span>
      </div>
      <div class="form-grid">
        <label class="field-wide">上游创建路径<input name="createEndpoint" value="${escapeHtml(channel.endpoint ?? "/")}" placeholder="Yike 通常为 /；通用渠道填写实际路径" required /></label>
        <label class="field-wide">上游查询路径模板<input name="pollEndpoint" value="${escapeHtml(poll.endpoint ?? (isYike ? "/" : ""))}" placeholder="Yike 通常为 /；通用渠道可使用 {taskId}" required /></label>
        <label>上游查询方法<select name="pollMethod" ${isYike ? "disabled" : ""}><option value="GET" ${String(poll.method ?? (isYike ? "POST" : "GET")).toUpperCase() === "GET" ? "selected" : ""}>GET</option><option value="POST" ${String(poll.method ?? (isYike ? "POST" : "GET")).toUpperCase() === "POST" ? "selected" : ""}>POST</option></select></label>
        <label class="field-wide">上游模型字段<input name="providerModelPath" value="${escapeHtml(requestMapping.modelPath ?? (isYike ? "$.Model" : "$.model"))}" placeholder="Yike 使用 $.Model；通用渠道按实际上游字段填写" ${isYike ? "readonly" : ""} /></label>
        <label>创建 Action<input name="createAction" value="${escapeHtml(requestMapping.action ?? (isYike ? "SubmitVideoGenerationJob" : ""))}" placeholder="Yike: SubmitVideoGenerationJob" ${isYike ? "readonly" : ""} /></label>
        <label>查询 Action<input name="pollAction" value="${escapeHtml(poll.action ?? (isYike ? "GetVideoGenerationJob" : ""))}" placeholder="Yike: GetVideoGenerationJob" ${isYike ? "readonly" : ""} /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>创建响应记录</h3><span data-video-create-mapping-note>${isYike ? "Yike 使用官方任务字段映射，响应内容仍原样返回。" : "响应仍原样返回，以下字段只用于任务状态和计费记录。"}</span></div>
      <div class="form-grid">
        <label>任务 ID 字段<input name="responseTaskIdPath" value="${escapeHtml(responseMapping.taskIdPath ?? (isYike ? "$.JobId" : "$.id"))}" placeholder="Yike: $.JobId" ${isYike ? "readonly" : ""} /></label>
        <label>状态字段<input name="responseStatusPath" value="${escapeHtml(responseMapping.statusPath ?? (isYike ? "$.VideoGenerationJob.Status" : "$.status"))}" placeholder="Yike: 查询时读取状态" ${isYike ? "readonly" : ""} /></label>
        <label>失败消息字段<input name="responseErrorPath" value="${escapeHtml(responseMapping.errorPath ?? (isYike ? "$.VideoGenerationJob.ErrorMessage" : "$.error.message"))}" placeholder="例如 $.data.error.message" ${isYike ? "readonly" : ""} /></label>
        <label>输出记录字段<input name="responseOutputPath" value="${escapeHtml(responseMapping.outputPath ?? (isYike ? "$.VideoGenerationJob.Output" : "$.data"))}" placeholder="Yike: $.VideoGenerationJob.Output" ${isYike ? "readonly" : ""} /></label>
        ${isYike ? "" : '<label>实际输出 token 字段<input name="responseUsageOutputTokensPath" value="' + escapeHtml(responseMapping.usageOutputTokensPath ?? "$.usage.completion_tokens") + '" placeholder="例如 $.usage.completion_tokens" /></label>'}
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>查询响应记录</h3><span data-video-query-mapping-note>${isYike ? "Yike 使用官方查询字段，按原渠道查询并由后台对账补齐结算。" : "用户查询和后台对账均访问原渠道，终态结算保持幂等。"}</span></div>
      <div class="form-grid">
        <label>POST 查询任务 ID 字段<input name="pollTaskIdPath" value="${escapeHtml(poll.taskIdPath ?? (isYike ? "$.JobId" : "$.id"))}" placeholder="Yike: $.JobId" ${isYike ? "readonly" : ""} /></label>
        <label>查询状态字段<input name="pollStatusPath" value="${escapeHtml(poll.statusPath ?? (isYike ? "$.VideoGenerationJob.Status" : "$.status"))}" placeholder="Yike: $.VideoGenerationJob.Status" ${isYike ? "readonly" : ""} /></label>
        <label>查询失败消息字段<input name="pollErrorPath" value="${escapeHtml(poll.errorPath ?? (isYike ? "$.VideoGenerationJob.ErrorMessage" : "$.error.message"))}" placeholder="例如 $.data.error.message" ${isYike ? "readonly" : ""} /></label>
        <label>查询输出记录字段<input name="pollOutputPath" value="${escapeHtml(poll.outputPath ?? (isYike ? "$.VideoGenerationJob.Output" : "$.data"))}" placeholder="Yike: $.VideoGenerationJob.Output" ${isYike ? "readonly" : ""} /></label>
      </div>
    </section>
  `;
}
function imageModelFormHtml(existingModel = null) {
  const providers = state.providers.filter((provider) => provider.authMode === "tencent_tc3" && !provider.config?.upstreamAccountKey);
  const mapping = existingModel?.channel?.requestMapping ?? {};
  const selectedPreset = state.imageModelPresets.find(
    (preset) => preset.modelName === mapping.modelName && preset.modelVersion === mapping.modelVersion
  ) ?? state.imageModelPresets[0];
  const quantity = mapping.quantity ?? selectedPreset?.quantity ?? { default: 1, max: 1, reserveStrategy: "max" };
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>平台模型</h3><span>渠道可关联已有平台模型 ID，权限绑定平台 ID，计费跟随实际渠道模型定价</span></div>
      <div class="form-grid">
        ${platformModelField("image", existingModel)}
        <label>展示名<input name="displayName" value="${escapeHtml(existingModel?.displayName ?? selectedPreset?.displayName ?? "")}" required /></label>
        <label>腾讯图片渠道<select name="providerId" required>${providers.map((provider) => `<option value="${provider.id}" ${provider.id === existingModel?.provider?.id ? "selected" : ""}>${escapeHtml(provider.name)} · SubAppId ${escapeHtml(provider.config?.subAppId ?? "-")}</option>`).join("")}</select></label>
        <label>状态<select name="enabled"><option value="true" ${existingModel?.enabled === false ? "" : "selected"}>启用</option><option value="false" ${existingModel?.enabled === false ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>腾讯模型预设</h3><span>仅提供腾讯 VOD 正式资料中完整列出的 ModelName 与 ModelVersion 组合</span></div>
      <div class="form-grid">
        <label class="field-wide">模型预设<select name="presetId" required>${state.imageModelPresets.map((preset) => `<option value="${escapeHtml(preset.id)}" ${preset.id === selectedPreset?.id ? "selected" : ""}>${escapeHtml(preset.displayName)} · ${escapeHtml(preset.modelName)} / ${escapeHtml(preset.modelVersion)}</option>`).join("")}</select></label>
      </div>
      <div id="image-preset-capabilities" class="model-capability-note"></div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>数量与预冻结</h3><span>支持 OutputImageCount 的模型按请求张数冻结；其他模型必须按最大可能输出数量冻结</span></div>
      <div class="form-grid">
        <label>数量策略<select name="reserveStrategy"><option value="requested" ${quantity.reserveStrategy === "requested" ? "selected" : ""}>按请求 OutputImageCount</option><option value="max" ${quantity.reserveStrategy === "max" ? "selected" : ""}>按配置上限预冻结</option></select></label>
        <label>最大输出张数<input name="maxOutputImages" type="number" min="1" max="32" step="1" value="${escapeHtml(quantity.max ?? 1)}" required /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>固定接口</h3><span>已受理任务固定原渠道查询，后台对账补齐终态和结算</span></div>
      <div class="form-grid">
        <label>创建入口<input value="/v1/images/generations" readonly /></label>
        <label>任务查询入口<input value="/v1/tasks/{taskId}" readonly /></label>
        <label>创建 Action<input value="CreateAigcImageTask" readonly /></label>
        <label>查询 Action<input value="DescribeTaskDetail" readonly /></label>
      </div>
    </section>
  `;
}
function bindImageModelPresetForm() {
  const select = document.querySelector('.modal [name="presetId"]');
  const strategy = document.querySelector('.modal [name="reserveStrategy"]');
  const maximum = document.querySelector('.modal [name="maxOutputImages"]');
  const note = document.querySelector("#image-preset-capabilities");
  if (!select || !strategy || !maximum || !note) return;
  const sync = (resetMaximum = false) => {
    const preset = state.imageModelPresets.find((item) => item.id === select.value);
    if (!preset) return;
    const supportsCount = preset.quantity?.reserveStrategy === "requested";
    const requestedOption = strategy.querySelector('option[value="requested"]');
    requestedOption.disabled = !supportsCount;
    if (!supportsCount) strategy.value = "max";
    if (resetMaximum) maximum.value = String(preset.quantity?.max ?? 1);
    note.innerHTML = `
      <span><strong>ModelName</strong>${escapeHtml(preset.modelName)}</span>
      <span><strong>ModelVersion</strong>${escapeHtml(preset.modelVersion)}</span>
      <span><strong>分辨率</strong>${escapeHtml(preset.resolutions?.join("、") || "由模型业务字段决定")}</span>
      <span><strong>比例</strong>${escapeHtml(preset.aspectRatios?.join("、") || "由模型或提示词决定")}</span>
      <span><strong>参考图上限</strong>${escapeHtml(preset.maxReferenceImages ?? "官方未明确")}</span>
    `;
  };
  select.addEventListener("change", () => sync(true));
  sync(false);
}

function videoTokenPricingFields(metadata = {}) {
  const prices = metadata?.videoTokenPricing;
  return `<section class="form-section"><div class="form-section-head"><h3>按参考视频区分 token 售价</h3><span>1 积分 = 1 元人民币。按实际视频输入自动分档；只填写已确认报价的分辨率。</span></div>
    <label>自动分档<select name="videoTokenPricingEnabled"><option value="false" ${prices ? "" : "selected"}>关闭，使用统一输出单价</option><option value="true" ${prices ? "selected" : ""}>开启，按分辨率和参考视频选择单价</option></select></label>
    <div class="form-grid">${["480p", "720p", "1080p", "4k"].map((resolution) => `<label>${resolution} 无视频输入积分/百万 token<input name="videoWithout${resolution}" type="number" min="0" step="0.000001" value="${escapeHtml(prices?.[resolution]?.withoutVideoInput ?? "")}" /></label><label>${resolution} 有视频输入积分/百万 token<input name="videoWith${resolution}" type="number" min="0" step="0.000001" value="${escapeHtml(prices?.[resolution]?.withVideoInput ?? "")}" /></label>`).join("")}</div>
    <p class="field-help">开启自动分档会自动切换为按真实输出 token 计费；选择按单位会关闭自动分档。每档价格必须成对填写；开启后，未配置分辨率的请求会被拒绝。图片和音频参考属于无视频输入；URL 或私域素材形式的 video_url 均属于视频输入。480P 的 Seedance 2.5 报价示例：无视频 70，有视频 42；其他版本与分辨率请按实际报价填写。</p></section>`;
}

function bindVideoPricingEditor() {
  const form = document.querySelector("#modal-form");
  const mode = form?.querySelector('[name="pricingMode"]');
  const tiers = form?.querySelector('[name="videoTokenPricingEnabled"]');
  if (!mode || !tiers) return;
  const sync = () => {
    const enabled = tiers.value === "true";
    if (enabled) mode.value = "token";
    for (const resolution of ["480p", "720p", "1080p", "4k"]) {
      for (const prefix of ["videoWithout", "videoWith"]) {
        const input = form.querySelector(`[name="${prefix}${resolution}"]`);
        if (input) input.disabled = !enabled;
      }
    }
  };
  tiers.addEventListener("change", sync);
  mode.addEventListener("change", () => {
    if (mode.value === "unit") tiers.value = "false";
    sync();
  });
  sync();
}

function videoTokenPricingMetadata(get, existing = {}, pricingMode = "token") {
  const metadata = { ...existing };
  const reserve = get("videoReserveCreditsPerSecond");
  if (reserve !== undefined && reserve !== null) {
    if (!Number.isFinite(Number(reserve)) || Number(reserve) < 0) throw new Error("模型每秒预扣积分必须为非负数字。");
    metadata.videoReserveCreditsPerSecond = Number(reserve);
  }
  delete metadata.videoTokenPricingSelection;
  delete metadata.videoTokenPricing;
  if (get("videoTokenPricingEnabled") !== "true") return metadata;
  if (pricingMode !== "token") throw new Error("自动分档需要按真实输出 token 计费，请切换计费方式后保存。");
  const table = {};
  for (const resolution of ["480p", "720p", "1080p", "4k"]) {
    const without = String(get(`videoWithout${resolution}`) ?? "").trim();
    const withVideo = String(get(`videoWith${resolution}`) ?? "").trim();
    if (!without && !withVideo) continue;
    if (!without || !withVideo || !Number.isFinite(Number(without)) || !Number.isFinite(Number(withVideo)) || Number(without) < 0 || Number(withVideo) < 0) throw new Error(`${resolution} 的无视频、有视频单价需要成对填写，且必须为非负数字。`);
    table[resolution] = { withoutVideoInput: Number(without), withVideoInput: Number(withVideo) };
  }
  if (!Object.keys(table).length) throw new Error("开启自动分档后，至少配置一个分辨率的两档价格。");
  return { ...metadata, videoTokenPricing: table };
}

function videoModelReservationFields(rule) {
  const rate = rule?.metadata?.videoReserveCreditsPerSecond ?? 0;
  return `<section class="form-section"><div class="form-section-head"><h3>模型预扣</h3><span>预扣规则与当前渠道模型价格一起保存。</span></div><label>每秒预扣积分<input name="videoReserveCreditsPerSecond" type="number" min="0" step="0.000001" value="${escapeHtml(rate)}" /></label><p class="field-help">按输出 token 计费时必须大于 0。按请求秒数冻结，智能时长按该渠道模型最大时长冻结；终态按真实 token 费用结算并释放余量。1 积分 = 1 元人民币。通用协议的用量字段映射在渠道协议配置中维护。</p></section>`;
}

function pricingChannelModels(capability) {
  return state.models.filter((model) => model.capability === capability && (model.enabled || model.channels?.some(c => c.requestMapping?.strategy === "tencent-vod-vega-video"))).flatMap((model) =>
    (model.channels ?? (model.channel ? [model.channel] : [])).filter((channel) => channel.enabled || channel.requestMapping?.strategy === "tencent-vod-vega-video").map((channel) => ({ model, channel }))
  );
}

function pricingFormHtml(capability = "text", existingRule = null) {
  const channels = pricingChannelModels(capability).filter(({ channel }) => !state.pricingRules.some((rule) => rule.status === "active" && rule.modelAdapterKey === channel.adapterKey));
  const existingModel = existingRule ? state.models.find((model) => model.modelKey === existingRule.model) : null;
  const existingChannel = existingModel?.channels?.find((channel) => channel.adapterKey === existingRule?.modelAdapterKey);
  const channelLabel = (model, channel) => `${model.displayName} · ${model.modelKey} / ${state.providers.find((p) => p.id === channel.providerId)?.name ?? channel.providerId ?? "渠道"} / ${channel.upstreamModelKey ?? channel.modelKey ?? channel.adapterKey}`;
  const modelSelect = existingRule && existingRule.modelAdapterKey
    ? `<label>渠道模型<input value="${escapeHtml(existingChannel ? channelLabel(existingModel, existingChannel) : existingRule.modelAdapterKey ?? existingRule.model)}" readonly /><input name="modelAdapterKey" type="hidden" value="${escapeHtml(existingRule.modelAdapterKey)}" /><input name="model" type="hidden" value="${escapeHtml(existingRule.model)}" /></label>`
    : existingRule
      ? `<label>渠道模型<select name="modelAdapterKey" required>${pricingChannelModels(capability).filter(({ model }) => model.modelKey === existingRule.model).map(({ model, channel }) => `<option value="${escapeHtml(channel.adapterKey)}">${escapeHtml(channelLabel(model, channel))}</option>`).join("")}</select><input name="model" type="hidden" value="${escapeHtml(existingRule.model)}" /><span class="field-help">这是历史平台定价记录，请选择要绑定的渠道模型后再保存。</span></label>`
    : `<label>渠道模型<select name="modelAdapterKey" required>${channels.map(({ model, channel }) => `<option value="${escapeHtml(channel.adapterKey)}">${escapeHtml(channelLabel(model, channel))}</option>`).join("")}</select></label>`;
  if (capability === "text") {
    return `
      <section class="form-section">
        <div class="form-section-head"><h3>模型</h3><span>只能选择已启用的文本渠道模型</span></div>
        <div class="form-grid">${modelSelect}</div>
      </section>
      <section class="form-section">
        <div class="form-section-head"><h3>令牌计费</h3><span>文本模型只按每 1M 令牌计费，不使用请求参数倍率</span></div>
        <div class="form-grid">
          <label>输入/1M 令牌<input name="inputCreditsPerMillionTokens" type="number" min="0" step="0.0001" value="${existingRule?.inputCreditsPerMillionTokens ?? 1}" /></label>
          <label>输出/1M 令牌<input name="outputCreditsPerMillionTokens" type="number" min="0" step="0.0001" value="${existingRule?.outputCreditsPerMillionTokens ?? 4}" /></label>
          <label>缓存输入/1M 令牌<input name="cachedInputCreditsPerMillionTokens" type="number" min="0" step="0.0001" value="${existingRule?.cachedInputCreditsPerMillionTokens ?? 0.2}" /></label>
          <label>最低积分<input name="minimumCredits" type="number" min="0" step="0.0001" value="${existingRule?.minimumCredits ?? 0}" /></label>
        </div>
      </section>
      <section class="form-section">
        <div class="form-section-head"><h3>成本</h3><span>可先留 0，后续用于毛利分析</span></div>
        <div class="form-grid">
          <label>接口成本<input name="currencyCost" type="number" min="0" step="0.0001" value="${existingRule?.currencyCost ?? 0}" /></label>
          <label>毛利 %<input name="marginPercent" type="number" step="0.01" value="${existingRule?.marginPercent ?? 0}" /></label>
        </div>
      </section>
    `;
  }
  const imagePricing = capability === "image";
  const billingUnit = imagePricing ? "image" : existingRule?.billingUnit ?? "second";
  const billingOptions = imagePricing
    ? `<option value="image" selected>每张有效图片</option>`
    : `<option value="second" ${billingUnit === "second" ? "selected" : ""}>每秒</option><option value="minute" ${billingUnit === "minute" ? "selected" : ""}>每分钟</option><option value="request" ${billingUnit === "request" ? "selected" : ""}>每次请求</option>`;
  const multiplierRows = pricingMultiplierRows(existingRule?.settingMultipliers);
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>模型</h3><span>只能选择已启用${imagePricing ? "图片" : "视频"}模型，每个渠道模型独立定价，平台模型跟随实际渠道计费</span></div>
      <div class="form-grid">${modelSelect}</div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>${imagePricing ? "图片" : "视频"}计费</h3><span>${imagePricing ? "成功后按有效 FileInfos 数量结算，失败不扣费" : "支持按单位或真实输出 token 结算；token 计费需配置下方预扣与用量"}</span></div>
      <div class="form-grid">
        <label>计费单位<select name="billingUnit">${billingOptions}</select></label>
        <label>基础积分<input name="baseCredits" type="number" min="0" step="0.0001" value="${existingRule?.baseCredits ?? 0}" /></label>
        <label>${imagePricing ? "每张图片积分" : "单位积分"}<input name="unitCredits" type="number" min="0" step="0.0001" value="${existingRule?.unitCredits ?? 1}" /></label>
      </div>
      ${imagePricing ? "" : `<div class="form-grid"><label>计费方式<select name="pricingMode"><option value="unit" ${existingRule?.pricingMode === "token" ? "" : "selected"}>按单位</option><option value="token" ${existingRule?.pricingMode === "token" ? "selected" : ""}>按真实输出 token</option></select></label><label>统一输出积分/百万 token<input name="outputCreditsPerMillionTokens" type="number" min="0" step="0.000001" value="${existingRule?.outputCreditsPerMillionTokens ?? 0}" /></label><label>最低积分<input name="minimumCredits" type="number" min="0" step="0.000001" value="${existingRule?.minimumCredits ?? 0}" /></label></div>`}
      <div class="multiplier-editor">
        <div class="multiplier-editor-head"><div><strong>参数倍率</strong><span>按 JSONPath、参数值和倍率配置嵌套字段；枚举值未配置时请求会被拒绝，参数值填 * 才是通配。</span></div><button id="add-pricing-multiplier" class="secondary" type="button">新增倍率</button></div>
        <div id="pricing-multiplier-rows">${multiplierRows.map(pricingMultiplierRowHtml).join("")}</div>
      </div>
    </section>
    ${imagePricing ? "" : videoTokenPricingFields(existingRule?.metadata)}
    ${imagePricing ? "" : `<div id="video-pricing-reservations">${videoModelReservationFields(existingRule)}</div>`}
    <section class="form-section">
      <div class="form-section-head"><h3>成本</h3><span>可先留 0，后续用于毛利分析</span></div>
      <div class="form-grid">
        <label>接口成本<input name="currencyCost" type="number" min="0" step="0.0001" value="${existingRule?.currencyCost ?? 0}" /></label>
        <label>毛利 %<input name="marginPercent" type="number" step="0.01" value="${existingRule?.marginPercent ?? 0}" /></label>
      </div>
    </section>
  `;
}

function pricingMultiplierRows(settingMultipliers = {}) {
  const rows = [];
  for (const [path, values] of Object.entries(settingMultipliers || {})) {
    if (typeof values === "number") rows.push({ path, value: "*", multiplier: values });
    else if (values && typeof values === "object" && !Array.isArray(values)) {
      for (const [value, multiplier] of Object.entries(values)) {
        if (typeof multiplier === "number") rows.push({ path, value, multiplier });
      }
    }
  }
  return rows.length ? rows : [{ path: "", value: "", multiplier: 1 }];
}

function pricingMultiplierRowHtml(row = { path: "", value: "", multiplier: 1 }) {
  return `<div class="multiplier-row" data-pricing-multiplier-row>
    <label>参数路径<input name="multiplierPath" value="${escapeHtml(row.path)}" placeholder="$.OutputConfig.Resolution" /></label>
    <label>参数值<input name="multiplierValue" value="${escapeHtml(row.value)}" placeholder="例如 4K" /></label>
    <label>倍率<input name="multiplierFactor" type="number" min="0" step="0.0001" value="${escapeHtml(row.multiplier)}" /></label>
    <button class="secondary" type="button" data-remove-pricing-multiplier>删除</button>
  </div>`;
}

function bindPricingMultiplierEditor() {
  const rows = document.querySelector("#pricing-multiplier-rows");
  const add = document.querySelector("#add-pricing-multiplier");
  if (!rows || !add) return;
  const bindRemove = () => {
    rows.querySelectorAll("[data-remove-pricing-multiplier]").forEach((button) => {
      button.onclick = () => {
        const allRows = rows.querySelectorAll("[data-pricing-multiplier-row]");
        if (allRows.length === 1) {
          allRows[0].querySelectorAll("input").forEach((input) => { input.value = input.name === "multiplierFactor" ? "1" : ""; });
        } else {
          button.closest("[data-pricing-multiplier-row]")?.remove();
        }
      };
    });
  };
  add.addEventListener("click", () => {
    rows.insertAdjacentHTML("beforeend", pricingMultiplierRowHtml());
    bindRemove();
  });
  bindRemove();
}

function tokenFormHtml(existingToken = null) {
  const models = saleableModels();
  const assetLibraries = (isAdmin() ? state.assetLibraries : state.consoleAssetLibraries).filter((library) => library.enabled);
  const modelAccessMode = existingToken?.modelAccessMode ?? "all";
  const allowedAdapterKeys = new Set(existingToken?.allowedAdapterKeys ?? []);
  const assetLibraryAccessMode = existingToken?.assetLibraryAccessMode ?? "all";
  const allowedAssetLibraryKeys = new Set(existingToken?.allowedAssetLibraryKeys ?? []);
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>模型权限</h3><span>密钥名称和允许调用的平台模型</span></div>
      <div class="form-grid">
        <label>名称<input name="name" value="${escapeHtml(existingToken?.name ?? "客户密钥")}" required /></label>
        <label>模型权限<select name="modelAccessMode"><option value="all" ${modelAccessMode === "all" ? "selected" : ""}>全部可售模型（自动包含新增）</option><option value="selected" ${modelAccessMode === "selected" ? "selected" : ""}>指定模型</option></select></label>
      </div>
      <div class="field-wide" data-token-model-selection ${modelAccessMode === "all" ? "hidden" : ""}>
        <span class="field-label">允许模型</span>
        ${
          models.length
            ? `<div class="checkbox-list">${models.map((model) => `<label><input name="allowedAdapterKeys" type="checkbox" value="${escapeHtml(model.modelKey)}" ${modelAccessMode === "all" || allowedAdapterKeys.has(model.modelKey) ? "checked" : ""} /> <span>${escapeHtml(model.displayName)} · ${escapeHtml(model.modelKey)}</span></label>`).join("")}</div>`
            : `<div class="empty compact">暂无已定价模型</div>`
        }
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>素材库权限</h3><span>默认自动包含当前和未来新增的启用素材库</span></div>
      <div class="form-grid">
        <label>素材库权限<select name="assetLibraryAccessMode"><option value="all" ${assetLibraryAccessMode === "all" ? "selected" : ""}>全部素材库（自动包含新增）</option><option value="selected" ${assetLibraryAccessMode === "selected" ? "selected" : ""}>指定素材库</option></select></label>
      </div>
      <div class="field-wide" data-token-asset-library-selection ${assetLibraryAccessMode === "all" ? "hidden" : ""}>
        <span class="field-label">允许素材库</span>
        ${
          assetLibraries.length
            ? `<div class="checkbox-list">${assetLibraries.map((library) => `<label><input name="allowedAssetLibraryKeys" type="checkbox" value="${escapeHtml(library.projectKey)}" ${allowedAssetLibraryKeys.has(library.projectKey) ? "checked" : ""} /> <span>${escapeHtml(library.name)} · ${escapeHtml(library.projectKey)}</span></label>`).join("")}</div>`
            : `<div class="empty compact">暂无启用素材库；指定模式下将不允许素材库调用</div>`
        }
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>限流与预算</h3><span>填 0 的预算项表示不单独限制</span></div>
      <div class="form-grid">
        <label>每分钟请求数<input name="rpm" type="number" min="1" value="${existingToken?.rateLimit?.rpm ?? 60}" /></label>
        <label>并发<input name="concurrency" type="number" min="1" value="${existingToken?.rateLimit?.concurrency ?? 4}" /></label>
        <label>单次预算<input name="perRequestCredits" type="number" min="0" value="${existingToken?.budget?.perRequestCredits ?? 10}" /></label>
        <label>日预算<input name="dailyCredits" type="number" min="0" value="${existingToken?.budget?.dailyCredits ?? 100}" /></label>
        <label>月预算<input name="monthlyCredits" type="number" min="0" value="${existingToken?.budget?.monthlyCredits ?? 1000}" /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>网络与期限</h3><span>留空 IP 白名单表示不限制来源地址</span></div>
      <div class="form-grid">
        <label class="field-wide">IP 白名单<input name="ipAllowlist" value="${escapeHtml((existingToken?.ipAllowlist ?? []).join(","))}" placeholder="192.168.1.0/24,203.0.113.1" /></label>
        <label>过期时间<input name="expiresAt" type="datetime-local" value="${escapeHtml(dateTimeInputValue(existingToken?.expiresAt))}" /></label>
      </div>
    </section>
  `;
}

function bindTokenModelAccessMode() {
  const modal = document.querySelector(".modal");
  const bindAccessMode = (selectName, selectionSelector, inputName) => {
    const select = modal?.querySelector(`[name="${selectName}"]`);
    const selection = modal?.querySelector(selectionSelector);
    if (!select || !selection) return;
    const sync = () => {
      const selectedMode = select.value === "selected";
      selection.hidden = !selectedMode;
      selection.querySelectorAll(`input[name="${inputName}"]`).forEach((input) => {
        input.disabled = !selectedMode;
      });
    };
    select.addEventListener("change", sync);
    sync();
  };
  bindAccessMode("modelAccessMode", "[data-token-model-selection]", "allowedAdapterKeys");
  bindAccessMode("assetLibraryAccessMode", "[data-token-asset-library-selection]", "allowedAssetLibraryKeys");
}

function userPayload(form, editing = false) {
  const payload = {
    email: form.get("email"),
    name: form.get("name"),
    role: form.get("role"),
    accountId: form.get("role") === "account_admin" ? form.get("accountId") || null : null,
    status: form.get("status") || "active"
  };
  if (!editing) payload.password = form.get("password");
  return payload;
}

function customerUserPayload(form) {
  return {
    email: form.get("email"),
    name: form.get("name"),
    password: form.get("password"),
    role: "account_admin",
    accountId: form.get("accountId"),
    status: "active"
  };
}

function resetPasswordPayload(form) {
  const password = String(form.get("password") || "");
  const passwordConfirm = String(form.get("passwordConfirm") || "");
  if (password.length < 8) throw new Error("新密码至少需要 8 个字符。");
  if (password !== passwordConfirm) throw new Error("两次输入的新密码不一致。");
  return { password };
}

function changePasswordPayload(form) {
  const currentPassword = String(form.get("currentPassword") || "");
  const newPassword = String(form.get("newPassword") || "");
  const newPasswordConfirm = String(form.get("newPasswordConfirm") || "");
  if (!currentPassword) throw new Error("请输入当前密码。");
  if (newPassword.length < 8) throw new Error("新密码至少需要 8 个字符。");
  if (newPassword.length > 128) throw new Error("新密码不能超过 128 个字符。");
  if (newPassword !== newPasswordConfirm) throw new Error("两次输入的新密码不一致。");
  if (newPassword === currentPassword) throw new Error("新密码不能与当前密码相同。");
  return { currentPassword, newPassword };
}

function customerPayload(form) {
  return {
    accountName: form.get("accountName"),
    billingMode: form.get("billingMode"),
    billingGroupId: form.get("billingGroupId") || null,
    userEmail: form.get("userEmail"),
    userName: form.get("userName"),
    password: form.get("password"),
    initialCredits: Number(form.get("initialCredits") || 0)
  };
}

function customerEditPayload(form) {
  return {
    name: form.get("name"),
    billingMode: form.get("billingMode"),
    billingGroupId: form.get("billingGroupId") || null,
    status: form.get("status")
  };
}

function balanceAdjustmentPayload(form) {
  const amount = Number(form.get("amountCredits") || 0);
  if (!(amount > 0)) throw new Error("调整积分必须大于 0。");
  return {
    amountCredits: form.get("operation") === "debit" ? -amount : amount,
    reason: form.get("reason") || (form.get("operation") === "debit" ? "后台扣款" : "后台充值")
  };
}

function customerGroupPayload(form) {
  return {
    name: form.get("name"),
    billingMultiplier: Number(form.get("billingMultiplier") || 0),
    status: form.get("status"),
    description: form.get("description") || ""
  };
}

function providerPayload(form) {
  const config = parseJsonObject(form.get("providerConfig"));
  config.requestConcurrency = Number(form.get("requestConcurrency") || 1);
  config.requestTimeoutMs = Number(form.get("requestTimeoutSeconds") || 1800) * 1000;
  config.upstreamAccountKey = String(form.get("upstreamAccountKey") || "").trim();
  config.projectName = String(form.get("projectName") || "default").trim();
  return {
    name: form.get("name"),
    slug: form.get("slug"),
    baseUrl: form.get("baseUrl"),
    authMode: form.get("authMode"),
    apiKey: form.get("apiKey") || "",
    commonHeaders: parseStringMap(form.get("commonHeaders"), "固定请求头"),
    commonQuery: parseStringMap(form.get("commonQuery"), "固定查询参数"),
    config,
    status: form.get("status")
  };
}

function directPresetPayload(form) {
  return {
    adapterKey: form.get("adapterKey"),
    displayName: form.get("displayName"),
    modelKey: form.get("modelKey"),
    apiKey: form.get("apiKey"),
    baseUrl: form.get("baseUrl") || undefined
  };
}

async function createTextChannel(form) {
  const protocol = form.get("protocol");
  const provider = await api("/admin/api/providers", {
    method: "POST",
    body: JSON.stringify({
      name: form.get("name"),
      slug: form.get("slug"),
      baseUrl: form.get("baseUrl"),
      authMode: protocol === "anthropic-messages" ? "api_key_header" : "bearer",
      apiKey: form.get("apiKey"),
      commonHeaders: protocol === "anthropic-messages" ? { "anthropic-version": "2023-06-01" } : {},
      commonQuery: {},
      config: { kind: "text", protocol },
      status: form.get("status")
    })
  });
  state.providers = [...state.providers.filter((item) => item.id !== provider.id), provider];
  const modelForm = new FormData();
  modelForm.set("providerId", provider.id);
  modelForm.set("protocol", protocol);
  modelForm.set("enabled", form.get("enabled") || "true");
  modelForm.set("modelIds", form.get("modelIds"));
  await batchCreateTextModels(modelForm);
}

async function batchCreateTextModels(form) {
  const providerId = form.get("providerId");
  const protocol = form.get("protocol");
  const enabled = form.get("enabled") === "true";
  const mappings = String(form.get("modelIds") || "")
    .split(/\n/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf("=");
      const platformModelKey = (separator >= 0 ? line.slice(0, separator) : line).trim();
      const upstreamModelKey = (separator >= 0 ? line.slice(separator + 1) : line).trim();
      return { platformModelKey, upstreamModelKey };
    });
  if (!providerId) throw new Error("请先创建渠道。");
  if (mappings.length === 0 || mappings.some((mapping) => !mapping.platformModelKey || !mapping.upstreamModelKey)) {
    throw new Error("请至少填写一条完整的模型映射。");
  }
  if (new Set(mappings.map((mapping) => mapping.platformModelKey)).size !== mappings.length) {
    throw new Error("平台模型 ID 不能重复。");
  }
  if (!state.providers.some((provider) => provider.id === providerId)) {
    throw new Error("所选渠道不存在，请刷新页面后重试。");
  }
  const existingByModelKey = new Map(state.models.map((model) => [model.modelKey, model]));
  const conflicts = mappings.filter((mapping) => {
    const existingModel = existingByModelKey.get(mapping.platformModelKey);
    return existingModel && existingModel.capability !== "text";
  });
  if (conflicts.length > 0) {
    throw new Error(`以下平台模型 ID 已用于其他模型类型：${conflicts.map((mapping) => mapping.platformModelKey).join("、")}`);
  }
  for (const mapping of mappings) {
    const existingModel = existingByModelKey.get(mapping.platformModelKey);
    if (existingModel) {
      const existingChannel = (existingModel.channels ?? [existingModel.channel]).find((channel) => channel?.providerId === providerId && channel.requestMapping?.strategy === protocol);
      const path = `/admin/api/models/${encodeURIComponent(mapping.platformModelKey)}/channels`;
      await api(existingChannel ? `${path}/${encodeURIComponent(existingChannel.adapterKey)}` : path, {
        method: existingChannel ? "PATCH" : "POST",
        body: JSON.stringify({ providerId, upstreamModelKey: mapping.upstreamModelKey, enabled,
          requestMapping: { strategy: protocol, modelPath: "$.model" }
        })
      });
      continue;
    }
    await api("/admin/api/models", {
      method: "POST",
      body: JSON.stringify({
        modelKey: mapping.platformModelKey,
        displayName: mapping.platformModelKey,
        capability: "text",
        enabled,
        channel: {
          providerId,
          upstreamModelKey: mapping.upstreamModelKey,
          requestMapping: { strategy: protocol, modelPath: "$.model" },
          responseMapping: {},
          poll: {}
        }
      })
    });
  }
}

function modelChannelPayload(form) {
  const strategy = videoStrategy(form.get("strategy"));
  const isYike = strategy === "aliyun-yike-video";
  const provider = state.providers.find((item) => item.id === form.get("providerId"));
  if (!provider) throw new Error("请选择有效的视频渠道。");
  if (isYike && provider.authMode !== "aliyun_ak") {
    throw new Error("阿里云 Yike 视频模型只能选择阿里云 AccessKey 渠道。");
  }
  if (!isYike && !isGenericVideoProvider(provider)) {
    throw new Error("通用异步视频模型不能使用阿里云 AccessKey 或腾讯 TC3 渠道。");
  }
  const assetLibraryId = String(form.get("assetLibraryId") || "").trim() || null;
  const referenceAssetPaths = form.getAll("referenceAssetPath").map((value) => String(value || "").trim());
  const referenceAssetTypes = form.getAll("referenceAssetType").map((value) => String(value || "").trim());
  const referenceAssets = referenceAssetPaths
    .map((path, index) => ({ path, assetType: referenceAssetTypes[index] || "Image" }))
    .filter((rule) => Boolean(rule.path));
  if (assetLibraryId && !referenceAssets.length && strategy !== "volcengine-seedance") throw new Error("绑定素材库后至少需要配置一个参考素材路径。");
  if (referenceAssets.some((rule) => !(rule.path.startsWith("$.") || rule.path.startsWith("$[")))) {
    throw new Error("参考素材路径必须是以 $. 或 $[ 开头的 JSONPath。");
  }
  return {
    providerId: form.get("providerId"),
    assetLibraryId,
    upstreamModelKey: form.get("modelKey"),
    endpoint: form.get("createEndpoint") || "/",
    method: "POST",
    requestMapping: {
      strategy,
      modelPath: form.get("providerModelPath") || (isYike ? "$.Model" : "$.model"),
      referenceAssets,
      ...(isYike ? { action: form.get("createAction") || "SubmitVideoGenerationJob" } : {})
    },
    responseMapping: {
      taskIdPath: form.get("responseTaskIdPath") || (isYike ? "$.JobId" : "$.id"),
      statusPath: form.get("responseStatusPath") || (isYike ? "$.VideoGenerationJob.Status" : "$.status"),
      outputPath: form.get("responseOutputPath") || (isYike ? "$.VideoGenerationJob.Output" : "$.data"),
      errorPath: form.get("responseErrorPath") || (isYike ? "$.VideoGenerationJob.ErrorMessage" : "$.error.message"),
      ...(isYike ? {} : { usageOutputTokensPath: form.get("responseUsageOutputTokensPath") || "$.usage.completion_tokens" })
    },
    poll: {
      mode: "on_demand",
      endpoint: form.get("pollEndpoint") || (isYike ? "/" : ""),
      method: form.get("pollMethod") || (isYike ? "POST" : "GET"),
      action: isYike ? form.get("pollAction") || "GetVideoGenerationJob" : undefined,
      taskIdPath: form.get("pollTaskIdPath") || (isYike ? "$.JobId" : "$.id"),
      statusPath: form.get("pollStatusPath") || (isYike ? "$.VideoGenerationJob.Status" : "$.status"),
      outputPath: form.get("pollOutputPath") || form.get("responseOutputPath") || (isYike ? "$.VideoGenerationJob.Output" : "$.data"),
      errorPath: form.get("pollErrorPath") || (isYike ? "$.VideoGenerationJob.ErrorMessage" : "$.error.message"),
      successStatuses: isYike ? ["finished"] : ["completed", "succeeded", "success", "done"],
      failureStatuses: isYike ? ["failed", "failure", "canceled", "cancelled", "aborted"] : ["failed", "error", "canceled", "cancelled"]
    }
  };
}

function gatewayModelPayload(form) {
  return {
    modelKey: form.get("adapterKey"),
    displayName: form.get("displayName"),
    capability: "video",
    enabled: form.get("enabled") === "true",
    channel: modelChannelPayload(form)
  };
}

function platformModelField(capability, existingModel = null) {
  return `<label>平台模型 ID<input name="adapterKey" list="platform-model-options" value="${escapeHtml(existingModel?.modelKey ?? "")}" required /><datalist id="platform-model-options">${state.models.filter((m) => m.capability === capability).map((m) => `<option value="${escapeHtml(m.modelKey)}">${escapeHtml(m.displayName)}</option>`).join("")}</datalist><span class="field-help">${existingModel ? "可更换为已有的同类型平台模型 ID；渠道定价和预扣随渠道迁移。" : "填写新 ID，或选择已有同类型 ID 加入主备路由。"}</span></label>`;
}

async function saveConfiguredModel(existingModel, data, capability, channel) {
  const modelKey = String(data.get("adapterKey") || "").trim();
  if (!modelKey) throw new Error("请填写平台模型 ID。");
  const target = state.models.find((m) => m.modelKey === modelKey);
  if (target && target.capability !== capability) throw new Error("平台模型 ID 已用于其他模型类型。");
  if (existingModel) {
    if (!target) throw new Error("请先选择已有的同类型平台模型 ID。");
    const route = existingModel.channel;
    if (!route) throw new Error("渠道模型已变更，请刷新后重试。");
    await api(`/admin/api/models/${encodeURIComponent(existingModel.modelKey)}/channels/${encodeURIComponent(route.adapterKey)}`, {
      method: "PATCH", body: JSON.stringify({ ...channel, platformModelKey: modelKey })
    });
    if (modelKey === existingModel.modelKey) await api(`/admin/api/models/${encodeURIComponent(modelKey)}`, {
      method: "PATCH", body: JSON.stringify({ displayName: data.get("displayName"), enabled: data.get("enabled") === "true" })
    });
  } else if (target) {
    await api(`/admin/api/models/${encodeURIComponent(modelKey)}/channels`, { method: "POST", body: JSON.stringify({ ...channel, enabled: data.get("enabled") === "true" }) });
  } else {
    await api("/admin/api/models", { method: "POST", body: JSON.stringify({ modelKey, displayName: data.get("displayName"), capability, enabled: data.get("enabled") === "true", channel }) });
  }
}

function openVideoModelModal(existingModel = null, strategy = "") {
  if (existingModel?.channel?.requestMapping?.strategy === "tencent-vod-vega-video" || strategy === "tencent-vod-vega-video") return openVodVideoModelModal(existingModel);
  if (!existingModel && !strategy) {
    return showContentModal("选择视频模型类型", `<div class="integration-choice-grid"><button id="choose-vod-video-model" class="integration-choice" type="button"><strong>腾讯 VOD WAND-Vega</strong><span>版本与素材库绑定</span></button><button id="choose-standard-video-model" class="integration-choice" type="button"><strong>其他视频模型</strong><span>火山 Seedance、阿里云 Yike 与通用视频</span></button></div>`, () => {
      document.querySelector("#choose-vod-video-model")?.addEventListener("click", () => openVodVideoModelModal());
      document.querySelector("#choose-standard-video-model")?.addEventListener("click", () => openVideoModelModal(null, "generic-async-video"));
    });
  }
  showModal(
    existingModel ? "配置视频模型" : "新增视频模型",
    adapterFormHtml(existingModel),
    async (form) => {
      const formData = new FormData(form);
      await saveConfiguredModel(existingModel, formData, "video", modelChannelPayload(formData));
      closeModal();
      await render();
    },
    existingModel ? "保存" : "创建"
  );
  const strategySelect = document.querySelector('#modal-form [name="strategy"]');
  strategySelect?.addEventListener("change", () => {
    const form = strategySelect.closest("form");
    if (!form) return;
    applyVideoStrategyDefaults(form, videoStrategy(strategySelect.value));
  });
  bindReferenceAssetEditor();
}

function videoReferenceAssetLibraries(selectedAssetLibraryId = "") {
  const providers = new Map(state.providers.map((provider) => [provider.id, provider]));
  return state.assetLibraries.filter((library) => {
    const provider = providers.get(library.providerId);
    return library.id === selectedAssetLibraryId || (library.enabled && provider?.status !== "disabled");
  });
}

function referenceAssetLibraryIsBound(assetLibraryId) {
  return state.models.some((model) => model.capability === "video" && model.channel?.assetLibraryId === assetLibraryId);
}

function videoReferenceAssetRows(mapping = {}) {
  const rows = Array.isArray(mapping.referenceAssets)
    ? mapping.referenceAssets
        .filter((rule) => rule && typeof rule === "object" && !Array.isArray(rule) && typeof rule.path === "string")
        .map((rule) => ({ path: rule.path, assetType: ["Image", "Video", "Audio"].includes(rule.assetType) ? rule.assetType : "Image" }))
    : [];
  return rows.length
    ? rows
    : [
        { path: "$.content[*].image_url.url", assetType: "Image" },
        { path: "$.content[*].video_url.url", assetType: "Video" },
        { path: "$.content[*].audio_url.url", assetType: "Audio" }
      ];
}

function referenceAssetRowHtml(rule = { path: "", assetType: "Image" }) {
  return `<div class="reference-asset-row" data-reference-asset-row>
    <label>JSONPath<input name="referenceAssetPath" value="${escapeHtml(rule.path)}" placeholder="$.content[*].image_url.url" /></label>
    <label>素材类型<select name="referenceAssetType">
      <option value="Image" ${rule.assetType === "Image" ? "selected" : ""}>图片</option>
      <option value="Video" ${rule.assetType === "Video" ? "selected" : ""}>视频</option>
      <option value="Audio" ${rule.assetType === "Audio" ? "selected" : ""}>音频</option>
    </select></label>
    <button class="secondary" type="button" data-remove-reference-asset-rule>删除</button>
  </div>`;
}

function bindReferenceAssetEditor() {
  const library = document.querySelector('#modal-form [name="assetLibraryId"]');
  const editor = document.querySelector("#reference-asset-editor");
  const rows = document.querySelector("#reference-asset-rows");
  const add = document.querySelector("#add-reference-asset-rule");
  if (!library || !editor || !rows || !add) return;
  const bindRemove = () => {
    rows.querySelectorAll("[data-remove-reference-asset-rule]").forEach((button) => {
      button.onclick = () => {
        const allRows = rows.querySelectorAll("[data-reference-asset-row]");
        if (allRows.length === 1) {
          const path = allRows[0].querySelector('[name="referenceAssetPath"]');
          if (path) path.value = "";
        } else {
          button.closest("[data-reference-asset-row]")?.remove();
        }
      };
    });
  };
  const sync = () => {
    const enabled = Boolean(library.value);
    editor.hidden = !enabled;
    editor.querySelectorAll("input, select, button").forEach((control) => {
      control.disabled = !enabled;
    });
  };
  add.addEventListener("click", () => {
    rows.insertAdjacentHTML("beforeend", referenceAssetRowHtml());
    bindRemove();
  });
  library.addEventListener("change", sync);
  bindRemove();
  sync();
}

function videoStrategy(value) {
  return ["aliyun-yike-video", "volcengine-seedance"].includes(value) ? value : "generic-async-video";
}

function isGenericVideoProvider(provider) {
  return !["aliyun_ak", "tencent_tc3", "volcengine_ak"].includes(provider.authMode);
}

function compatibleVideoProviders(strategy) {
  const yike = strategy === "aliyun-yike-video";
  return state.providers.filter((provider) => (yike ? provider.authMode === "aliyun_ak" : isGenericVideoProvider(provider)));
}

function videoProviderOptionsHtml(strategy, selectedProviderId = "") {
  const providers = compatibleVideoProviders(strategy);
  if (!providers.length) {
    const label = strategy === "aliyun-yike-video" ? "请先新增阿里云 Yike 视频渠道" : "请先新增通用视频渠道";
    return `<option value="" selected disabled>${label}</option>`;
  }
  const selectedId = providers.some((provider) => provider.id === selectedProviderId) ? selectedProviderId : providers[0].id;
  return providers
    .map(
      (provider) =>
        `<option value="${escapeHtml(provider.id)}" ${provider.id === selectedId ? "selected" : ""}>${escapeHtml(provider.name)} · ${authModeLabel(provider.authMode)}</option>`
    )
    .join("");
}

function applyVideoStrategyDefaults(form, strategy) {
  const defaults =
    strategy === "aliyun-yike-video"
      ? {
          createEndpoint: "/",
          pollEndpoint: "/",
          pollMethod: "POST",
          providerModelPath: "$.Model",
          createAction: "SubmitVideoGenerationJob",
          pollAction: "GetVideoGenerationJob",
          responseTaskIdPath: "$.JobId",
          responseStatusPath: "$.VideoGenerationJob.Status",
          responseErrorPath: "$.VideoGenerationJob.ErrorMessage",
          responseOutputPath: "$.VideoGenerationJob.Output",
          pollTaskIdPath: "$.JobId",
          pollStatusPath: "$.VideoGenerationJob.Status",
          pollErrorPath: "$.VideoGenerationJob.ErrorMessage",
          pollOutputPath: "$.VideoGenerationJob.Output"
        }
      : {
          createEndpoint: "/videos/generations",
          pollEndpoint: "/videos/{taskId}",
          pollMethod: "GET",
          providerModelPath: "$.model",
          createAction: "",
          pollAction: "",
          responseTaskIdPath: "$.id",
          responseStatusPath: "$.status",
          responseErrorPath: "$.error.message",
          responseOutputPath: "$.data",
          pollTaskIdPath: "$.id",
          pollStatusPath: "$.status",
          pollErrorPath: "$.error.message",
          pollOutputPath: "$.data"
        };
  for (const [name, value] of Object.entries(defaults)) {
    const input = form.elements.namedItem(name);
    if (input && "value" in input) input.value = value;
  }
  const providerSelect = form.elements.namedItem("providerId");
  if (providerSelect && "innerHTML" in providerSelect) {
    const currentProviderId = providerSelect.value;
    providerSelect.innerHTML = videoProviderOptionsHtml(strategy, currentProviderId);
    providerSelect.disabled = !compatibleVideoProviders(strategy).length;
  }
  const yike = strategy === "aliyun-yike-video";
  const upstreamNote = form.querySelector("[data-video-upstream-note]");
  if (upstreamNote) {
    upstreamNote.textContent = yike
      ? "Yike 仅保留上游路径配置，平台使用官方 Action 和任务字段映射。"
      : "平台收到请求后转发到这里，除平台模型 ID 外其余业务字段保持原值。";
  }
  const createMappingNote = form.querySelector("[data-video-create-mapping-note]");
  if (createMappingNote) {
    createMappingNote.textContent = yike
      ? "Yike 使用官方任务字段映射，响应内容仍原样返回。"
      : "响应仍原样返回，以下字段只用于任务状态和计费记录。";
  }
  const queryMappingNote = form.querySelector("[data-video-query-mapping-note]");
  if (queryMappingNote) {
    queryMappingNote.textContent = yike
      ? "Yike 使用官方查询字段，按原渠道查询并由后台对账补齐结算。"
      : "用户查询和后台对账均访问原渠道，终态结算保持幂等。";
  }
  const pollMethod = form.elements.namedItem("pollMethod");
  if (pollMethod && "disabled" in pollMethod) pollMethod.disabled = yike;
  [
    "providerModelPath",
    "createAction",
    "pollAction",
    "responseTaskIdPath",
    "responseStatusPath",
    "responseErrorPath",
    "responseOutputPath",
    "pollTaskIdPath",
    "pollStatusPath",
    "pollErrorPath",
    "pollOutputPath"
  ].forEach((name) => {
    const input = form.elements.namedItem(name);
    if (input && "readOnly" in input) input.readOnly = yike;
  });
}

function imageModelPayload(form) {
  const preset = state.imageModelPresets.find((item) => item.id === form.get("presetId"));
  if (!preset) throw new Error("请选择有效的腾讯图片模型预设。");
  const supportsRequestedCount = preset.quantity?.reserveStrategy === "requested";
  const reserveStrategy = supportsRequestedCount && form.get("reserveStrategy") === "requested" ? "requested" : "max";
  const max = Number(form.get("maxOutputImages") || preset.quantity?.max || 1);
  if (!Number.isSafeInteger(max) || max < 1 || max > 32) throw new Error("最大输出张数必须是 1 到 32 的整数。");
  return {
    providerId: form.get("providerId"),
    upstreamModelKey: `${preset.modelName}:${preset.modelVersion}`,
    endpoint: "/",
    method: "POST",
    parameterSchema: {
      modelName: preset.modelName,
      modelVersion: preset.modelVersion,
      resolutions: preset.resolutions,
      aspectRatios: preset.aspectRatios,
      maxReferenceImages: preset.maxReferenceImages,
      supportsOutputImageCount: supportsRequestedCount,
      maxOutputImages: max
    },
    requestMapping: {
      strategy: "tencent-vod-aigc-image",
      action: "CreateAigcImageTask",
      modelName: preset.modelName,
      modelVersion: preset.modelVersion,
      quantity: {
        path: reserveStrategy === "requested" ? "$.OutputConfig.OutputImageCount" : "",
        default: 1,
        max,
        reserveStrategy
      }
    },
    responseMapping: { taskIdPath: "$.Response.TaskId" },
    poll: {
      mode: "on_demand",
      endpoint: "/",
      method: "POST",
      action: "DescribeTaskDetail",
      statusPath: "$.Response.Status",
      outputPath: "$.Response.AigcImageTask.Output.FileInfos"
    }
  };
}

function openTencentImageModelModal(existingModel = null) {
  showModal(
    existingModel ? "配置图片模型" : "新增图片模型",
    imageModelFormHtml(existingModel),
    async (form) => {
      const data = new FormData(form);
      const channel = imageModelPayload(data);
      await saveConfiguredModel(existingModel, data, "image", channel);
      closeModal();
      await render();
    },
    existingModel ? "保存" : "创建"
  );
  bindImageModelPresetForm();
}

function rightApiImageModelFormHtml(existingModel = null) {
  const providers = state.providers.filter((provider) => provider.config?.imageStrategy === "rightapi-images");
  const channel = existingModel?.channel ?? {};
  const mapping = channel.requestMapping ?? {};
  const quantity = mapping.quantity ?? { default: 1, max: 4, reserveStrategy: "requested" };
  const references = mapping.referenceImages ?? { max: 8, maxBytesPerImage: 10 * 1024 * 1024, maxTotalBytes: 24 * 1024 * 1024, fetchTimeoutMs: 15000 };
  const imageMb = Math.max(1, Math.round(Number(references.maxBytesPerImage ?? 10 * 1024 * 1024) / 1024 / 1024));
  const totalMb = Math.max(imageMb, Math.round(Number(references.maxTotalBytes ?? 24 * 1024 * 1024) / 1024 / 1024));
  const timeoutSeconds = Math.max(1, Math.round(Number(references.fetchTimeoutMs ?? 15000) / 1000));
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>平台模型</h3><span>同一平台模型 ID 可配置多个渠道，按管理员设置的优先级自动路由</span></div>
      <div class="form-grid">
        ${platformModelField("image", existingModel)}
        <label>展示名<input name="displayName" value="${escapeHtml(existingModel?.displayName ?? "")}" placeholder="GPT Image 2" required /></label>
        <label>RightAPI 渠道<select name="providerId" required>${providers.map((provider) => `<option value="${provider.id}" ${provider.id === existingModel?.provider?.id ? "selected" : ""}>${escapeHtml(provider.name)} · ${statusLabel(provider.status)}</option>`).join("")}</select></label>
        <label>上游模型 ID<input name="modelKey" value="${escapeHtml(existingModel?.upstreamModelKey ?? "")}" placeholder="gpt-image-2" required /></label>
        <label>状态<select name="enabled"><option value="true" ${existingModel?.enabled === false ? "" : "selected"}>启用</option><option value="false" ${existingModel?.enabled === false ? "selected" : ""}>停用</option></select></label>
        <label>最大输出张数<input name="maxOutputImages" type="number" min="1" max="32" step="1" value="${escapeHtml(quantity.max ?? 4)}" required /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>参考图转换</h3><span>客户传 HTTP(S) URL；平台下载校验后仅在上游请求中转换为 Base64 Data URL</span></div>
      <div class="form-grid">
        <label>最大参考图数<input name="maxReferenceImages" type="number" min="1" max="32" step="1" value="${escapeHtml(references.max ?? 8)}" required /></label>
        <label>单图下载上限（MB）<input name="referenceImageMb" type="number" min="1" max="20" step="1" value="${escapeHtml(imageMb)}" required /></label>
        <label>参考图总上限（MB）<input name="referenceTotalMb" type="number" min="1" max="32" step="1" value="${escapeHtml(totalMb)}" required /></label>
        <label>下载超时（秒）<input name="referenceTimeoutSeconds" type="number" min="1" max="60" step="1" value="${escapeHtml(timeoutSeconds)}" required /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>固定任务协议</h3><span>有 data[0].url 即成功；status=failed 或 error.message 存在即失败；其余状态继续处理</span></div>
      <div class="form-grid">
        <label class="field-wide">创建路径<input value="/draw/v1/images/generations" readonly /></label>
        <label class="field-wide">查询路径<input value="/v1/tasks/{taskId}" readonly /></label>
        <label>平台生成入口<input value="/v1/images/generations" readonly /></label>
        <label>平台查询入口<input value="/v1/tasks/{taskId}" readonly /></label>
      </div>
    </section>
  `;
}
function rightApiImageModelPayload(form) {
  const maximum = Number(form.get("maxOutputImages") || 4);
  const maxReferences = Number(form.get("maxReferenceImages") || 8);
  const imageMb = Number(form.get("referenceImageMb") || 10);
  const totalMb = Number(form.get("referenceTotalMb") || 24);
  const timeoutSeconds = Number(form.get("referenceTimeoutSeconds") || 15);
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 32) throw new Error("最大输出张数必须是 1 到 32 的整数。");
  if (!Number.isSafeInteger(maxReferences) || maxReferences < 1 || maxReferences > 32) throw new Error("最大参考图数必须是 1 到 32 的整数。");
  if (!Number.isSafeInteger(imageMb) || imageMb < 1 || imageMb > 20) throw new Error("单图下载上限必须是 1 到 20 MB 的整数。");
  if (!Number.isSafeInteger(totalMb) || totalMb < imageMb || totalMb > 32) throw new Error("参考图总上限必须不小于单图上限，且不能超过 32 MB。");
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 60) throw new Error("下载超时必须是 1 到 60 秒的整数。");
  return {
    providerId: form.get("providerId"),
    upstreamModelKey: form.get("modelKey"),
    endpoint: "/draw/v1/images/generations",
    method: "POST",
    parameterSchema: { maxOutputImages: maximum, maxReferenceImages: maxReferences },
    requestMapping: {
      strategy: "rightapi-images",
      modelPath: "$.model",
      quantity: { path: "$.n", default: 1, max: maximum, reserveStrategy: "requested" },
      referenceImages: {
        path: "$.image",
        format: "data_url_array",
        max: maxReferences,
        maxBytesPerImage: imageMb * 1024 * 1024,
        maxTotalBytes: totalMb * 1024 * 1024,
        fetchTimeoutMs: timeoutSeconds * 1000
      }
    },
    responseMapping: {
      taskIdPath: "$.task_id",
      taskIdFallbackPath: "$.id",
      statusPath: "$.status",
      outputPath: "$.data",
      errorPath: "$.error.message",
      successStatuses: ["completed", "succeeded", "success", "done"],
      failureStatuses: ["failed", "error", "aborted", "canceled", "cancelled"]
    },
    poll: {
      mode: "on_demand",
      endpoint: "/v1/tasks/{taskId}",
      method: "GET",
      statusPath: "$.status",
      outputPath: "$.data",
      errorPath: "$.error.message",
      successStatuses: ["completed", "succeeded", "success", "done"],
      failureStatuses: ["failed", "error", "aborted", "canceled", "cancelled"]
    }
  };
}

function openRightApiImageModelModal(existingModel = null) {
  showModal(
    existingModel ? "配置 RightAPI 图片模型" : "新增 RightAPI 图片模型",
    rightApiImageModelFormHtml(existingModel),
    async (form) => {
      const data = new FormData(form);
      const channel = rightApiImageModelPayload(data);
      await saveConfiguredModel(existingModel, data, "image", channel);
      closeModal();
      await render();
    },
    existingModel ? "保存" : "创建"
  );
}

function openAiImageModelFormHtml(existingModel = null) {
  const providers = state.providers.filter((provider) => provider.config?.imageStrategy === "openai-images-async");
  const channel = existingModel?.channel ?? {};
  const mapping = channel.requestMapping ?? {};
  const responseMapping = channel.responseMapping ?? {};
  const poll = channel.poll ?? {};
  const quantity = mapping.quantity ?? { default: 1, max: 4, reserveStrategy: "requested" };
  const referenceImages = mapping.referenceImages ?? { path: "$.reference_images", format: "string_array", max: 8 };
  const referenceImageMb = Math.max(1, Math.round(Number(referenceImages.maxBytesPerImage ?? 10 * 1024 * 1024) / 1024 / 1024));
  const referenceTotalMb = Math.max(referenceImageMb, Math.round(Number(referenceImages.maxTotalBytes ?? 24 * 1024 * 1024) / 1024 / 1024));
  const referenceTimeoutSeconds = Math.max(1, Math.round(Number(referenceImages.fetchTimeoutMs ?? 15000) / 1000));
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>平台模型</h3><span>渠道模型可更换所属平台模型 ID，按优先级参与主备路由</span></div>
      <div class="form-grid">
        ${platformModelField("image", existingModel)}
        <label>展示名<input name="displayName" value="${escapeHtml(existingModel?.displayName ?? "")}" placeholder="GPT Image 4K" required /></label>
        <label>通用图片渠道<select name="providerId" required>${providers.map((provider) => `<option value="${provider.id}" ${provider.id === existingModel?.provider?.id ? "selected" : ""}>${escapeHtml(provider.name)} · ${statusLabel(provider.status)}</option>`).join("")}</select></label>
        <label>上游模型 ID<input name="modelKey" value="${escapeHtml(existingModel?.upstreamModelKey ?? "")}" placeholder="gpt-image2-4K" required /></label>
        <label>状态<select name="enabled"><option value="true" ${existingModel?.enabled === false ? "" : "selected"}>启用</option><option value="false" ${existingModel?.enabled === false ? "selected" : ""}>停用</option></select></label>
        <label>最大输出张数<input name="maxOutputImages" type="number" min="1" max="32" step="1" value="${escapeHtml(quantity.max ?? 4)}" required /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>上游路径</h3><span>JSON Body 原样转发，只把顶层 model 替换为上游模型 ID</span></div>
      <div class="form-grid">
        <label class="field-wide">生成路径<input name="createEndpoint" value="${escapeHtml(channel.endpoint ?? "/images/generations")}" placeholder="/images/generations" required /></label>
        <label class="field-wide">查询路径模板<input name="pollEndpoint" value="${escapeHtml(poll.endpoint ?? "/images/{taskId}")}" placeholder="/images/{taskId}" required /></label>
        <label>查询方法<select name="pollMethod"><option value="GET" ${String(poll.method ?? "GET").toUpperCase() === "GET" ? "selected" : ""}>GET</option><option value="POST" ${String(poll.method ?? "GET").toUpperCase() === "POST" ? "selected" : ""}>POST</option></select></label>
        <label>POST 任务 ID 字段<input name="pollTaskIdPath" value="${escapeHtml(poll.taskIdPath ?? "$.task_id")}" /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>参考图映射</h3><span>客户统一在生成接口传 reference_images，平台按渠道格式转换</span></div>
      <div class="form-grid">
        <label class="field-wide">上游字段路径<input name="referenceImagePath" value="${escapeHtml(referenceImages.path ?? "$.reference_images")}" placeholder="$.reference_images" required /></label>
        <label>上游字段格式<select name="referenceImageFormat"><option value="string_array" ${referenceImages.format === "string_array" ? "selected" : ""}>URL 字符串数组</option><option value="url_object_array" ${referenceImages.format === "url_object_array" ? "selected" : ""}>URL 对象数组</option><option value="single_string" ${referenceImages.format === "single_string" ? "selected" : ""}>单个 URL 字符串</option></select></label>
        <label>最大参考图数<input name="maxReferenceImages" type="number" min="1" max="32" step="1" value="${escapeHtml(referenceImages.max ?? 8)}" required /></label>
        <label>单图下载上限（MB）<input name="referenceImageMb" type="number" min="1" max="20" step="1" value="${escapeHtml(referenceImageMb)}" required /></label>
        <label>参考图总上限（MB）<input name="referenceTotalMb" type="number" min="1" max="32" step="1" value="${escapeHtml(referenceTotalMb)}" required /></label>
        <label>下载超时（秒）<input name="referenceTimeoutSeconds" type="number" min="1" max="60" step="1" value="${escapeHtml(referenceTimeoutSeconds)}" required /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>创建响应映射</h3><span>响应状态码和 Body 仍原样返回，映射仅用于平台任务记录与结算</span></div>
      <div class="form-grid">
        <label>任务 ID 字段<input name="responseTaskIdPath" value="${escapeHtml(responseMapping.taskIdPath ?? "$.task_id")}" required /></label>
        <label>备用任务 ID 字段<input name="responseTaskIdFallbackPath" value="${escapeHtml(responseMapping.taskIdFallbackPath ?? "$.id")}" required /></label>
        <label>状态字段<input name="responseStatusPath" value="${escapeHtml(responseMapping.statusPath ?? "$.status")}" required /></label>
        <label>输出字段<input name="responseOutputPath" value="${escapeHtml(responseMapping.outputPath ?? "$.data")}" required /></label>
        <label class="field-wide">错误消息字段<input name="responseErrorPath" value="${escapeHtml(responseMapping.errorPath ?? "$.error.message")}" required /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>查询响应映射</h3><span>用户查询和后台对账均访问原渠道，不会重新生成</span></div>
      <div class="form-grid">
        <label>状态字段<input name="pollStatusPath" value="${escapeHtml(poll.statusPath ?? "$.status")}" required /></label>
        <label>输出字段<input name="pollOutputPath" value="${escapeHtml(poll.outputPath ?? "$.data")}" required /></label>
        <label class="field-wide">错误消息字段<input name="pollErrorPath" value="${escapeHtml(poll.errorPath ?? "$.error.message")}" required /></label>
        <label class="field-wide">成功状态<input name="successStatuses" value="${escapeHtml((poll.successStatuses ?? responseMapping.successStatuses ?? ["completed", "succeeded", "success", "done"]).join(", "))}" required /></label>
        <label class="field-wide">失败状态<input name="failureStatuses" value="${escapeHtml((poll.failureStatuses ?? responseMapping.failureStatuses ?? ["failed", "error", "aborted", "canceled", "cancelled"]).join(", "))}" required /></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>平台入口</h3><span>客户使用平台模型 ID，其他 JSON 字段按上游协议填写</span></div>
      <div class="form-grid">
        <label>生成入口<input value="/v1/images/generations" readonly /></label>
        <label>查询入口<input value="/v1/tasks/{taskId}" readonly /></label>
      </div>
    </section>
  `;
}
function parseImageStatuses(value, fallback) {
  const statuses = String(value || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return statuses.length ? [...new Set(statuses)] : fallback;
}

function openAiImageModelPayload(form) {
  const max = Number(form.get("maxOutputImages") || 4);
  if (!Number.isSafeInteger(max) || max < 1 || max > 32) throw new Error("最大输出张数必须是 1 到 32 的整数。");
  const maxReferenceImages = Number(form.get("maxReferenceImages") || 8);
  if (!Number.isSafeInteger(maxReferenceImages) || maxReferenceImages < 1 || maxReferenceImages > 32) throw new Error("最大参考图数必须是 1 到 32 的整数。");
  const referenceImageMb = Number(form.get("referenceImageMb") || 10);
  const referenceTotalMb = Number(form.get("referenceTotalMb") || 24);
  const referenceTimeoutSeconds = Number(form.get("referenceTimeoutSeconds") || 15);
  if (!Number.isSafeInteger(referenceImageMb) || referenceImageMb < 1 || referenceImageMb > 20) throw new Error("单图下载上限必须是 1 到 20 MB 的整数。");
  if (!Number.isSafeInteger(referenceTotalMb) || referenceTotalMb < referenceImageMb || referenceTotalMb > 32) throw new Error("参考图总上限必须不小于单图上限，且不能超过 32 MB。");
  if (!Number.isSafeInteger(referenceTimeoutSeconds) || referenceTimeoutSeconds < 1 || referenceTimeoutSeconds > 60) throw new Error("下载超时必须是 1 到 60 秒的整数。");
  const successStatuses = parseImageStatuses(form.get("successStatuses"), ["completed", "succeeded", "success", "done"]);
  const failureStatuses = parseImageStatuses(form.get("failureStatuses"), ["failed", "error", "aborted", "canceled", "cancelled"]);
  return {
    providerId: form.get("providerId"),
    upstreamModelKey: form.get("modelKey"),
    endpoint: form.get("createEndpoint") || "/images/generations",
    method: "POST",
    parameterSchema: { maxOutputImages: max },
    requestMapping: {
      strategy: "openai-images-async",
      modelPath: "$.model",
      quantity: { path: "$.n", default: 1, max, reserveStrategy: "requested" },
      referenceImages: {
        path: form.get("referenceImagePath") || "$.reference_images",
        format: form.get("referenceImageFormat") || "string_array",
        max: maxReferenceImages,
        maxBytesPerImage: referenceImageMb * 1024 * 1024,
        maxTotalBytes: referenceTotalMb * 1024 * 1024,
        fetchTimeoutMs: referenceTimeoutSeconds * 1000
      }
    },
    responseMapping: {
      taskIdPath: form.get("responseTaskIdPath") || "$.task_id",
      taskIdFallbackPath: form.get("responseTaskIdFallbackPath") || "$.id",
      statusPath: form.get("responseStatusPath") || "$.status",
      outputPath: form.get("responseOutputPath") || "$.data",
      errorPath: form.get("responseErrorPath") || "$.error.message",
      successStatuses,
      failureStatuses
    },
    poll: {
      mode: "on_demand",
      endpoint: form.get("pollEndpoint") || "/images/{taskId}",
      method: form.get("pollMethod") || "GET",
      taskIdPath: form.get("pollTaskIdPath") || "$.task_id",
      statusPath: form.get("pollStatusPath") || "$.status",
      outputPath: form.get("pollOutputPath") || "$.data",
      errorPath: form.get("pollErrorPath") || "$.error.message",
      successStatuses,
      failureStatuses
    }
  };
}

function openOpenAiSyncImageModelModal(existingModel = null) {
  showModal(
    existingModel ? "配置 GPT Image 2 同步模型" : "新增 GPT Image 2 同步模型",
    openAiSyncImageModelFormHtml(existingModel),
    async (form) => {
      const data = new FormData(form);
      const platformModelKey = String(data.get("adapterKey") || "").trim();
      if (!platformModelKey) throw new Error("请填写平台模型 ID。");
      const rawReferenceMax = String(data.get("maxReferenceImages") || "").trim();
      const maxReferenceImages = rawReferenceMax ? Number(rawReferenceMax) : null;
      if (maxReferenceImages != null && (!Number.isSafeInteger(maxReferenceImages) || maxReferenceImages <= 0)) throw new Error("最大参考图数必须是正整数，留空表示由上游决定。");
      const channel = { providerId: data.get("providerId"), upstreamModelKey: "gpt-image-2", endpoint: "/images/generations", method: "POST", parameterSchema: { maxOutputImages: 1, ...(maxReferenceImages == null ? {} : { maxReferenceImages }) }, requestMapping: { strategy: "openai-images-sync", modelPath: "$.model", quantity: { default: 1, max: 1, reserveStrategy: "fixed" }, referenceImages: maxReferenceImages == null ? {} : { max: maxReferenceImages } }, responseMapping: { taskIdPath: "$.id", outputPath: "$.data" }, poll: { mode: "none" } };
      await saveConfiguredModel(existingModel, data, "image", channel);
      closeModal(); await render();
    },
    existingModel ? "保存" : "创建"
  );
}

function openAiSyncImageModelFormHtml(existingModel = null) {
  const providers = state.providers.filter((provider) => provider.config?.imageStrategy === "openai-images-sync");
  return `
    <section class="form-section"><div class="form-section-head"><h3>平台模型</h3><span>平台模型 ID 可自定义；上游固定使用 gpt-image-2，并根据 reference_images 自动选择生成或编辑接口</span></div>
      <div class="form-grid">
        ${platformModelField("image", existingModel)}
        <label>展示名<input name="displayName" value="${escapeHtml(existingModel?.displayName ?? "GPT Image 2")}" required /></label>
        <label class="field-wide">官方同步图像渠道<select name="providerId" required>${providers.map((provider) => `<option value="${provider.id}" ${provider.id === existingModel?.provider?.id ? "selected" : ""}>${escapeHtml(provider.name)} · ${statusLabel(provider.status)}</option>`).join("")}</select></label>
        <label>状态<select name="enabled"><option value="true" ${existingModel?.enabled === false ? "" : "selected"}>启用</option><option value="false" ${existingModel?.enabled === false ? "selected" : ""}>停用</option></select></label>
        <label>最大输出张数<input value="1" readonly /></label>
        <label>平台参考图上限（可选）<input name="maxReferenceImages" type="number" min="1" step="1" value="${escapeHtml(existingModel?.channel?.requestMapping?.referenceImages?.max ?? "")}" placeholder="留空，由上游决定" /></label>
      </div>
    </section>
    <section class="form-section"><div class="form-section-head"><h3>固定上游能力</h3><span>支持 prompt、size、output_format、output_compression；参考图上限可选，留空时由上游决定</span></div>
      <div class="form-grid"><label>文生图<input value="POST /images/generations" readonly /></label><label>图生图<input value="POST /images/edits" readonly /></label><label>响应格式<input value="平台标准 status + images[].url" readonly /></label></div>
    </section>`;
}
function openTiptotipImageModelModal(existingModel = null) {
  showModal(
    existingModel ? "配置 Tiptotip 图片模型" : "新增 Tiptotip 图片模型",
    tiptotipImageModelFormHtml(existingModel),
    async (form) => {
      const data = new FormData(form);
      const maximum = Number(data.get("maxOutputImages") || 4);
      const maxReferences = Number(data.get("maxReferenceImages") || 8);
      if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 32) throw new Error("最大输出张数必须是 1 到 32 的整数。");
      if (!Number.isSafeInteger(maxReferences) || maxReferences < 1 || maxReferences > 32) throw new Error("最大参考图数必须是 1 到 32 的整数。");
      const platformModelKey = String(data.get("adapterKey") || "").trim();
      const upstreamModelKey = String(data.get("modelKey") || "").trim();
      if (!platformModelKey || !upstreamModelKey) throw new Error("请填写平台模型 ID 和上游模型 ID。");
      const channel = {
        providerId: data.get("providerId"),
        upstreamModelKey,
        endpoint: "/images/generations",
        method: "POST",
        parameterSchema: { maxOutputImages: maximum, maxReferenceImages: maxReferences },
        requestMapping: {
          strategy: "tiptotip-images-sync",
          modelPath: "$.model",
          quantity: { path: "$.n", default: 1, max: maximum, reserveStrategy: "requested" },
          referenceImages: { path: "$.image", format: "string_or_array", max: maxReferences }
        },
        responseMapping: { outputPath: "$.data" },
        poll: { mode: "none" }
      };
      await saveConfiguredModel(existingModel, data, "image", channel);
      closeModal();
      await render();
    },
    existingModel ? "保存" : "创建"
  );
}

function tiptotipImageModelFormHtml(existingModel = null) {
  const providers = state.providers.filter((provider) => provider.config?.imageStrategy === "tiptotip-images-sync");
  const quantity = existingModel?.channel?.requestMapping?.quantity ?? {};
  const references = existingModel?.channel?.requestMapping?.referenceImages ?? {};
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>平台模型</h3><span>同一平台模型 ID 可关联多个 Tiptotip 渠道模型</span></div>
      <div class="form-grid">
        ${platformModelField("image", existingModel)}
        <label>展示名<input name="displayName" value="${escapeHtml(existingModel?.displayName ?? "GPT Image 2")}" required /></label>
        <label class="field-wide">Tiptotip 渠道<select name="providerId" required>${providers.map((provider) => `<option value="${provider.id}" ${provider.id === existingModel?.provider?.id ? "selected" : ""}>${escapeHtml(provider.name)} · ${statusLabel(provider.status)}</option>`).join("")}</select></label>
        <label class="field-wide">上游模型 ID<input name="modelKey" value="${escapeHtml(existingModel?.upstreamModelKey ?? "gpt-image-2")}" required /></label>
        <label>最大输出张数<input name="maxOutputImages" type="number" min="1" max="32" step="1" value="${escapeHtml(quantity.max ?? 4)}" required /></label>
        <label>最大参考图数<input name="maxReferenceImages" type="number" min="1" max="32" step="1" value="${escapeHtml(references.max ?? 8)}" required /></label>
        <label>状态<select name="enabled"><option value="true" ${existingModel?.enabled === false ? "" : "selected"}>启用</option><option value="false" ${existingModel?.enabled === false ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>异步包装</h3><span>按 n 预扣，按实际返回张数结算；上游 URL 直接返回，Base64 结果转存为图片 URL</span></div>
      <div class="form-grid">
        <label>创建入口<input value="POST /v1/images/generations" readonly /></label>
        <label>查询入口<input value="GET /v1/tasks/{taskId}" readonly /></label>
        <label>上游路径<input value="POST /images/generations" readonly /></label>
        <label>参考图映射<input value="reference_images → image" readonly /></label>
      </div>
    </section>`;
}
function openVolcengineSyncImageModelModal(existingModel = null) {
  showModal(
    existingModel ? "配置火山方舟图片模型" : "新增火山方舟图片模型",
    volcengineSyncImageModelFormHtml(existingModel),
    async (form) => {
      const data = new FormData(form);
      const maximum = Number(data.get("maxOutputImages") || 1);
      const maxReferences = Number(data.get("maxReferenceImages") || 14);
      if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 32) throw new Error("最大输出张数必须是 1 到 32 的整数。");
      if (!Number.isSafeInteger(maxReferences) || maxReferences < 1 || maxReferences > 32) throw new Error("最大参考图数必须是 1 到 32 的整数。");
      const platformModelKey = String(data.get("adapterKey") || "").trim();
      const upstreamModelKey = String(data.get("modelKey") || "").trim();
      if (!platformModelKey || !upstreamModelKey) throw new Error("请填写平台模型 ID 和上游模型 ID。");
      const channel = {
        providerId: data.get("providerId"),
        upstreamModelKey,
        endpoint: "/images/generations",
        method: "POST",
        parameterSchema: { maxOutputImages: maximum, maxReferenceImages: maxReferences },
        requestMapping: {
          strategy: "volcengine-images-sync",
          modelPath: "$.model",
          quantity: { path: "", default: 1, max: maximum, reserveStrategy: "max" },
          referenceImages: { path: "$.image", format: "string_or_array", max: maxReferences }
        },
        responseMapping: { outputPath: "$.data" },
        poll: { mode: "none" }
      };
      await saveConfiguredModel(existingModel, data, "image", channel);
      closeModal();
      await render();
    },
    existingModel ? "保存" : "创建"
  );
}

function volcengineSyncImageModelFormHtml(existingModel = null) {
  const providers = state.providers.filter((provider) => provider.config?.imageStrategy === "volcengine-images-sync");
  const quantity = existingModel?.channel?.requestMapping?.quantity ?? {};
  const references = existingModel?.channel?.requestMapping?.referenceImages ?? {};
  return `
    <section class="form-section">
      <div class="form-section-head"><h3>平台模型</h3><span>同一平台模型 ID 可关联多个方舟或兼容渠道模型</span></div>
      <div class="form-grid">
        ${platformModelField("image", existingModel)}
        <label>展示名<input name="displayName" value="${escapeHtml(existingModel?.displayName ?? "Seedream 5.0 Pro")}" required /></label>
        <label class="field-wide">火山方舟渠道<select name="providerId" required>${providers.map((provider) => `<option value="${provider.id}" ${provider.id === existingModel?.provider?.id ? "selected" : ""}>${escapeHtml(provider.name)} · ${statusLabel(provider.status)}</option>`).join("")}</select></label>
        <label class="field-wide">上游模型 ID<input name="modelKey" value="${escapeHtml(existingModel?.upstreamModelKey ?? "doubao-seedream-5-0-pro-260628")}" required /></label>
        <label>最大输出张数<input name="maxOutputImages" type="number" min="1" max="32" step="1" value="${escapeHtml(quantity.max ?? 1)}" required /></label>
        <label>最大参考图数<input name="maxReferenceImages" type="number" min="1" max="32" step="1" value="${escapeHtml(references.max ?? 14)}" required /></label>
        <label>状态<select name="enabled"><option value="true" ${existingModel?.enabled === false ? "" : "selected"}>启用</option><option value="false" ${existingModel?.enabled === false ? "selected" : ""}>停用</option></select></label>
      </div>
    </section>
    <section class="form-section">
      <div class="form-section-head"><h3>异步包装</h3><span>平台强制使用非流式 URL 响应；上游同步调用在后台执行</span></div>
      <div class="form-grid">
        <label>创建入口<input value="POST /v1/images/generations" readonly /></label>
        <label>查询入口<input value="GET /v1/tasks/{taskId}" readonly /></label>
        <label>上游路径<input value="POST /images/generations" readonly /></label>
        <label>参考图映射<input value="reference_images → image" readonly /></label>
      </div>
    </section>`;
}
function openOpenAiImageModelModal(existingModel = null) {
  showModal(
    existingModel ? "配置通用图片模型" : "新增通用图片模型",
    openAiImageModelFormHtml(existingModel),
    async (form) => {
      const data = new FormData(form);
      const channel = openAiImageModelPayload(data);
      await saveConfiguredModel(existingModel, data, "image", channel);
      closeModal();
      await render();
    },
    existingModel ? "保存" : "创建"
  );
}

function openImageModelModal(existingModel = null) {
  if (existingModel?.channel?.requestMapping?.strategy === "rightapi-images") return openRightApiImageModelModal(existingModel);
  if (existingModel?.channel?.requestMapping?.strategy === "tiptotip-images-sync") return openTiptotipImageModelModal(existingModel);
  if (existingModel?.channel?.requestMapping?.strategy === "volcengine-images-sync") return openVolcengineSyncImageModelModal(existingModel);
  if (existingModel?.channel?.requestMapping?.strategy === "openai-images-sync") return openOpenAiSyncImageModelModal(existingModel);
  if (existingModel?.channel?.requestMapping?.strategy === "openai-images-async") return openOpenAiImageModelModal(existingModel);
  if (existingModel) return openTencentImageModelModal(existingModel);
  const tencentAvailable = state.providers.some((provider) => provider.authMode === "tencent_tc3" && !provider.config?.upstreamAccountKey);
  const rightApiAvailable = state.providers.some((provider) => provider.config?.imageStrategy === "rightapi-images");
  const genericAvailable = state.providers.some((provider) => provider.config?.imageStrategy === "openai-images-async");
  const syncAvailable = state.providers.some((provider) => provider.config?.imageStrategy === "openai-images-sync");
  const tiptotipAvailable = state.providers.some((provider) => provider.config?.imageStrategy === "tiptotip-images-sync");
  const volcengineSyncAvailable = state.providers.some((provider) => provider.config?.imageStrategy === "volcengine-images-sync");
  showContentModal(
    "选择图片模型类型",
    `
      <div class="integration-choice-grid">
        <button id="choose-tencent-image-model" class="integration-choice" type="button" ${tencentAvailable ? "" : "disabled"}><strong>腾讯 VOD 图片模型</strong><span>使用 ModelName 与 ModelVersion 预设</span></button>
        <button id="choose-rightapi-image-model" class="integration-choice" type="button" ${rightApiAvailable ? "" : "disabled"}><strong>RightAPI 图片模型</strong><span>固定异步路径、URL 参考图转换与专用终态判断</span></button>
        <button id="choose-openai-image-model" class="integration-choice" type="button" ${genericAvailable ? "" : "disabled"}><strong>OpenAI Images 兼容模型</strong><span>使用上游模型 ID 和响应映射</span></button>
        <button id="choose-openai-sync-image-model" class="integration-choice" type="button" ${syncAvailable ? "" : "disabled"}><strong>GPT Image 2 同步模型</strong><span>固定 gpt-image-2，统一返回已存储图片 URL</span></button>
        <button id="choose-tiptotip-image-model" class="integration-choice" type="button" ${tiptotipAvailable ? "" : "disabled"}><strong>Tiptotip 图片模型</strong><span>可配置上游模型 ID、最大输出张数与参考图数</span></button>
        <button id="choose-volcengine-sync-image-model" class="integration-choice" type="button" ${volcengineSyncAvailable ? "" : "disabled"}><strong>火山方舟 Seedream 模型</strong><span>同步上游接口包装为平台 taskId 异步任务</span></button>
      </div>
    `,
    () => {
      document.querySelector("#choose-tencent-image-model")?.addEventListener("click", () => openTencentImageModelModal());
      document.querySelector("#choose-rightapi-image-model")?.addEventListener("click", () => openRightApiImageModelModal());
      document.querySelector("#choose-openai-image-model")?.addEventListener("click", () => openOpenAiImageModelModal());
      document.querySelector("#choose-openai-sync-image-model")?.addEventListener("click", () => openOpenAiSyncImageModelModal());
      document.querySelector("#choose-tiptotip-image-model")?.addEventListener("click", () => openTiptotipImageModelModal());
      document.querySelector("#choose-volcengine-sync-image-model")?.addEventListener("click", () => openVolcengineSyncImageModelModal());
    }
  );
}

function pricingPayload(form, capability = "text", existingMetadata = {}) {
  const model = state.models.find((item) => (item.channels ?? []).some((channel) => channel.adapterKey === form.get("modelAdapterKey"))) ?? state.models.find((item) => item.modelKey === form.get("model"));
  const selectedCapability = model?.capability ?? capability;
  const pricingMode = selectedCapability === "text" ? "token" : selectedCapability === "video"
    ? form.get("videoTokenPricingEnabled") === "true" ? "token" : form.get("pricingMode") || "unit"
    : "unit";
  return {
    model: model?.modelKey ?? form.get("model"),
    modelAdapterKey: form.get("modelAdapterKey") || undefined,
    capability: selectedCapability,
    pricingMode,
    inputCreditsPerMillionTokens: Number(form.get("inputCreditsPerMillionTokens") || 0),
    outputCreditsPerMillionTokens: Number(form.get("outputCreditsPerMillionTokens") || 0),
    cachedInputCreditsPerMillionTokens: Number(form.get("cachedInputCreditsPerMillionTokens") || 0),
    minimumCredits: Number(form.get("minimumCredits") || 0),
    billingUnit: selectedCapability === "image" ? "image" : form.get("billingUnit") || (selectedCapability === "video" ? "second" : "request"),
    baseCredits: Number(form.get("baseCredits") || 0),
    unitCredits: Number(form.get("unitCredits") || 0),
    settingMultipliers: selectedCapability === "text" ? {} : pricingMultipliersPayload(form),
    currencyCost: Number(form.get("currencyCost") || 0),
    marginPercent: Number(form.get("marginPercent") || 0),
    status: "active",
    metadata: selectedCapability === "video" ? videoTokenPricingMetadata((key) => form.get(key), existingMetadata, pricingMode) : existingMetadata
  };
}

function pricingMultipliersPayload(form) {
  const paths = form.getAll("multiplierPath").map((value) => String(value || "").trim());
  const values = form.getAll("multiplierValue").map((value) => String(value || "").trim());
  const factors = form.getAll("multiplierFactor").map(Number);
  const result = {};
  for (let index = 0; index < paths.length; index += 1) {
    if (!paths[index] && !values[index]) continue;
    if (!paths[index].startsWith("$.")) throw new Error("参数倍率路径必须使用 $. 开头的 JSONPath，例如 $.OutputConfig.Resolution。");
    if (!values[index]) throw new Error("请填写参数倍率对应的参数值。");
    if (!Number.isFinite(factors[index]) || factors[index] < 0) throw new Error("参数倍率必须是大于或等于 0 的数字。");
    if (values[index] === "*") result[paths[index]] = factors[index];
    else {
      if (typeof result[paths[index]] === "number") throw new Error(`参数路径 ${paths[index]} 不能同时配置通配倍率和具体值倍率。`);
      result[paths[index]] = { ...(result[paths[index]] || {}), [values[index]]: factors[index] };
    }
  }
  return result;
}

function tokenPayload(form) {
  const modelAccessMode = form.get("modelAccessMode") === "selected" ? "selected" : "all";
  const allowedAdapterKeys = modelAccessMode === "selected" ? form.getAll("allowedAdapterKeys").map(String) : [];
  if (modelAccessMode === "selected" && allowedAdapterKeys.length === 0) {
    throw new Error("指定模型模式下请至少选择一个模型。");
  }
  const selectedModels = saleableModels().filter((model) => allowedAdapterKeys.includes(model.modelKey));
  const capabilities = modelAccessMode === "all" ? ["text", "image", "video"] : [...new Set(selectedModels.map((model) => model.capability))];
  const assetLibraryAccessMode = form.get("assetLibraryAccessMode") === "selected" ? "selected" : "all";
  const allowedAssetLibraryKeys = assetLibraryAccessMode === "selected" ? form.getAll("allowedAssetLibraryKeys").map(String) : [];
  return {
    name: form.get("name"),
    modelAccessMode,
    allowedCapabilities: capabilities,
    allowedAdapterKeys,
    assetLibraryAccessMode,
    allowedAssetLibraryKeys,
    scopes: ["models:read", "text:generate", "image:generate", "video:generate", "tasks:read", "usage:read", "assets:access"],
    rateLimit: {
      rpm: Number(form.get("rpm") || 60),
      concurrency: Number(form.get("concurrency") || 4)
    },
    budget: {
      perRequestCredits: Number(form.get("perRequestCredits") || 10),
      dailyCredits: Number(form.get("dailyCredits") || 100),
      monthlyCredits: Number(form.get("monthlyCredits") || 1000)
    },
    ipAllowlist: String(form.get("ipAllowlist") || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    expiresAt: form.get("expiresAt") ? new Date(String(form.get("expiresAt"))).toISOString() : null
  };
}

function isAdmin() {
  return state.user && ["super_admin", "ops_admin"].includes(state.user.role);
}

function isSuperAdmin() {
  return state.user?.role === "super_admin";
}

function parseJsonObject(value) {
  const text = String(value || "").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("参数倍率 JSON 格式错误，请使用双引号、英文冒号和英文逗号。");
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

function parseStringMap(value, label) {
  const parsed = parseJsonObject(value);
  const result = {};
  for (const [key, item] of Object.entries(parsed)) {
    if (typeof item !== "string") throw new Error(`${label}中的值必须全部是字符串。`);
    result[key] = item;
  }
  return result;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[char]);
}

bootstrap().catch((error) => renderLogin(error.message));

function openTextRoutesModal(model) { return openModelRoutesModal(model); }
function modelRouteRow(model, channel = {}) {
  const cap = model.capability;
  const strategies = cap === "text" ? ["openai-chat-compatible", "openai-responses", "anthropic-messages"] : cap === "video" ? ["generic-async-video", "volcengine-seedance", "aliyun-yike-video", "tencent-vod-vega-video"] : ["openai-images-async", "openai-images-sync", "volcengine-images-sync", "tiptotip-images-sync", "rightapi-images", "tencent-vod-aigc-image"];
  const options = (values, value) => values.map((v) => `<option value="${escapeHtml(v)}" ${v === value ? "selected" : ""}>${escapeHtml(v)}</option>`).join("");
  const field = (label, name, value, type = "text") => `<label>${label}<input name="${name}" type="${type}" ${type === "number" ? 'min="0" step="0.000001"' : ""} value="${escapeHtml(value ?? "")}" /></label>`;
  return `<section class="form-section" data-route-row data-key="${escapeHtml(channel.adapterKey ?? "")}">
    <div class="actions"><strong data-route-position></strong><button type="button" class="secondary" data-route-up>上移</button><button type="button" class="secondary" data-route-down>下移</button><button type="button" class="danger" data-route-remove>删除</button></div>
    <div class="form-grid">
      <label>平台模型 ID<select name="platformModelKey">${state.models.filter((m) => m.capability === cap).map((m) => `<option value="${escapeHtml(m.modelKey)}" ${m.modelKey === model.modelKey ? "selected" : ""}>${escapeHtml(m.modelKey)} · ${escapeHtml(m.displayName)}</option>`).join("")}</select></label>
      <label>渠道<select name="providerId" required>${state.providers.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === channel.providerId ? "selected" : ""}>${escapeHtml(p.name)} · ${statusLabel(p.status)}</option>`).join("")}</select></label>
      ${field("上游模型 ID", "upstreamModelKey", channel.upstreamModelKey ?? channel.modelKey)}
      <label>协议策略<select name="strategy">${options(strategies, channel.requestMapping?.strategy ?? strategies[0])}</select></label>
      <label>状态<select name="enabled"><option value="true" ${channel.enabled === false ? "" : "selected"}>启用</option><option value="false" ${channel.enabled === false ? "selected" : ""}>停用</option></select></label>
      ${field("提交路径", "endpoint", channel.endpoint ?? (cap === "video" ? "/contents/generations/tasks" : cap === "image" ? "/images/generations" : "/chat/completions"))}
      <label>素材库<select name="assetLibraryId"><option value="">无</option>${state.assetLibraries.map((l) => `<option value="${escapeHtml(l.id)}" ${l.id === channel.assetLibraryId ? "selected" : ""}>${escapeHtml(l.name)}</option>`).join("")}</select></label>
      ${cap === "video" ? `<label>Seedance 版本<select name="seedanceVersion">${options(["2.0", "2.0-fast", "2.0-mini", "2.5"], channel.parameterSchema?.seedanceVersion ?? "2.0")}</select></label>${field("最大时长（秒）", "maxDurationSeconds", channel.parameterSchema?.maxDurationSeconds ?? 15, "number")}` : ""}
    </div>
    <p class="field-help">售价、token 分档、最低收费及预扣均在“模型定价”维护。</p>
    <details><summary>参数与协议映射</summary><div class="form-grid">${["parameterSchema", "requestMapping", "responseMapping", "poll"].map((k) => `<label class="field-wide">${k} JSON<textarea name="${k}">${escapeHtml(JSON.stringify(k === "parameterSchema" ? Object.fromEntries(Object.entries(channel[k] ?? {}).filter(([key]) => key !== "reserveCreditsPerSecond")) : channel[k] ?? {}, null, 2))}</textarea></label>`).join("")}</div></details>
  </section>`;
}
async function saveRouteRow(model, row, known) {
  const get = (name) => row.querySelector(`[name="${name}"]`)?.value ?? "";
  const targetKey = get("platformModelKey") || model.modelKey;
  const mapping = { ...parseJsonObject(get("requestMapping")), strategy: get("strategy") };
  const parameters = parseJsonObject(get("parameterSchema"));
  if (model.capability === "video" && mapping.strategy !== "tencent-vod-vega-video") Object.assign(parameters, { seedanceVersion: get("seedanceVersion"), maxDurationSeconds: Number(get("maxDurationSeconds") || 0) });
  delete parameters.reserveCreditsPerSecond;
  const sourceKey = row.dataset.key ? row.dataset.modelKey || model.modelKey : targetKey;
  const base = `/admin/api/models/${encodeURIComponent(sourceKey)}/channels`;
  const saved = await api(`${base}${row.dataset.key ? `/${encodeURIComponent(row.dataset.key)}` : ""}`, { method: row.dataset.key ? "PATCH" : "POST", body: JSON.stringify({ platformModelKey: targetKey, providerId: get("providerId"), upstreamModelKey: get("upstreamModelKey"), enabled: get("enabled") === "true", endpoint: get("endpoint"), method: "POST", assetLibraryId: get("assetLibraryId") || null, parameterSchema: parameters, requestMapping: mapping, responseMapping: parseJsonObject(get("responseMapping")), poll: parseJsonObject(get("poll")) }) });
  if (!row.dataset.key) {
    const created = saved.channels.find((c) => saved.createdAdapterKey ? c.adapterKey === saved.createdAdapterKey : !known.some((k) => k.adapterKey === c.adapterKey) && !(state.models.find((m) => m.modelKey === targetKey)?.channels ?? []).some((k) => k.adapterKey === c.adapterKey));
    row.dataset.key = created.adapterKey; known.push(created);
  }
  row.dataset.modelKey = targetKey;
}
async function saveModelRoutes(model, form, known) {
  const base = `/admin/api/models/${encodeURIComponent(model.modelKey)}/channels`;
  const rows = [...form.querySelectorAll("[data-route-row]")];
  const target = (row) => row.querySelector('[name="platformModelKey"]')?.value || model.modelKey;
  // Keep the source alive until its new/retained routes have been saved.
  for (const row of [...rows.filter((r) => target(r) === model.modelKey), ...rows.filter((r) => target(r) !== model.modelKey)]) await saveRouteRow(model, row, known);
  const retainedKeys = rows.map((row) => row.dataset.key);
  for (const removed of known.filter((c) => !retainedKeys.includes(c.adapterKey))) {
    await api(`${base}/${encodeURIComponent(removed.adapterKey)}`, { method: "DELETE" });
    known.splice(known.indexOf(removed), 1);
  }
  const keys = rows.filter((row) => target(row) === model.modelKey).map((row) => row.dataset.key);
  if (keys.length) await api(`${base}/order`, { method: "PUT", body: JSON.stringify({ adapterKeys: keys }) });
}
function openModelRoutesModal(model) {
  const known = [...(model.channels ?? [])];
  showModal("主备渠道设置", `<p>同一平台模型下，从上到下依次作为主备渠道。更换平台模型 ID 后，渠道及其定价迁入目标路由末尾，可在目标模型重新排序。最后一条渠道迁出或删除后，原平台模型 ID 自动删除，相关密钥的该 ID 授权一并移除。</p><div id="model-route-rows">${known.map((c) => modelRouteRow(model, c)).join("")}</div><button type="button" class="secondary" id="add-model-route">新增渠道</button>`, async (form) => {
    await saveModelRoutes(model, form, known);
    closeModal(); await render();
  }, "保存渠道");
  const container = document.querySelector("#model-route-rows");
  const positions = () => {
    const counts = new Map();
    container.querySelectorAll("[data-route-row]").forEach((row) => {
      const key = row.querySelector('[name="platformModelKey"]').value;
      const i = counts.get(key) ?? 0; counts.set(key, i + 1);
      row.querySelector("[data-route-position]").textContent = key !== model.modelKey ? "迁入目标模型末尾" : i === 0 ? "主渠道" : `备用渠道 ${i}`;
    });
  };
  container.addEventListener("change", positions);
  container.addEventListener("click", (event) => { const row = event.target.closest("[data-route-row]"); if (!row) return; if (event.target.closest("[data-route-remove]")) row.remove(); if (event.target.closest("[data-route-up]") && row.previousElementSibling) row.previousElementSibling.before(row); if (event.target.closest("[data-route-down]") && row.nextElementSibling) row.nextElementSibling.after(row); positions(); });
  document.querySelector("#add-model-route").addEventListener("click", () => { container.insertAdjacentHTML("beforeend", modelRouteRow(model)); positions(); }); positions();
}

document.addEventListener("click", (event) => { const b = event.target.closest?.("[data-manage-routes]"); if (b) openModelRoutesModal(state.models.find((m) => m.modelKey === b.dataset.manageRoutes)); });

async function renderConsolePeople() {
  const groups = await api("/console/api/person-groups");
  const sessionId = sessionStorage.getItem("visualSessionId");
  let session = null;
  if (sessionId) { try { session = await api(`/console/api/visual-validation/sessions/${encodeURIComponent(sessionId)}`); } catch {} }
  const status = { awaiting_user: "等待认证", verified: "认证成功", failed: "认证失败", expired: "已过期" };
  view.innerHTML = `<section class="panel"><div class="panel-head"><div><h2>真人认证与人物素材</h2><p>认证链接有效期 30 分钟。完成 H5 后确认认证，人物素材处理为 Active 后可用于视频生成。</p></div><button id="start-visual">发起真人认证</button></div>
    ${session ? `<p>最近会话：${escapeHtml(status[session.status] ?? session.status)} · ${escapeHtml(session.endUserId)} ${session.h5_link ? `<a href="${escapeHtml(session.h5_link)}" target="_blank" rel="noopener noreferrer">打开认证页面</a>` : ""}</p><button id="confirm-visual" class="secondary">确认认证结果</button>` : ""}<div id="people-error" class="error"></div>
    ${groups.data.length ? groups.data.map((g) => `<section class="form-section"><strong>${escapeHtml(g.name || g.endUserId || g.id)}</strong><p>${escapeHtml(g.groupType)} · ${escapeHtml(g.projectKey)} · ${escapeHtml(g.id)}</p><div class="actions"><button class="secondary" data-person-assets="${escapeHtml(g.id)}">查看素材</button><button data-person-upload="${escapeHtml(g.id)}">上传素材 URL</button><button class="secondary" data-person-rename="${escapeHtml(g.id)}">重命名</button><button class="danger" data-person-delete="${escapeHtml(g.id)}">删除人物组</button></div></section>`).join("") : '<div class="empty">尚无人物组，请先完成真人认证。</div>'}</section>`;
  document.querySelector("#start-visual").onclick = () => showModal("发起真人认证", `<label>素材库<select name="project" required>${state.consoleAssetLibraries.map((l) => `<option value="${escapeHtml(l.projectKey)}">${escapeHtml(l.name)}</option>`).join("")}</select></label><label>终端用户标识<input name="endUserId" required maxlength="256" /></label>`, async (form) => { const data = new FormData(form); const created = await api("/console/api/visual-validation/sessions", { method: "POST", body: JSON.stringify({ project_name: data.get("project"), end_user_id: data.get("endUserId") }) }); sessionStorage.setItem("visualSessionId", created.id); closeModal(); await renderConsolePeople(); }, "生成认证链接");
  document.querySelector("#confirm-visual")?.addEventListener("click", async () => { try { await api(`/console/api/visual-validation/sessions/${encodeURIComponent(sessionId)}/confirm`, { method: "POST" }); await renderConsolePeople(); } catch (e) { document.querySelector("#people-error").textContent = e.message; } });
  view.querySelectorAll("[data-person-assets]").forEach((b) => b.onclick = () => openPersonAssets(b.dataset.personAssets));
  view.querySelectorAll("[data-person-upload]").forEach((b) => b.onclick = () => openPersonUpload(b.dataset.personUpload));
  view.querySelectorAll("[data-person-rename]").forEach((b) => b.onclick = () => renamePersonObject("person-groups", b.dataset.personRename));
  view.querySelectorAll("[data-person-delete]").forEach((b) => b.onclick = () => deletePersonObject("person-groups", b.dataset.personDelete));
}
function openPersonUpload(groupId) {
  showModal("上传人物素材", `<label>素材 URL<input name="url" type="url" required /></label><label>类型<select name="type"><option>Image</option><option>Video</option><option>Audio</option></select></label><label>名称<input name="name" maxlength="256" /></label>`, async (form) => { const d = new FormData(form); await api(`/console/api/person-groups/${encodeURIComponent(groupId)}/assets`, { method: "POST", body: JSON.stringify({ url: d.get("url"), asset_type: d.get("type"), name: d.get("name") }) }); closeModal(); await openPersonAssets(groupId); }, "上传");
}
async function openPersonAssets(groupId) {
  const list = await api(`/console/api/person-groups/${encodeURIComponent(groupId)}/assets`);
  showContentModal("人物素材", list.data.length ? list.data.map((a) => `<section class="form-section"><strong>${escapeHtml(a.name || a.id)}</strong><p>${escapeHtml(a.assetType)} · ${escapeHtml(a.status)}</p>${a.upstreamId ? `<code>asset://${escapeHtml(a.upstreamId)}</code>` : ""}<p>${escapeHtml(a.error ?? "")}</p><div class="actions"><button class="secondary" data-refresh-asset="${escapeHtml(a.id)}">查询状态</button><button class="secondary" data-rename-asset="${escapeHtml(a.id)}">重命名</button><button class="danger" data-delete-asset="${escapeHtml(a.id)}">删除</button></div></section>`).join("") : '<div class="empty">还没有素材。</div>', () => {
    document.querySelectorAll("[data-refresh-asset]").forEach((b) => b.onclick = async () => { try { await api(`/console/api/assets/${encodeURIComponent(b.dataset.refreshAsset)}`); await openPersonAssets(groupId); } catch (e) { b.textContent = e.message; } });
    document.querySelectorAll("[data-rename-asset]").forEach((b) => b.onclick = () => renamePersonObject("assets", b.dataset.renameAsset));
    document.querySelectorAll("[data-delete-asset]").forEach((b) => b.onclick = () => deletePersonObject("assets", b.dataset.deleteAsset));
  });
}
function renamePersonObject(resource, objectId) { showModal("重命名", '<label>名称<input name="name" required maxlength="256" /></label>', async (form) => { await api(`/console/api/${resource}/${encodeURIComponent(objectId)}`, { method: "PATCH", body: JSON.stringify({ name: new FormData(form).get("name") }) }); closeModal(); await renderConsolePeople(); }, "保存"); }
function deletePersonObject(resource, objectId) { showConfirmModal("删除素材", "删除后将无法继续使用该人物组或素材。", async () => { await api(`/console/api/${resource}/${encodeURIComponent(objectId)}`, { method: "DELETE" }); closeModal(); await renderConsolePeople(); }); }

document.addEventListener("click", (event) => {
  const b = event.target.closest?.("[data-resolve-submission]");
  if (!b) return;
  showModal("处理提交结果不明的任务", '<p>请先核实上游实际受理情况。关联任务后继续原渠道查询；确认未受理可关闭并释放冻结。</p><label>处理方式<select name="resolution"><option value="attach">关联已受理任务</option><option value="close">确认未受理并关闭</option></select></label><label>上游任务 ID<input name="upstreamTaskId" /></label><label>核实记录<textarea name="note" required maxlength="2000"></textarea></label>', async (form) => {
    const data = new FormData(form);
    const upstreamTaskId = data.get("resolution") === "attach" ? String(data.get("upstreamTaskId") || "").trim() : null;
    if (upstreamTaskId === "") throw new Error("请填写上游任务 ID。");
    await api(`/admin/api/tasks/${encodeURIComponent(b.dataset.resolveSubmission)}/resolve-submission`, { method: "POST", body: JSON.stringify({ upstreamTaskId, note: data.get("note") }) }); closeModal(); await render();
  }, "提交核实结果");
});
