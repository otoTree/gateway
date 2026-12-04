# tokenhub

tokenhub 是统一的企业 API 服务平台，提供客户账号、API 密钥、权限、用量与计费管理。生产环境使用 PostgreSQL + Drizzle ORM 持久化业务和财务数据，Redis 负责实时余额、跨实例限流、并发租约、热点缓存、Token 预算和用量批量落库。

## 本地启动

```bash
npm install
docker run -d --name public-model-gateway-redis -p 127.0.0.1:6379:6379 redis:7.4-bookworm
npm run dev
```

默认地址：

- 平台入口：`http://localhost:4300/admin/`
- Health：`http://localhost:4300/health`

首次启动会 bootstrap 一个管理员：

- Email：`admin@example.com`
- Password：`ChangeMe123!`

本地开发默认使用 PGlite 数据库 `data/gateway-db`，无需先安装 PostgreSQL，但需要可访问的 Redis；`NODE_ENV=production` 时会同时强制要求 PostgreSQL 和 Redis URL。开放 API Token 不会自动创建；管理员或客户登录后在页面里创建，Token 原文只在创建或轮换时返回一次。

系统不会预置供应商、模型或客户数据。首次登录后，管理员需要在 `模型` 页面创建真实直连配置，或使用页面上的 `Codex` / `Claude` 预设按钮创建直连供应商和文本模型。

## 生产启动

将 `.env.compose.example` 复制为 `.env` 并填写部署凭据。若使用正式域名，在 `.env` 中设置 `PUBLIC_BASE_URL`。配置项见 [Docker 部署文档](./DOCKER.md)。

```bash
chmod 600 .env
docker compose config --quiet
docker compose up -d --build
```

启动后检查：

```bash
docker compose ps
docker compose logs -f gateway
curl http://localhost:4300/health
```

生产环境首次启动管理员为 `admin@example.com`，初始密码由部署环境的 `BOOTSTRAP_ADMIN_PASSWORD` 提供。首次登录后应在后台修改密码。

Compose 默认把数据保存到 `docker-compose.yml` 同级的 `postgres-data/` 和 `redis-data/`。重新构建或删除容器不会清空数据库、Redis 预算计数器或尚未批量落库的用量增量。完整部署、升级与备份说明见 [`DOCKER.md`](./DOCKER.md)。

供应商接入、模型路由、供应商评估、成本管理及 Token/图片/视频混合计费方案见 [`MODEL_PROVIDER_MANAGEMENT_PLAN.md`](./MODEL_PROVIDER_MANAGEMENT_PLAN.md)。

## PostgreSQL 与 Redis 分工

- PostgreSQL 的 `credit_ledger` 是永久财务日志和灾难恢复依据，`credit_accounts` 是最多延迟约 2 秒的余额快照。
- Redis 使用 10^-9 积分整数保存实时余额、冻结额、可用额和账户版本，并保存分布式 RPM、并发租约、模型目录缓存、异步任务热索引、日/月 Token 预算及短暂用量增量。
- 文本、图片和视频创建请求始终由服务直接请求上游，不进入 Redis 队列。
- 已受理媒体任务由受控后台对账补齐终态和结算；GPT Image 2 与火山方舟 Seedream 同步图像渠道由后台 worker 执行，并将结果写回平台 taskId。后台不会重新生成已受理任务。
- `BILLING_ENGINE=redis` 时，付费操作先写 PostgreSQL `pending` 账本，再由 Redis Lua 原子结算，对账器每 250ms 批量持久化快照和月度汇总。
- Redis 预算流水持久保存每次预占的金额、原始周期与终态，兼容计数键缺失可原子重建。提交冻结、渠道差额调整、终态扣款或释放均与 Token 预算在同一 Lua 操作内更新；终态凭证与待同步标记支持任务、请求费用和幂等用量的后台恢复。旧的部分结算保留原流水并恢复剩余步骤。
- 预算流水、结算凭证及待同步标记属于持久账本，不可当作缓存清理；本次不自动归档这些记录。权威预算记录完全缺失时保留冻结并拒绝该 Token 的预算操作，需核对恢复。具体升级与验证范围见 [闭环审计报告](./docs/closure-audit-2026-10-17.md)。
- Redis 暂时不可用或账本积压超过阈值时，付费请求在调用上游前返回 `503 billing_unavailable`，不会自动回退 PostgreSQL。

## 失败记录与排查

素材转换、图片/视频生成和文本请求的失败明细保存在数据库的 `failure_records` 字段中，后台请求详情、任务详情可以查看。记录包括失败阶段、来源（上游、传输或平台）、原始错误码和原因、上游 HTTP 状态、请求 ID、素材 ID，以及脱敏后的上游响应。HTTP 200 中的业务失败也会记录；重试或切换渠道成功后，已有失败记录仍保留。没有取得上游响应时会明确标注，密钥、签名 URL 参数和媒体数据不会写入失败明细。

失败素材不会作为可复用缓存，重新提交时创建新的转换记录，原失败记录保留。升级时执行 `npm run db:migrate`（或启用 `AUTO_MIGRATE`）应用 `0015`、`0016` 迁移。新增明细从升级后开始记录，历史缺失的上游响应无法补回。

## 从旧 JSON 版本迁移

先备份旧文件并配置目标 `DATABASE_URL` 与旧版本使用的同一个 `TOKEN_PEPPER`：

```bash
npm run db:import-json -- --file data/gateway-store.json --dry-run
npm run db:import-json -- --file data/gateway-store.json
```

目标数据库非空时导入器会拒绝执行。确认已完成数据库备份后，才可增加 `--force` 进行事务化替换。导入器不会覆盖源 JSON，也不会输出渠道密钥；历史孤儿记录会明确报告。

## 使用流程

1. 管理员登录平台。
2. 在 `客户` 页面创建客户、唯一登录账号和初始余额。
3. 按需要创建计费分组，并为客户绑定折扣或加价倍率。
4. 在 `文本渠道` 批量创建文本模型，或在 `模型` 页面创建腾讯 VOD 图片模型、通用视频模型和阿里云 Yike 视频模型。
5. 在 `定价` 页面为模型配置积分规则。
6. 如需素材服务，在 `素材库` 页面创建唯一平台 ProjectName，并绑定渠道与上游 ProjectName。
7. 客户登录同一个入口，进入自己的控制台。
8. 客户或管理员创建 API Token，并配置模型与素材库范围。
9. 客户用 `sk-gw-*` Token 调用模型或素材库开放 API。

## 已实现

- 管理员/客户登录、HttpOnly session cookie、退出登录。
- `super_admin`、`ops_admin`、`account_admin` 角色。
- 管理员创建客户、平台管理员、渠道、平台模型和 API 密钥。
- 每个客户仅有一个网页登录账号；客户内部调用权限不拆分成员账号，而由 API 密钥的模型范围、预算、限流和 IP 白名单控制。
- 客户详情支持创建、编辑、启停唯一登录账号并重置密码；密码重置后该账号已有网页登录会话立即失效。
- 客户余额支持后台充值和扣款；预付费扣款不会侵占请求冻结积分，可精确扣到可用余额为零。
- 客户计费分组支持统一倍率、启停和删除保护，倍率同时作用于模型价格、请求预估、Token 预算、冻结和最终扣费。
- 请求日志和任务保存当次计费分组与倍率快照，分组修改不会改变正在处理的请求。
- 渠道密钥由管理员在后台配置，可随时修改，不依赖环境变量切换。
- 平台模型 ID 全局唯一。文本、图片、视频都可绑定多个渠道和上游模型 ID，按明确优先级选择主备；可为每条渠道配置专属售价。
- 新增渠道模型可选已有的同类型平台模型 ID，已有渠道也可更换所属 ID；售价、分档和预扣随渠道迁移。最后一条渠道迁出或删除时自动删除空平台 ID，并移除密钥对该 ID 的授权。迁移渠道有未完成任务或未结算冻结时会被拒绝。
- 路由按优先级、创建时间和 ID 稳定排序，停用渠道不参与。明确未连接或可重试拒绝时切换，每条渠道最多一次；文本开始流式输出、媒体取得上游任务 ID 后固定原渠道。未知提交保留冻结，切换更贵渠道先原子补足额度和预算。
- 在「文本渠道 → 文本模型与自动路由 → 管理路由」管理各渠道的上游模型、协议和启停状态；在多个渠道批量挂载同一平台文本模型 ID 也会追加路由。不同协议不做转换，按请求路径选择对应路由。
- 文本、图片和视频模型支持删除，同时清理渠道、定价和密钥中的模型授权，保留历史任务、请求与账本。有未完成任务或未结算冻结金额时拒绝删除。升级时执行 `npm run db:migrate`（或启用 `AUTO_MIGRATE`）应用 `0014` 迁移。
- 客户登录后查看自己的 account、余额、请求、任务，并创建自己的 API token。
- Token 只存 HMAC hash，原文只出现一次。
- `/v1/models`，按 token adapter/capability 权限过滤。
- 文本模型支持官方路径透传，包括 `/v1/chat/completions`、`/v1/responses`、`/v1/messages` 和渠道兼容路径。
- `POST /v1/images/generations` 统一承载文生图和参考图生图；客户通过 `reference_images` 传 URL 数组，平台按图片渠道映射为对应上游字段，不使用 `/images/edits`。
- 通用 Bearer 图片渠道可将参考图 URL 安全下载并转换为 Base64 Data URL 数组；Base URL、创建路径、查询路径和字段位置全部保存在渠道与模型配置中，不绑定固定域名。
- Tiptotip 生图渠道支持可替换 Base URL、Bearer API Key 和上游模型 ID，使用 JSON 生成接口传入 URL 参考图，支持多张 URL/Base64 结果并包装为平台异步任务。配置与调用说明见 [`docs/tiptotip-image-channel.md`](./docs/tiptotip-image-channel.md)。
- 火山方舟 Seedream 图片渠道支持可替换 Base URL、Bearer API Key 和上游模型 ID；平台把方舟同步 `data[].url` 响应包装为 `202 + taskId` 异步协议，并将 `reference_images` 映射为上游 `image` 字段。配置与调用说明见 [`docs/volcengine-seedream-channel.md`](./docs/volcengine-seedream-channel.md)。
- `POST /v1/videos/generations`，按视频模型配置的上游创建路径发起任务。
- `GET /v1/tasks/{taskId}` 按任务保存的原渠道和协议查询；通知和后台对账共用幂等结算。
- 阿里云 Yike 视频渠道使用可配置的 Base URL 和路径；平台将顶层 `model` 映射为上游 `Model`，其余业务字段按 RPC 参数转发，并使用渠道 AccessKey 做 ACS3 签名。`SubmitVideoGenerationJob`、`GetVideoGenerationJob` 与任务字段映射由适配器固定，避免渠道被误配为通用异步协议。
- 素材库作为独立资源管理，平台 ProjectName 唯一映射固定渠道与上游 ProjectName。
- 根路径素材 RPC 只开放白名单 Action，统一签名并执行客户归属检查和列表过滤；真人认证、人物组和素材提供托管 API 及客户工作台。
- API 密钥默认拥有全部当前及未来启用的素材库，也可切换为指定素材库；素材调用计入请求次数但不扣积分、不创建任务和账本。
- Redis Lua 原子保护余额冻结、扣费、释放和后台调整；所有金额按纳积分整数结算，同一幂等键永久只产生一条账本记录。
- PostgreSQL 账本保留 `pending / applied / ignored / failed` 状态、逐行余额与冻结快照、账户版本和全局序列，并由单主对账器批量更新账户快照与月度汇总。
- 管理端和客户侧账本接口使用服务端游标分页，默认 50 条、最大 100 条，不再加载全部历史流水或在前端倒推余额。
- Redis Lua 脚本提供跨实例 RPM、并发租约和 Token 日/月预算原子控制；渠道、模型、定价与视频任务使用可失效热点缓存。
- 用量先在 Redis 按 Token/时间桶聚合，再由多实例安全的 flush worker 批量写入 PostgreSQL；财务扣费不依赖该异步聚合。
- Token scope、模型白名单、能力白名单、RPM、并发、预算和 IP allowlist。
- 管理后台和客户控制台共用单页入口，并按资源拆分为单一职责视图。
- 新建和删除类操作使用模态框，不在页面里常驻大表单。
- 管理员和客户均可使用角色化帮助页，查看当前 Base URL、可用模型、文本/图片/视频请求示例、错误码和后台配置流程。

火山控制面 AK/SK、Seedance 策略、真人认证、主备配置和升级说明见 [接入指南](./docs/volcengine-routing-integration.md)。真实火山账号联调尚未完成。

## 示例

```bash
TOKEN="sk-gw-..."

curl http://localhost:4300/v1/models \
  -H "Authorization: Bearer $TOKEN"

curl http://localhost:4300/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4o-proxy",
    "messages": [{"role": "user", "content": "hello"}]
  }'

curl http://localhost:4300/v1/videos/generations \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "seedance-2-0-tezan",
    "content": [{"type": "text", "text": "一只金毛犬在麦田中奔跑"}],
    "resolution": "720p",
    "ratio": "16:9",
    "duration": 5
  }'

# 阿里云 Yike 模型使用平台统一视频入口；Input 可以直接传对象，平台会按上游 RPC 要求序列化。
curl http://localhost:4300/v1/videos/generations \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "yike-video-model",
    "JobType": "TextToVideo",
    "Input": {"Prompt": "一只金毛犬在金色麦田中奔跑，电影级运镜"},
    "Resolution": "720P",
    "AspectRatio": "16:9",
    "Duration": 5,
    "N": 1
  }'

curl http://localhost:4300/v1/tasks/UPSTREAM_TASK_ID \
  -H "Authorization: Bearer $TOKEN"

curl http://localhost:4300/v1/asset-libraries \
  -H "Authorization: Bearer $TOKEN"

curl --request POST \
  --url 'http://localhost:4300/?Action=ListAssets&Version=2024-01-01' \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "ProjectName": "platform-assets"
  }'
```

## 核心实现位置

- 文本供应商直连：`src/adapters/direct-text-provider.ts`
- 媒体供应商直连：`src/adapters/direct-media-provider.ts`
- 路径透传代理：`src/adapters/direct-provider-proxy.ts`
- 公开 API 编排：`src/services/gateway-service.ts`
- Token/权限：`src/services/auth-service.ts`
- 素材库权限：`src/services/asset-library-access.ts`
- 登录/session：`src/services/session-service.ts`
- 计费账本：`src/services/billing-service.ts`
- 数据库 schema：`src/db/schema.ts`
- PostgreSQL 仓储：`src/repositories/database-store.ts`
- 数据库迁移：`drizzle/`
- Redis 协调与缓存：`src/redis/redis-service.ts`
- Redis 用量落库：`src/redis/usage-flush-worker.ts`
- Redis 财务对账：`src/redis/billing-reconciliation-worker.ts`
- 旧 JSON 导入：`scripts/import-json-to-database.ts`

## 验证

```bash
npm run typecheck
npm test
TEST_REDIS_URL=redis://127.0.0.1:6379 npm run test:redis
npm run build
docker compose config --quiet
```

## VOD WAND-Vega

新增腾讯视频、素材和国内真人认证渠道，默认关闭，复用现有账户与计费。配置、API、恢复与上线门槛见 [VOD 接入手册](docs/vod-vega.md)，[OpenAPI](docs/vod-openapi.json) 和 [Node.js / TypeScript 示例](examples/vod/client.ts)。

## 长文本等待预算（2026-11-26）

文本透传默认总预算 30 分钟，渠道 `config.requestTimeoutMs` 可设置 1–1800000 毫秒；预算包含响应头及完整正文。文本专用 Undici Agent 交由总预算控制响应头／正文等待，保留连接安全与认证规则；视频默认等待仍为 120 秒。管理页渠道配置提供请求超时秒数。

请求并发租约为 31 分钟；PostgreSQL 和 Redis 两条文本失联账务恢复入口在 32 分钟后才回收，避免正在处理的大文本被当成遗失。最终输出与真实用量沿原结算流程落库，不因超时重发模型请求。可运行 `node --import tsx scripts/verify-long-text-timeout.ts` 完成免费本地 125 秒、完整大文本／用量／单次调用验证。

2026-11-26 已单独更新生产 `openai-sma` 的渠道预算为 30 分钟并经原配置事务／缓存 outbox 生效；本节源码修复仍需部署，不等于生产已完成 30 分钟完整链路验证。
