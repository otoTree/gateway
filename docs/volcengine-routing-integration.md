# 火山真人认证、Seedance 与模型主备路由

## 联调状态

**两项 Redis 预算恢复缺陷及真实联调发现的素材 worker 竞争已修复。AIGC 图片/视频入库、Seedance 2.5 库内引用生成、真实 token 计费和 Redis 重启幂等已真实验收。** 修复保留持久化 Redis 账本，新增预算流水、资金与预算原子结算、结算凭证及后台同步恢复；详见 [闭环审计报告](./closure-audit-2026-10-17.md)。以下功能说明不代表全部功能均已真实验收。

已实现后台配置、托管 API、客户工作台、渠道主备执行、实际渠道计费、通知和对账。自动化测试使用本地模拟上游、PGlite（PostgreSQL 引擎）及真实 Redis。AK/SK 固定签名向量已与官方 `volcengine` Python SDK 1.0.229 对照。

本轮使用独立的测试账号及项目，完成含人物的 AIGC 图片/视频素材处理和两条视频生成；H5/LivenessFace 按用户要求未测试。公网视频通知、浏览器操作、生产 PostgreSQL 和其他模型版本/参数组合仍未真实验收。补齐渠道模型独立定价、预扣归属和保存刷新修复后，最新自动化回归为 24 个文件、228 项通过；新增分档与路由使用模拟上游验证。

## 升级

备份数据库后执行 `npm run db:migrate`，或按现有部署方式启用 `AUTO_MIGRATE`。新增迁移：

- `0017`：媒体多渠道、优先级、渠道售价、任务路由快照和客户隔离的认证/素材实体。
- `0018`：持久化人物素材准备阶段。
- `0020`：将平台默认价格转换为渠道模型独立价格，并将每秒预扣迁入价格规则；历史任务快照不重算。
- `0019`：为旧任务冻结升级时所属渠道的查询协议、模型、项目和现有价格快照，并补齐已有冻结任务的预算记录；不保存渠道密钥。升级前已被修改的历史映射无法还原。

旧平台模型 ID 和 API Token 的模型授权继续使用；旧平台价格按上述迁移复制为渠道模型价格，金额保持原值。已有渠道按创建时间和 ID 初始化优先级。JSON 导入保留多个媒体渠道、渠道定价、素材库及认证实体；请保持原有 `TOKEN_PEPPER`，否则已加密的渠道凭据和会话无法解密。

本次预算修复无额外数据库迁移。保留 Redis 数据、命名空间与 AOF 配置；旧预占从兼容键惰性接入持久预算流水。终态资金与预算一次 Lua 提交，任务及用量通过持久标记恢复同步。原流水保持不变，新扣款同时释放原冻结，不再另记余量释放。不可清空预算流水、结算凭证及待同步标记；权威预算记录完全缺失时平台拒绝继续结算与预算操作，需核对恢复。

## 后台配置顺序

1. 创建**控制面渠道**：认证方式 AK/SK；Base URL 为 `https://ark.cn-beijing.volcengineapi.com/`；service 为 `ark`，region 为 `cn-beijing`，Version 为 `2024-01-01`。配置真实上游账号标识和项目，填写具有该项目权限的 AK/SK。控制面只能调用允许的素材/认证 Action。
2. 创建**推理面渠道**：认证方式 Bearer；Base URL 为 `https://ark.cn-beijing.volces.com/api/v3`；配置 API Key。上游账号标识与项目必须和所绑定控制面素材库一致。两个 Provider 可以使用不同密钥；账号标识应使用同一火山账号的稳定标识，不能随意给相同账号取两个名字。
3. 创建素材库：平台 `projectKey` 用于客户授权和 API 的 `project_name`；`upstreamProjectName` 是火山项目名。绑定控制面渠道，等待库准备就绪。
4. 创建平台视频模型，在「主备渠道设置」选择 `volcengine-seedance` 策略、上游模型 ID、版本（2.0/2.0-fast/2.0-mini/2.5）和素材库。官方策略自动配置创建、查询、状态和用量映射。然后进入「模型定价」，为每个渠道模型配置售价、分档及预扣。
5. 为客户的 Token 开启 `video:generate`、`tasks:read`，涉及认证/私域素材时还需 `assets:access` 及素材库授权。客户工作台使用所属客户的登录权限。

真实联调也验证了官方 `GetApiKey` 可将 AK/SK 换取指定模型的临时 Bearer（资源类型 `presetendpoint`）。这是本轮联调工具的取密钥方式，平台尚未提供 AK/SK 自动签发和续期推理密钥；生产渠道仍需维护有效 Bearer。该 Action 不开放给公共素材 RPC。

智能时长 `duration=-1` 按具体版本上限冻结：2.0 系列 15 秒，2.5 为 30 秒。实际可用模型 ID 以当前火山账号开放情况为准。分辨率、参考数量、首尾帧、音频参考、2.5 编辑/延长、draft 和过期参数按版本校验；参考视频自身时长等需要媒体解码的信息仍由上游校验。

## 多渠道与售价

文本、图片、视频都用一个平台模型 ID 绑定多条渠道。每条记录包含上游模型 ID、协议策略、参数/报文/查询映射、素材库及价格。管理员应只把相同底层模型配置为一个平台模型的主备渠道。

顺序为优先级升序，同值按创建时间、ID 排序；停用渠道不参与选择。后台上移/下移后调用原子排序接口：

```http
PUT /admin/api/models/{modelKey}/channels/order
Content-Type: application/json

{"adapterKeys":["主渠道的adapterKey","备用渠道的adapterKey"]}
```

必须包含该模型全部渠道，不能重复。新增、编辑、删除分别为同路径集合的 POST，以及 `/{adapterKey}` 的 PATCH、DELETE。完整配置通过模型目录读取。

新增图片/视频渠道模型时可以填写新平台 ID，也可选择已有同类型平台 ID；选择已有 ID 时仅追加渠道，不覆盖平台模型的名称、启停状态或其他渠道价格。已有渠道可以在模型配置或「主备渠道设置」中更换平台 ID。API 示例：

```http
PATCH /admin/api/models/source-id/channels/route-key
Content-Type: application/json

{"platformModelKey":"target-id"}
```

目标平台模型必须已存在且类型相同。渠道标识、上游模型和渠道价格（含分档、预扣）保留，价格归属在事务内更新到目标 ID；迁入渠道默认追加到目标路由末尾，管理员可在目标模型上移/下移调整主备。停用渠道仍属于平台模型，不触发空模型清理。未完成任务或未结算冻结会阻止该渠道迁移、删除，历史任务的模型与路由/价格快照不重写。

最后一条渠道迁出或删除时，在同一事务内自动删除来源平台模型、清理遗留价格及 API Token 对原 ID 的授权，并发送配置失效事件。目标 ID 的授权不自动授予；仍需按原有模型权限规则授权。平台 ID 删除后可以重新创建；旧授权不会恢复。后台允许移除全部渠道，最后一条删除后不再向已删除的模型提交排序。本次关联功能无需额外数据库迁移，不改动持久化 Redis 财务账本。

2026-10-17 本次关联与自动清理回归：类型检查、构建和管理端 JavaScript 语法检查通过；限制为两个测试 worker 后，24 个测试文件、242 项通过，1 项原有本机 Redis 重启测试因缺少 `redis-server` 可执行文件跳过。新增事务回滚、反向并发迁移、缓存权限失效在隔离 PostgreSQL 16 与开启 AOF 的 Redis 7 上通过；媒体路由及预算回归使用该隔离 Redis 账本。未重启或修改业务服务数据。

渠道模型是唯一计价对象：价格记录通过 `modelAdapterKey` 绑定具体渠道模型。平台模型只聚合路由和价格选项，不维护独立默认价格，也不为未定价渠道兜底。客户目录的 `pricing_options` 展示可用渠道模型的价格；任务的 `actual_model`、`pricing` 和 `usage.captured_credits` 展示实际采用的渠道模型、当时价格及实扣积分。新增渠道需在「模型定价」中配置价格后才能参与付费请求。

视频可以按秒、按次或按实际输出 token 收费。每个渠道模型的售价、最低收费、分档和每秒预扣统一在「模型定价」维护，渠道页只维护连接、鉴权、协议、能力和主备顺序。token 模型的每秒预扣保存在价格记录的 `metadata.videoReserveCreditsPerSecond`，随价格快照冻结；不从客户请求读取。非官方通用协议仍需在渠道的 `responseMapping.usageOutputTokensPath` 配置真实用量映射，火山官方策略默认读取 `$.usage.completion_tokens`。

```json
{
  "model": "public-seedance",
  "modelAdapterKey": "route_example",
  "capability": "video",
  "pricingMode": "token",
  "outputCreditsPerMillionTokens": 70,
  "metadata": { "videoReserveCreditsPerSecond": 0.8 }
}
```

升级时执行 `0020_channel_model_pricing`：把原平台默认价复制到没有独立价格的渠道模型，保留已有独立价格；原默认价转为停用历史记录。旧 `parameterSchema.reserveCreditsPerSecond` 移入对应价格的 metadata 后从渠道配置移除。历史任务的价格及路由快照保持原值。内存快照与 JSON 导入同样把旧默认规则展开为渠道模型价格。执行和结算仅使用渠道模型价格及其快照。

预扣可结合定价中的规格倍率；切换至更贵渠道时原子补足积分和日/月预算，余额或预算不足立即停止。切换至更便宜渠道保留原冻结额，终态统一释放余量。实际费用超过预扣仍按实扣款，可形成欠费；预付费客户补足后才能继续提交付费任务。火山 `completion_tokens` 不与 `total_tokens` 相加。缺少真实用量保留冻结并查询原渠道，不估算或按零结算。

### 按参考视频自动选择 token 售价

积分按本项目确定的 **1 积分 = 1 元人民币** 定价；充值仍直接录入积分。按火山原价售卖时，人民币报价可以原数填入积分单价，客户倍率仍按现有规则生效。

在「模型定价 → 编辑视频定价」中选择 token 计费，开启「按参考视频区分 token 售价」，为每个已确认报价的分辨率填写无视频、有视频两档。Seedance 2.5 的 480P 报价（本轮用户提供的控制台截图）分别为 **70、42 积分/百万 token**；2.0 的同规格为 46、28，不能混用版本，也不能把 480P 报价套用到其他分辨率。上游实际账单可能受账号折扣影响。

在「模型定价」新增时选择具体渠道模型；编辑时该绑定不可变。切换现有视频渠道模型到输出 token 时，同时填写「模型预扣」的每秒预扣积分。售价、分档和预扣保存在同一条价格记录中；校验失败保持原记录，弹窗保留填写内容并提示原因。无需先进入渠道设置修改预扣金额。

通过 `/admin/api/pricing-rules` 创建或修改规则时，在已有 `metadata` 中配置：

```json
{
  "model": "public-seedance",
  "modelAdapterKey": "route_example",
  "capability": "video",
  "pricingMode": "token",
  "outputCreditsPerMillionTokens": 70,
  "metadata": {
    "videoReserveCreditsPerSecond": 0.8,
    "videoTokenPricing": {
      "480p": { "withoutVideoInput": 70, "withVideoInput": 42 }
    }
  }
}
```

该片段是定价字段示例；创建规则还需提供原有的模型等必填字段，模型价格中须配置每秒预扣价。分档与预扣保存在渠道模型的定价 metadata 中，快照和 JSON 导入导出均保留。升级需完成上述 `0020` 迁移。

判定读取平台实际提交的 `content`：存在带非空 URL 的 `type: "video_url"` 即属于有视频输入，公网 URL 与已通过归属/状态校验的 `asset://` 视频相同。纯文本、图片、首尾帧和音频参考归入无视频输入；不根据文件后缀、提示词文字或客户自行提交的价格/分档标记推断。原有素材授权与能力校验仍先执行，非法视频素材不能因选择较低单价而绕过校验。

官方 Seedance 渠道按最终提交报文选择档位，选择结果包含分辨率、是否含视频和输出 token 单价，保存到任务价格快照 `metadata.videoTokenPricingSelection`；渠道切换使用实际渠道的分档价格。受理后的价格修改不影响该任务，终态仍用快照单价乘真实用量，最低收费与客户倍率继续生效。预扣仍按秒计算，不使用预计 token 替代真实结算。

开启分档后，未配置的分辨率在提交前被拒绝，不回退到统一单价。官方策略未传分辨率时沿用模型默认 720P，因此只配置 480P 时必须在生成请求中明确传 `resolution: "480p"`。`draft_task` 可能隐藏原请求中的视频引用，启用分档时暂不接受此类输入，避免猜测档位。未开启分档的旧规则和历史任务继续使用原单价。

客户模型目录 `pricing.video_token_pricing`/`pricing_options` 展示各档价格，并应用客户倍率；平台任务响应及客户工作台详情显示选定单价和分档结果。原有上游透传查询响应保持兼容。

## 故障转移边界

每次尝试从原请求构造渠道报文，每条渠道最多尝试一次。协议、参数、定价或素材访问不兼容的渠道跳过。连接建立前的明确错误、明确限流和可重试服务拒绝可以切换；参数/审核拒绝不能切换。文本输出流式内容后停止切换。

图片和视频取得上游任务 ID 后固定原渠道查询。同步图片先返回的平台任务 ID 不代表上游已受理，后台执行器同样可以在明确拒绝时切换。取得图片结果后，只恢复存储和结算。

发出请求后超时、断连、无法读取响应或成功响应缺少任务 ID/结果，任务进入 `submission_unknown`，保留冻结且不自动重提。错误返回平台任务 ID 和查询地址。管理员先核实上游，在任务详情关联已受理的上游任务，或记录核实依据后关闭并释放冻结；存在待对账账本时必须先完成账本恢复。

所有尝试共用一个平台任务、请求日志和预占链路；任务内部保存尝试、失败原因、最终协议/模型/项目/售价快照。密钥轮换生效，未完成或未结算任务禁止改绑其他上游账号。

## 真人认证与人物素材 API

以下请求均使用平台 Bearer Token，并要求 `assets:access` 和对应素材库授权。

创建会话：

```http
POST /v1/visual-validation/sessions
Content-Type: application/json

{"project_name":"people","end_user_id":"your-user-123"}
```

返回平台 `id`、`h5_link`、状态和过期时间。链接有效 30 分钟；只向对应终端用户展示。完成 H5 后调用：

```http
GET  /v1/visual-validation/sessions/{id}
POST /v1/visual-validation/sessions/{id}/confirm
```

平台使用保存并加密的 BytedToken 服务端确认，成功时返回 `personGroupId`。`GET /visual-validation/callback` 是 H5 浏览器跳转入口，一次性 state 和保存的 token 绑定；浏览器的 resultCode 不能直接确认身份。失败/过期重新创建会话，重复回调幂等。

| 操作 | 接口 |
| --- | --- |
| 列出所属人物组 | `GET /v1/person-groups` |
| 列出人物素材 | `GET /v1/person-groups/{id}/assets` |
| 上传 URL 素材 | `POST /v1/person-groups/{id}/assets`，JSON 为 `{"url":"https://…","asset_type":"Image","name":"人物正面"}` |
| 刷新状态 | `GET /v1/assets/{id}` |
| 修改名称 | `PATCH /v1/assets/{id}` 或 `/v1/person-groups/{id}`，JSON 为 `{"name":"新名称"}` |
| 删除 | `DELETE /v1/assets/{id}` 或 `/v1/person-groups/{id}` |

`asset_type` 可为 Image、Video、Audio。素材为 Active 后才能推理；Failed 显示上游原因。人物组为 LivenessFace；普通非真人参考素材使用 AIGC。平台自动入库使用的共享 AIGC 组由管理员管理，客户不能修改或删除整个共享组。

也可在生成请求中指定人物组，平台自动入库并等待素材 Active：

```json
{
  "model": "your-platform-seedance-model",
  "duration": -1,
  "content": [
    { "type": "text", "text": "图片1中的人物在花园中散步" },
    {
      "type": "image_url",
      "image_url": { "url": "https://cdn.example/person.png" },
      "role": "reference_image",
      "person_group_id": "person_…"
    }
  ]
}
```

顶层 `person_group_id` 可作为默认人物；多人物分别在 content 项指定。平台字段提交上游前移除。同一 URL 在不同客户、账号/项目、人物组或模态下不会误复用。已有 `asset://` 必须在平台有所属记录，归属、库、账号、项目、类型和状态都经过校验；携带私域素材只能切换至可访问同一素材的渠道。

客户工作台的「真人认证」提供创建 H5、确认、人物组、URL 上传、状态刷新、重命名和删除。`/console/api/…` 提供对应登录态接口。

根路径 RPC 兼容入口只允许白名单素材/认证 Action。列表基于当前客户托管记录过滤，对象操作先查归属；不会返回整个上游项目的其他客户素材。该入口的托管对象结果可能与官方原始 JSON 不同，推荐新接入使用上面的 `/v1` 接口。

## 通知、对账与结果保留

Seedance 创建时平台生成独立的 `POST /callbacks/video/{id}/{token}` 通知地址；通知先持久化，再查询任务原渠道确认终态。其 token 与 H5 state 独立，通知 body 不能直接扣款或退款。30 秒受控后台对账只查询已受理/待结算任务，不重新生成。任务排队、运行、成功、失败、过期及取消均有归一化处理；取消按失败终态释放冻结，原始响应保留原状态。

视频与尾帧输出使用上游链接，标注有效期。火山链接约 24 小时有效，2.5 还有限制下载次数（官方当前为 100 次）；不提供长期视频存储承诺。缺用量、未知提交和无法查询的任务需管理员跟进。

## 验证与真实账号验收

```sh
npm run typecheck
npm run build
TEST_REDIS_URL=redis://127.0.0.1:6379 npx vitest run --maxWorkers=2
TEST_MEDIA_REDIS_URL=redis://127.0.0.1:6379 npx vitest run tests/media-routing.test.ts --maxWorkers=1
```

真实账号验收依次检查：AK 项目权限与 QPS → H5 成功/失败/过期 → 认证组与素材 Active → 文生/首尾帧/多模态参考 → 各模型版本的智能时长和 token usage → 2.5 编辑/延长 → 通知和无主动查询结算。使用专门测试客户和明确同意的人物素材，核对上游任务、平台任务、冻结、实扣和原渠道查询。

官方依据见 [文档分析](./volcengine-real-person-seedance-analysis.md)；上线前应按当时账号开放的模型能力再次联调。
