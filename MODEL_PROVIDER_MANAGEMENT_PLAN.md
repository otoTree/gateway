# TokenHub 模型供应商管理与计费方案

版本：1.0
适用范围：文本模型、图片模型、视频模型、素材库渠道，以及 PostgreSQL + Redis 计费架构。

## 1. 目标与边界

TokenHub 的核心对象是**平台模型**，不是供应商。客户只认识平台模型 ID，平台根据模型绑定的路由选择渠道、替换上游模型 ID、执行协议适配和计费。

供应商管理解决四件事：

1. 统一接入不同认证方式、路径和协议的上游渠道。
2. 记录每个供应商的成本、配额、质量和运行状态。
3. 在不改变客户请求协议的前提下完成路由、降级和故障隔离。
4. 将供应商成本与客户售价分离，支持文本 Token、图片张数、视频秒数及未来视频 Token 的组合计费。

本方案不要求供应商必须提供统一协议，也不要求签署合同才能录入系统。合同、采购单和商务附件属于可选的外部资料，平台至少要保存可审计的价格、配额、密钥和服务条款摘要。

## 2. 核心建模原则

### 2.1 平台模型是一等公民

当前项目已经具备以下结构：

- `gateway_models`：平台模型目录，`modelKey` 全局唯一。
- `model_adapters`：平台模型到某个 Provider 的协议和字段映射。
- `providers`：渠道地址、认证凭证、通用请求配置和渠道状态。
- `pricing_rules`：按平台模型和能力生效的客户计费规则。
- `api_tokens`：客户 API 密钥的模型、能力、预算和限流权限。

客户请求只使用 `gateway_models.modelKey`。`model_adapters.modelKey` 是上游模型 ID，只在请求转发时使用，不能作为客户权限、账单归属或日志主标识。

例如：

| 层级 | 示例 | 作用 |
|---|---|---|
| 平台模型 ID | `yike-wan2.7` | 客户请求、权限、定价、日志主键 |
| 上游模型 ID | `wan2.7` | 发给阿里云 Yike 的 `Model` |
| Provider | `aliyun-yike-shanghai` | Base URL、AK/SK、Region、配额 |
| Adapter | `yike-wan2.7-route-a` | 路径、Action、请求/响应映射 |

### 2.2 当前版本与扩展版本

文本模型已支持一个平台模型绑定多个 Adapter/渠道，每条 Adapter 保存自己的上游模型 ID、协议和启停状态。数据库仅对图片、视频模型保留单渠道约束，文本模型通过 `gateway_model_id` 索引查询多条映射。

文本请求按协议筛选候选路由，优先 `available`、其次 `degraded`，同状态在当前服务实例内轮询。连接失败、408、429 或 5xx 在输出响应前切换下一条路由，每条候选仅尝试一次；流式输出开始后不切换。不做跨协议转换。切换复用同一任务和冻结金额，任务和请求记录最终渠道。

后续可扩展路由权重、熔断、跨实例轮询和显式优先级，目前尚未实现这些策略。

不能把多个供应商直接复制成多个对外模型来代替路由，否则会导致客户权限、定价、历史账单和模型目录碎片化。

## 3. Provider 生命周期

### 3.1 状态定义

Provider 使用以下业务状态：

- `available`：凭证有效、健康检查通过，可以接收请求。
- `degraded`：可以继续使用，但近期错误率、延迟、配额或余额异常；新请求是否继续接收由路由策略决定。
- `disabled`：禁止新请求；已有异步任务仍可按原 Provider 查询，除非供应商明确不可查询。
- `archived`（建议后续增加）：不再出现在后台默认列表，只保留历史审计和账单关联。

`degraded` 不是失败状态。它用于流量治理，不能直接改写客户请求的响应结果。

### 3.2 创建流程

1. 录入供应商基本信息、服务类型、Region、Base URL 和认证方式。
2. 录入供应商服务能力和上游模型清单。
3. 创建或选择平台模型，并绑定 Adapter。
4. 配置供应商成本，不等同于客户售价。
5. 配置客户定价、权限和限流。
6. 执行凭证验证、签名验证、最小请求测试和响应字段测试。
7. 通过灰度额度后，将 Provider 状态改为 `available`。

供应商创建成功不代表模型自动可售。只有平台模型启用、Adapter 启用、Provider 可用、定价规则有效且 Token 有权限时，模型才出现在客户目录中。

### 3.3 修改与删除

- Base URL、Region、并发和公共 Header 可以修改，但必须写入审计日志。
- 已被任务或请求引用的 Provider 不物理删除，只能停用或归档。
- 修改认证凭证采用“新凭证验证通过后替换旧凭证”的双阶段流程。
- 修改上游模型 ID 不追溯历史任务；历史任务仍使用任务保存的 Provider、Adapter 和上游任务 ID。
- 删除模型会移除路由、定价和 Token 中的模型授权，保留历史调用和账本；未完成任务或仍有冻结金额时拒绝删除。

## 4. Provider 数据与安全设计

### 4.1 建议扩展的 Provider 字段

现有 `providers` 表已经有 `baseUrl`、`authMode`、`secretRef`、`commonHeaders`、`commonQuery`、`config` 和状态。建议在不破坏兼容性的前提下增加或标准化：

| 字段 | 说明 |
|---|---|
| `protocol` | `openai_chat`、`openai_responses`、`anthropic_messages`、`rpc`、`tc3`、`custom` |
| `service` | 供应商产品服务名，如 `yike`、`vod` |
| `region` | 区域标识，必须与 Base URL/签名区域一致 |
| `credentialVersion` | 凭证版本，支持轮换和回滚 |
| `quota` | RPM、并发、日额度、月额度、供应商余额检查方式 |
| `healthStatus` | 最近探活结果，不替代业务状态 |
| `lastHealthCheckAt` | 最近探活时间 |
| `lastSuccessAt` / `lastFailureAt` | 运行观测 |
| `failureCount` / `successCount` | 用于熔断统计 |
| `metadata` | 负责人、备注、区域、供应商标签，不放秘密 |

初期也可以把未稳定字段放在 `config JSONB`，但必须规定 JSON Schema 和版本号，避免后台任意写入不可解释的数据。

### 4.2 凭证规则

- 生产环境优先使用供应商 RAM 子用户、服务账号或最小权限凭证，不使用主账号 AK/SK。
- `AccessKey Secret`、Bearer Key、TC3 SecretKey 等继续使用现有 `secretRef` 加密机制保存。
- `TOKEN_PEPPER` 负责 Token/供应商秘密的加密或摘要派生；`SESSION_PEPPER` 只用于网页登录会话，不可混用。
- 明文凭证不得进入 PostgreSQL 普通配置、日志、请求正文、Redis 缓存、错误信息或前端接口。
- 后台编辑已有凭证时，空值表示保持原凭证；轮换接口只在创建成功响应中返回一次新凭证。
- 凭证验证应记录结果、时间和错误码，不记录凭证内容。
- 供应商权限至少包含对应模型调用、任务查询和必要的素材读写权限；不授予无关资源管理权限。

## 5. 模型与路由管理

### 5.1 Adapter 必须保存的内容

Adapter 是协议适配边界，至少包含：

- 上游创建路径、查询路径和 HTTP 方法。
- 平台模型字段到上游模型字段的覆盖规则。
- 请求字段透传规则和保留字段规则。
- 创建响应中的任务 ID 提取路径。
- 查询响应中的状态、错误和输出提取路径。
- 流式模式、请求体限制、供应商并发限制。
- 计费用量提取路径和缺失值策略。

文本模型优先采用官方协议路径透传，平台只替换模型 ID、认证和必要的安全头。图片和视频因为没有统一协议，使用独立 Adapter；例如 Yike 固定 Action 和任务字段，VOD 使用 TC3 签名。

### 5.2 路由选择规则

未来增强路由可按以下顺序决策（当前文本路由规则见 2.2）：

1. 平台模型是否启用、是否有有效定价、Token 是否有权限。
2. 过滤 Provider 停用、凭证失效、区域不匹配和超过并发/配额的路由。
3. 过滤熔断中的路由。
4. 按优先级选择；同优先级按权重或最小近期负载选择。
5. 记录最终 `providerId`、`adapterId`、路由版本和供应商模型 ID 快照。

异步任务创建后必须固定原路由，查询不能因为供应商暂时限流而切到另一家，否则上游任务 ID 可能不存在，容易重复生成或误结算。

图片和视频创建请求不做自动故障切换。文本切换只发生在响应输出前；网络中断不保证原上游未处理，因此上游支持幂等键时应使用幂等键。

## 6. 供应商评估体系

### 6.1 评分维度

每个候选 Provider 先试运行，再按 100 分制评估：

| 维度 | 权重 | 评估内容 |
|---|---:|---|
| 协议与适配完整度 | 15 | 创建、查询、流式、错误码、用量字段、幂等能力 |
| 质量与一致性 | 20 | 内容质量、模型稳定性、参数遵循、输出可用率 |
| 可用性与错误率 | 20 | 2xx 比例、5xx、429、任务丢失率、长时间处理中比例 |
| 延迟 | 15 | 创建 P50/P95、首字节、任务完成 P50/P95 |
| 产能与配额 | 10 | RPM、并发、日/月额度、突发承载、扩容周期 |
| 单位成本 | 10 | Token、秒、图片、请求的真实成本及退款规则 |
| 安全与合规 | 5 | 最小权限、区域、数据保留、密钥轮换、审计支持 |
| 运维与支持 | 5 | 状态页、工单响应、变更通知、故障恢复能力 |

建议准入门槛：总分不低于 75 分，质量与可用性单项不低于 70 分，安全项不得为 0 分。

### 6.2 试运行要求

正式接入前至少完成：

- 100 次文本请求或 30 个图片/视频任务的成功率测试。
- 正常参数、边界参数、错误参数、超时和限流测试。
- 任务查询重复调用测试，确认终态不会变化或重复扣费。
- 供应商 429、5xx、NotFound、空输出响应测试。
- 用量字段完整性测试，确认 Token、秒数、图片数能否可靠提取。
- 密钥轮换和权限撤销测试。

试运行结果保存为 Provider 评估记录，不直接写入客户账单。

## 7. 供应商成本管理

供应商成本必须独立于客户 `pricing_rules`。客户售价不能反推供应商成本，也不能把客户折扣直接应用到供应商成本。

建议新增 `provider_model_costs`：

| 字段 | 说明 |
|---|---|
| `providerId` / `adapterId` | 成本对应的渠道和路由 |
| `upstreamModelKey` | 上游模型 ID |
| `effectiveFrom` / `effectiveTo` | 成本生效区间 |
| `inputCostPerMillionTokens` | 输入 Token 成本 |
| `outputCostPerMillionTokens` | 输出 Token 成本 |
| `cachedInputCostPerMillionTokens` | 缓存输入成本 |
| `imageCostPerUnit` | 图片张数成本 |
| `durationCostPerSecond` | 视频秒成本 |
| `requestCost` | 固定请求成本 |
| `currency` | 成本币种 |
| `metadata` | 阶梯价、赠送额度、供应商账单编号 |
| `status` | 草稿、生效、停用 |

成本记录必须按生效时间版本化。价格变化创建新版本，不覆盖历史，确保后续能解释某一请求当时的毛利。

## 8. 客户计费模型

### 8.1 统一公式

平台内部以积分的十亿分之一整数（`nanos`）计算，禁止使用浮点数直接做财务比较。

客户原始费用记为 `rawCharge`，客户分组倍率记为 `groupMultiplier`：

```text
customerCharge = normalize(rawCharge * groupMultiplier)
```

供应商成本单独计算：

```text
providerCost = providerCostFormula(actualUsage)
grossMargin = customerCharge - providerCost
marginRate = grossMargin / customerCharge
```

客户分组倍率只影响客户收费，不影响供应商成本和平台毛利统计。请求、任务和账本都保存当时的 `billingGroupId` 与 `billingMultiplier` 快照。

### 8.2 文本 Token 计费

现有 `pricing_rules` 已支持输入、输出和缓存输入 Token 单价：

```text
rawCharge = max(
  minimumCredits,
  inputTokens / 1,000,000 * inputPrice
  + cachedInputTokens / 1,000,000 * cachedInputPrice
  + outputTokens / 1,000,000 * outputPrice
)
```

规则：

- 请求前使用 `max_tokens` 或配置的最小预估值冻结额度。
- 响应完成后优先使用供应商返回的 usage；没有 usage 时按明确配置的 `estimated` 策略处理。
- 供应商未返回输出 Token 时，不能默默按 0 计费，必须记录 `usageSource` 并执行该模型的缺失用量策略。
- 流式响应以最终完成事件为终点；客户端中断不得伪造成功用量。

### 8.3 图片计费

```text
rawCharge = baseCredits + outputImageCount * unitCredits * settingMultiplier
```

创建时按请求数量或模型最大输出数量预冻结；任务成功后按有效图片数量结算，差额释放。失败释放全部冻结。参考图数量是否计费必须在模型规则中明确，不能隐含在请求字段里。

### 8.4 视频秒计费

```text
rawCharge = baseCredits + billableSeconds * unitCredits * settingMultiplier
```

`billableSeconds` 的来源优先级：

1. 供应商返回的实际输出时长。
2. 平台请求中的有效 `duration`。
3. 模型配置的默认时长。

必须配置最小/最大时长、是否向上取整、是否按自然秒或计费秒计费。例如按 5 秒阶梯计费时，明确写成 `ceil(actualSeconds / 5) * 5`，不能由前端自行推算。

### 8.5 视频 Token 与秒数混合计费

后续视频模型可能同时产生 Prompt Token、参考素材 Token、输出 Token 和视频时长。建议不要继续扩展单一 `pricingMode` 枚举，而是引入结构化 `chargeComponents`：

```json
{
  "formula": "sum",
  "components": [
    { "type": "input_token", "pricePerMillion": 1.2, "path": "$.Usage.InputTokens" },
    { "type": "output_token", "pricePerMillion": 8.0, "path": "$.Usage.OutputTokens" },
    { "type": "duration_second", "pricePerUnit": 0.8, "path": "$.VideoGenerationJob.Duration" },
    { "type": "request", "pricePerUnit": 0.2 }
  ],
  "rounding": { "duration": "ceil", "token": "exact" },
  "minimumCredits": 1
}
```

支持三种组合方式：

- `sum`：Token、秒数、固定费用全部相加，适合供应商明确按多个维度收费。
- `max`：多个候选计费项取最大值，适合供应商按“Token 或时长”二选一计费。
- `exclusive`：根据响应或模型策略选择一个计费分支，必须记录选择原因。

视频预冻结必须覆盖最坏可收费额度：

```text
reserve = estimate(base + tokenUpperBound + durationUpperBound + imageUpperBound)
          * groupMultiplier
```

若供应商无法在创建前可靠给出输出 Token，使用模型配置的最大输出 Token 上限；没有上限时不得开启按输出 Token 收费，避免实际扣费超过预冻结。终态结算时按实际 usage 计算，低于冻结的部分写 `release`，高于冻结的部分只有在预付费账户再次冻结成功后才能 capture；不能事后把账户扣成负数。

### 8.6 异步任务计费状态机

```text
received
  -> reserve succeeded
  -> processing / request upstream
  -> provider task accepted
  -> user query
  -> completed: capture(actual) + release(difference)
  -> failed: release(all)
```

特殊规则：

- 已有上游任务 ID 时，查询遇到 `429`、`rate_limited`、`too many requests` 只记录最近一次限流原因，任务仍为 `processing`，不释放冻结。
- `NotFound`、明确失败状态、终态空输出按供应商适配器定义处理；通常标记失败并释放冻结。
- 平台不后台轮询、不排队；客户或管理员主动查询才触发上游查询。
- 首次进入成功或失败才写 `finishedAt`，重复查询不重复扣费、释放或延长耗时。

### 8.7 当前字段的兼容注意

当前代码的 `PricingRule` 仍使用 `pricingMode: token | unit`，并且数据库已有 `billingUnit: text_1k` 枚举。新增混合计费前，应先统一 `text_1k` 的语义：要么迁移为 Token 计费，要么明确规定它是每 1,000 Token 的单位计费，不能让它落入普通请求单位分支。

同样，供应商返回的 usage 字段不能直接复用客户请求字段。Adapter 应保存独立的用量映射和单位转换，例如把 `$.Usage.InputTokens` 映射为输入 Token，把 `$.VideoGenerationJob.Duration` 映射为秒，并记录转换版本。

## 9. 计费规则配置示例

### 文本模型

```json
{
  "pricingMode": "token",
  "inputCreditsPerMillionTokens": 2,
  "cachedInputCreditsPerMillionTokens": 0.5,
  "outputCreditsPerMillionTokens": 8,
  "minimumCredits": 0.001
}
```

### 视频秒计费

```json
{
  "pricingMode": "unit",
  "billingUnit": "second",
  "baseCredits": 1,
  "unitCredits": 0.8,
  "settingMultipliers": {
    "$.Resolution": { "720P": 1, "1080P": 1.8 }
  },
  "metadata": {
    "durationMin": 4,
    "durationMax": 15,
    "rounding": "ceil"
  }
}
```

### 视频 Token + 秒计费（目标结构）

```json
{
  "pricingMode": "hybrid",
  "chargeComponents": {
    "formula": "sum",
    "inputTokenPath": "$.Usage.InputTokens",
    "outputTokenPath": "$.Usage.OutputTokens",
    "durationPath": "$.VideoGenerationJob.Duration",
    "inputCreditsPerMillionTokens": 1.2,
    "outputCreditsPerMillionTokens": 8,
    "durationCreditsPerSecond": 0.8,
    "baseCredits": 1
  },
  "reservation": {
    "maxInputTokens": 2000,
    "maxOutputTokens": 10000,
    "maxDurationSeconds": 15
  }
}
```

当前代码的 `pricingMode` 数据库枚举只有 `token | unit`。落地混合计费时应新增 `hybrid`，或将 `pricingMode` 保持兼容并增加版本化 `chargeComponents`，同时升级 `BillingService.calculateCredits`，不要把混合公式塞进前端或供应商 Adapter 的任意 JSON 字段后静默解释。

## 10. 运营后台职责

### Provider 管理页

页面只负责渠道生命周期和健康状态：

- 基本信息：名称、标识、协议、服务、Region、Base URL。
- 凭证：创建、验证、轮换、停用，不展示旧密钥。
- 容量：RPM、并发、日/月配额、请求体上限。
- 健康：最近成功率、P50/P95、429 比例、5xx 比例、任务丢失率。
- 操作：测试连接、降级、停用、恢复、查看审计记录。

模型 ID、客户售价和客户权限不要放在 Provider 表单中，避免一个页面承担多个职责。

### 模型与路由页

- 平台模型 ID 全局唯一且创建后不可修改。
- 展示名、能力、启停、上游模型 ID、创建/查询路径和映射规则分组展示。
- 阶段二显示同一模型的多条 Provider 路由、优先级、权重和熔断状态。
- 修改路由只影响新请求；已有任务显示原路由快照。

### 定价页

按平台模型分组，分为供应商成本和客户售价两个视图：

- 客户售价：Token、图片、秒、分钟、请求、混合公式。
- 供应商成本：同样的用量维度，但关联 Provider/上游模型和生效时间。
- 客户分组倍率：只在最终客户费用上生效。
- 预估/实际：显示预冻结上限、实际结算、释放差额和用量来源。

后台禁止直接编辑已生效规则的历史含义。改价应停用旧规则并新建版本。

## 11. 监控、告警与审计

### Provider 指标

- 请求量、成功率、失败率、429 率、5xx 率。
- 创建延迟、首字节延迟、任务完成耗时 P50/P95/P99。
- 处理中超时比例、NotFound 比例、空输出比例。
- 供应商成本、客户收入、毛利和按模型/客户分组的异常变化。
- 凭证验证失败、签名失败、权限拒绝、配额不足。

### 告警建议

- 5 分钟错误率超过 5%：标记 `degraded`。
- 429 超过 10% 或连续 3 个窗口超过阈值：降低路由权重并通知运营。
- P95 延迟超过基线 2 倍：告警，不自动判定供应商失败。
- 任务超过模型最大耗时仍处理中：进入人工核查，不直接扣费。
- Provider 成本与客户收入偏差超过阈值：暂停新增流量，检查价格版本和倍率。
- 凭证即将过期或连续验证失败：通知负责人，禁止明文打印密钥。

所有 Provider、路由、成本、定价、凭证和状态操作写入审计事件：操作者、时间、资源、旧值摘要、新值摘要、原因和请求 ID。秘密字段只记录“已变更”，不记录值。

## 12. 权限模型

- `super_admin`：管理全部 Provider、路由、成本、定价、角色和审计策略。
- `ops_admin`：创建和维护客户、Provider、模型路由及健康操作；不能修改超级管理员和平台运营账号角色。
- `account_admin`：只看本客户的模型目录、请求、任务、余额和账单；只能管理本客户 API Token。

运营人员查看供应商凭证时只看到脱敏摘要；生产密钥轮换可以由具备专门权限的管理员执行，并需要二次确认和审计。

## 13. 分阶段开发计划

### Phase 1：供应商治理底座

- Provider 协议、区域、配额、健康状态和负责人字段标准化。
- Provider 凭证验证、轮换、停用、审计接口。
- 增加 Provider 成本表和生效版本。
- 后台分离 Provider、模型、定价三个职责页面。
- 保持当前一个平台模型一条 Adapter 路由。

### Phase 2：统一用量与混合计费

- 为 Adapter 增加 `usageMapping`：Token、图片数、时长、请求结果路径。
- `pricing_rules` 增加 `hybrid` 或版本化 `chargeComponents`。
- BillingService 支持 sum/max/exclusive、上限预冻结、实际结算和差额释放。
- 增加供应商成本结算和毛利报表。
- 为图片和视频任务补齐用量来源、预估值和实际值审计。

### Phase 3：多供应商路由

- 增加 `model_routes`，解除模型到 Adapter 的一对一限制。
- 实现优先级、权重、熔断、恢复探测和按区域路由。
- 创建请求幂等保护与“不确定是否已提交”的人工/自动处理流程。
- 查询任务固定原路由，禁止跨 Provider 猜测任务 ID。

### Phase 4：运营和财务闭环

- Provider 评分卡、试运行报告、成本趋势、毛利和预算报表。
- 供应商余额/配额预警。
- 客户分组价格策略、优惠有效期和毛利下限保护。
- 定价变更审批、双人复核和可回滚版本。

## 14. 验收标准

### 技术

- 任意 Provider 密钥在数据库、Redis、日志和前端响应中均不可见。
- 同一平台模型请求能稳定映射到指定上游模型和渠道。
- 文本路径透传不改变非模型字段；图片/视频 Adapter 能保存和解析创建、查询、错误和用量字段。
- 供应商限流查询不会把已存在的异步任务标记为失败或释放冻结。
- Provider 停用不会破坏历史任务审计；路由版本可追溯。

### 计费

- 预付费请求在上游调用前完成冻结；冻结失败不得调用供应商。
- 成功按实际 Token/图片/秒数 capture，差额 release；失败全额 release。
- 视频同时配置 Token 和秒数时，预冻结覆盖上限，最终账单与公式一致。
- 客户分组倍率只影响客户收费，不改变供应商成本。
- 重试、重复查询和重复回调不会产生重复账本记录。
- PostgreSQL 账本、Redis 实时余额和任务 billing 状态最终一致。

### 运营

- 可以看到每个 Provider 的可用性、延迟、限流、成本和毛利。
- 可以安全轮换凭证、停用渠道、恢复渠道并查看审计记录。
- 可以解释任意客户账单：平台模型、Provider、上游模型、定价版本、分组倍率、实际用量和账本流水完整关联。

## 15. 当前项目的直接落地建议

1. 保留现有 `gateway_models` 作为唯一对外模型目录，不让客户直接使用供应商模型 ID。
2. 先把 Provider 成本版本和 Adapter 用量映射补齐，再开发视频 Token/秒混合计费。
3. 将当前定价编辑器扩展为结构化“计费组件编辑器”，不要继续增加散落字段。
4. 为视频模型增加 `maxDuration`、`maxInputTokens`、`maxOutputTokens` 和“缺失用量策略”，确保预付费不会穿透。
5. 将 Provider 健康检查、429/5xx 统计和任务处理中超时纳入后台总览。
6. 多供应商路由在单路由成本和计费审计稳定后再上线，避免先引入复杂切换导致重复任务和财务差异。
