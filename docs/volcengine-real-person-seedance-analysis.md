# 火山方舟真人素材与 Seedance 完整接入分析

分析日期：2026-10-16。范围：官方文档核对、仓库现状、目标流程、设计建议及验收边界。本次只新增分析文档，不修改运行时代码，不调用认证或视频生成等真实业务接口。

## 1. 结论

项目已有 AK/SK 签名工具、素材库配置、URL 异步转资产、视频提交与查询、额度预占等基础。但现有实现还不能构成“真人认证 → 真人素材组 → 素材入库 → Seedance 使用 → 结果与费用结算”的完整闭环。

关键差异在于：现有资产转换按素材库创建一个 `AIGC` 组；官方真人流程要求认证成功后取得绑定单个真人的 `LivenessFace` 组。不能通过给现有转换器增加两个 Action 就完成接入。

建议保留已有通用视频协议和虚拟素材转换能力，新增火山控制面客户端、真人会话与人物素材领域模型、Seedance 专用适配策略。控制面使用 AK/SK，视频推理按接口文档使用 API Key，显式关联同一上游账号和项目。

“完整支持”应覆盖协议、平台托管流程、资产权限、模型参数、任务终态、计费及管理界面，不能仅以成功转发一次上游请求作为完成标准。

## 2. 依据与核实范围

| 编号 | 官方资料 | 本次核实内容 |
| --- | --- | --- |
| D1 | [Base URL 及鉴权](https://www.volcengine.com/docs/82379/1298459?lang=zh) | 控制面/数据面地址、鉴权方式、AK/SK 签名示例 |
| D2 | [CreateVisualValidateSession](https://www.volcengine.com/docs/82379/2333587?lang=zh) | 请求、响应、AK/SK 限制 |
| D3 | [GetVisualValidateResult](https://www.volcengine.com/docs/82379/2333588?lang=zh) | BytedToken 查询及 GroupId 返回 |
| D4 | [私域真人人像素材资产使用指南](https://www.volcengine.com/docs/82379/2333589?lang=zh) | 人物组、H5 跳转、素材管理、项目约束、配额 |
| D5 | [创建视频生成任务](https://www.volcengine.com/docs/82379/1520757?lang=zh) | 视频请求、模态、模型版本、异步回调、过期 |
| D6 | [查询视频生成任务](https://docs.volcengine.com/docs/ark/get-video-generation-task-api?lang=zh) | 查询地址、输出、用量、7 天记录、24 小时链接 |

以上旧文档地址目前会跳转到 `docs.volcengine.com/docs/ark/…`。截至分析日，D4/D5 已涵盖 Seedance 2.5，因此实现不能只固定旧版 2.0 的参数限制。

本次已阅读 D1–D6 正文；D4 中资产管理 API 的用途和流程已核对。各管理接口的完整字段、删除与共享授权细节、样片计费等，实施前还需逐份展开相应子文档。下文标记为“建议”的字段、状态、平台路径均为项目设计，不是上游协议。

## 3. 官方要求的业务链路

```mermaid
sequenceDiagram
    participant U as 终端用户
    participant G as 网关
    participant C as 方舟控制面 AK/SK
    participant H as 真人认证 H5
    participant V as 方舟视频 API Key
    U->>G: 创建真人认证会话
    G->>C: CreateVisualValidateSession
    C-->>G: BytedToken、H5Link
    G-->>U: 平台会话 ID、H5Link
    U->>H: 完成认证并点击完成
    H-->>G: 浏览器跳转 CallbackURL + 结果参数
    G->>C: GetVisualValidateResult（保存的 BytedToken）
    C-->>G: GroupId（LivenessFace）
    U->>G: 为该人物上传参考素材 URL
    G->>C: CreateAsset（GroupId、URL、AssetType）
    loop 素材预处理
        G->>C: GetAsset
        C-->>G: Processing / Active / Failed
    end
    U->>G: 选择 Active 素材发起视频
    G->>V: 创建任务（content 内 asset://…）
    V-->>G: 上游任务 ID
    G-->>U: 平台任务 ID
    U->>G: 查询任务
    G->>V: 查询任务
    V-->>G: 状态、输出、usage
    G->>G: 保存结果、幂等结算或释放额度
    G-->>U: 标准任务结果
```

视频 API 还支持服务端通知。它与 H5 浏览器跳转属于两条独立路径，不能共用同一回调处理逻辑。

### 3.1 控制面与推理面

| 用途 | 官方地址/协议 | 接入选择 |
| --- | --- | --- |
| 真人认证、素材管理 | `https://ark.cn-beijing.volcengineapi.com/`，POST RPC，`Action` + `Version` | AK/SK |
| 视频创建 | `POST https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks` | Bearer API Key |
| 视频查询 | `GET https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks/{id}` | Bearer API Key |

控制面参数：`service=ark`、`region=cn-beijing`、`Version=2024-01-01`。应对最终 URL、查询参数、请求头和最终序列化后的 body 签名，尤其要在平台替换 `ProjectName` 后签名。

D1 的一般数据面说明也介绍了 AccessKey 调用，并要求此时 `model` 使用 Endpoint ID；但 D5/D6 的接口鉴权段列明 API Key。因此本项目的默认官方视频接入应使用 API Key，不能假定控制面的 HMAC 请求可以原样用于所有数据面接口。若另行提供数据面 AK 模式，需要独立核对其调用契约。

### 3.2 创建与确认真人认证

创建请求：

```http
POST /?Action=CreateVisualValidateSession&Version=2024-01-01
```

```json
{
  "CallbackURL": "https://gateway.example.com/visual-validation/callback",
  "ProjectName": "default"
}
```

`CallbackURL` 必填，`ProjectName` 可选且默认 `default`。成功响应的 `Result` 包含 `BytedToken`、`H5Link`、`CallbackURL`，另有 `ResponseMetadata`。本接口仅支持 AK/SK。[D2]

用户完成 H5 并点击“完成”后，浏览器打开类似：

```text
<CallbackURL>?bytedToken=…&resultCode=10000&algorithmBaseRespCode=0&reqMeasureInfoValue=1&verify_type=real_time
```

注意大小写：跳转参数是 `bytedToken`，查询 API 的请求字段是 `BytedToken`。`resultCode=10000` 表示认证通过；浏览器参数只能触发后端确认，不能作为可信成功凭据。[D4]

确认请求：

```http
POST /?Action=GetVisualValidateResult&Version=2024-01-01
```

```json
{
  "BytedToken": "服务端保存的认证凭据",
  "ProjectName": "default"
}
```

成功响应 `Result.GroupId` 为本次认证产生的真人素材组 ID。本接口也仅支持 AK/SK。[D3]

运行约束：

- `BytedToken` 有效时间为 30 分钟；认证失败后原 H5 链接失效，需要创建新会话。
- 创建与查询必须保持相同上游账号和项目；会话创建时保存配置快照，不能查询时随渠道配置变化切换项目。
- 按指南要求，AK 所属账号需有对应项目的 `ArkFullAccess` 权限。
- `reqMeasureInfoValue` 为 0/1 的计费标识；文档目前说明限时免费，不能永久写死“认证免费”。
- 建议用不可猜测的会话标识和一次性 state 绑定回调；只用服务端保存的 token 查询。重复回调幂等处理，过期或 token 不匹配不能绑定人物组。
- H5Link 本身包含临时认证信息，应限定所属用户可见，并在日志中脱敏；正常托管 API 无需额外把 BytedToken 单独返回前端。

### 3.3 真人素材的结构和生命周期

官方真人组类型为 `LivenessFace`。一个组唯一绑定一个真人；同人不同妆造可复用该组，不必重复认证。组由认证流程产生，不能用现有 `CreateAssetGroup(GroupType=AIGC)` 替代。[D4]

`CreateAsset` 上传到指定 `GroupId`，提供 `URL`、`AssetType`（Image/Video/Audio），可提供 Name、ProjectName。入库异步处理，没有上传处理时间 SLA；状态为 `Active` 后才能推理，`Failed` 必须向用户暴露失败原因。含人脸素材会与认证基准比对，不同人物或不符合规则的素材不能依靠重试变为有效授权。

生成请求中的资产引用形如：

```json
{
  "type": "image_url",
  "image_url": { "url": "asset://asset-xxx" },
  "role": "reference_image"
}
```

视频、音频分别放在 `video_url.url`、`audio_url.url`。保持 `content` 顺序，提示词按“图片1 / 视频1 / 音频1”等对应模态顺序引用，不能用素材名称或 ID 代替这种编号规则。

完整管理至少需要：

| 对象 | 上游 API | 实施注意 |
| --- | --- | --- |
| 真人认证 | CreateVisualValidateSession、GetVisualValidateResult | AK/SK、会话有效期、归属绑定 |
| 素材组 | ListAssetGroups、GetAssetGroup、UpdateAssetGroup、DeleteAssetGroup | 组类型、人物归属、分页、删除前置条件 |
| 素材 | CreateAsset、ListAssets、GetAsset、UpdateAsset、DeleteAsset | 入库状态、失败原因、分页、删除同步 |

素材及推理接入点必须位于同一火山项目；项目名区分大小写。上游账号拥有访问权，不等于平台所有客户都拥有访问权。平台必须自行约束 account / 终端用户 / group / asset 的归属。

指南还说明管理 API 不能管理其他账号共享授权的素材，`LastInferenceTime` 也不等于完整历史：缺失值不能解释为从未使用。自有素材、平台预置素材、外部授权素材需要分别记录来源和访问规则；不能要求所有外部合法素材都必须有本地创建记录，也不能无条件接受任意 `asset://`。

## 4. 仓库现状与具体缺口

以下路径相对项目根目录，行号为分析时的代码位置。

| 模块 | 现有能力 | 缺口及影响 |
| --- | --- | --- |
| `src/lib/volcengine-signature.ts:47` | 已实现 HMAC-SHA256、canonical request、scope、AK/SK 编解码 | 可以复用；仍需用官方 SDK/固定向量核验，现有代码存在不代表已通过官方服务验证 |
| `src/adapters/volcengine-asset-provider.ts:30` | 内部 CreateAssetGroup、CreateAsset、GetAsset，支持签名和 ResponseMetadata.Error | 组固定为 AIGC；没有真人会话或完整管理接口 |
| `src/adapters/direct-provider-proxy.ts:20`、`:52`、`:86` | 视频及素材公开透传共用代理 | `applyAuth` 没有 volcengine_ak 分支，AK 模式会落成未签名请求；内部资产客户端签名不能覆盖此路径 |
| `src/services/gateway-service.ts:158` | 资产透传会验证 assets scope、素材库访问权，并替换 ProjectName | 缺 Action 白名单、GroupId/Id/BytedToken 归属验证；只按 HTTP 状态判断失败，HTTP 200 + ResponseMetadata.Error 会记成完成 |
| `src/domain/types.ts:166`、`src/db/schema.ts:180` | AssetLibrary 存渠道、上游项目、单一 upstreamGroupId | 素材库不是人物；没有认证会话、人物组、按客户归属的素材实体 |
| `src/services/reference-asset-service.ts:111` | URL 去重、异步转换、租约、失败处理、替换 asset URI | 去重维度是 library + type + URL，真人场景缺 account/group；同 URL 不能跨人物误复用 |
| `src/services/reference-asset-service.ts:473` | 识别 HTTP(S) 与 asset URI | 已有 asset URI 直接跳过转换，未在此处检查归属、项目、Active 状态 |
| `src/services/gateway-service.ts:595`、`:1313` | 可配置视频异步提交及按需查询 | 可作为传输基础，但缺官方 Seedance 专用配置、参数及响应归一化 |
| `src/services/gateway-service.ts:3257` | 通用 outputPath 抽取 | 字符串 video_url 无法抽为输出；content 对象也不会自动归一化成 url，需明确映射 video_url/last_frame_url/file_url |
| `src/services/gateway-service.ts:3264` | 通用成功/失败状态映射 | 默认失败列表不含 expired，可能长期显示 processing；可手工映射失败但不能表达正确的过期终态 |
| `src/services/gateway-service.ts:1920` | 查询终态后扣款/释放预占 | 成功使用 estimatedCredits 结算，没有按 Seedance 实际 usage/输出规格重算；expired 缺相应终态结算 |
| `src/services/billing-service.ts:70` | 按秒/分钟等通用估价 | 按时长计费时 duration=-1 被当非法正数；未传 duration 按 1 秒估价，与上游智能时长不匹配 |
| `src/routes/admin.ts:1364` | 检查素材库绑定存在、启用及部分鉴权兼容性 | 未检查素材控制面与推理面的上游账号/项目一致性 |
| `src/admin-ui/app.js:3948`、`:4569` | AK/SK 素材渠道表单、通用视频适配器 | 缺认证会话、人物、素材管理和官方 Seedance 模型能力配置 |

需要特别注意两点：

1. 修复公开透传签名的同时必须收紧 Action。否则 `assets:access` 会借用上游控制面凭据转发超出资产管理范围的 Action。
2. 通用视频接口并非完全不可用：配置 API Key、路径和映射后可以完成基础提交/查询。缺的是完整、可靠的官方协议与业务支持，而非所有视频传输能力。

现有 `tests/reference-asset-gateway.test.ts` 等覆盖虚拟组转换和通用任务，不等于真人链路验收。公开资产透传测试使用 Bearer，无法证明公开 AK/SK 路径已签名。旧通用媒体入口的参考图数量校验，也不能当作当前配置式 Seedance 路由已经具备模态校验的证据。

## 5. Seedance 参数与任务契约

### 5.1 按模型版本声明能力

以下是 D5 当前列明的主要差异，不能替代每个具体模型 ID 的完整能力表。数量 0 表示该模态可省略，不表示所有模态与文本可以同时为空。

| 能力 | Seedance 2.0 系列 | Seedance 2.5 |
| --- | --- | --- |
| 参考图片数量 | 0–9 | 0–30 |
| 参考视频数量/总时长 | 0–3 / ≤15 秒 | 0–10 / ≤30 秒 |
| 参考音频数量/总时长 | 0–3 / ≤15 秒 | 0–10 / ≤30 秒 |
| 仅音频输入 | 不支持 | 支持 |
| 输出时长 | 4–15 秒或 -1 智能选择 | 4–30 秒或 -1；默认 -1 |
| 输出分辨率 | 2.0：480p/720p/1080p/4k；fast、mini：480p/720p | 480p/720p/1080p |
| 显式任务类型 | 按适用能力处理 | omni_reference_task_type=auto/reference/edit/extend |
| draft 样片 | 不支持 | 支持，仅 480p；计费另核对样片文档 |
| flex 离线等级 | 当前不支持 | 当前不支持 |

首帧/首尾帧模式与多模态参考模式互斥。不能把 `first_frame`、`last_frame` 与 `reference_image`、`reference_video`、`reference_audio` 任意混用。

2.5 视频编辑要求参考视频在 4–30 秒内，`duration=-1`，`ratio=adaptive`；延长视频也要求参考视频且 ratio=adaptive。2.5 首帧、首尾帧任务同样仅支持 adaptive。auto 判定失败可能返回 `InvalidParameter.TaskTypeConstraint`，显式类型与输入不匹配可能返回 `InvalidParameter.TaskTypeMismatch`，都需要原样保留错误码并给出对应提示。

`frames` 虽是总接口字段，但当前仅适用于 1.0 pro/fast；不能为了“支持全部参数”就允许 2.0/2.5 任意使用。应按模型能力显示、校验和透传字段。

### 5.2 字段覆盖

创建协议应明确处理以下字段：

```text
model, content, omni_reference_task_type,
resolution, ratio, duration, frames, generate_audio,
watermark, output_format, seed, camera_fixed, return_last_frame,
draft, service_tier, callback_url, execution_expires_after,
priority, safety_identifier, tools
```

实现分为三层：原始协议保真、模型能力校验、平台保留字段处理。`model` 由平台映射上游模型 ID；`callback_url`、`safety_identifier` 若由平台托管，应有明确规则，不能把内部凭据或信息暴露给调用方。

图片可使用 URL/Base64/asset；视频使用 URL/asset；音频可使用 URL/Base64/asset。应按官方模态分别校验格式、大小、分辨率、单段及总时长，不能沿用一个统一 URL 限制。对无法从本地记录确认的外部媒体元数据，应明确探测或交由上游校验的边界。

2.0/2.5 不支持直接上传含真人人脸的参考图/视频，需使用授权资产；官方对预置素材和本账号近 30 天模型生成的原始视频另有例外。不能把所有真人 URL 自动送入 AIGC 组，也不能把所有含人脸输入一概判为非法，应按来源设计明确路径。

D5 还允许提示词尾部的弱参数形式，如 `--dur`、`--rs`。若只根据 JSON body 估价，这些参数可能改变实际时长或规格。建议平台以规范化 body 作为有效计费参数来源，并明确处理受控后缀；不能依赖对任意自然语言做简单正则来保证计费一致。

### 5.3 状态、结果与回调

| 上游状态 | 平台建议状态 | 处理 |
| --- | --- | --- |
| queued | processing，保留 providerStatus=queued | 显示排队 |
| running | processing，保留 providerStatus=running | 显示生成中 |
| succeeded | completed | 保存结果/用量，幂等结算 |
| failed | failed | 保存错误，按计费政策处理预占 |
| expired | expired | 保存超时原因，按计费政策处理预占 |
| cancelled | failed，保留取消原因；或扩展独立 cancelled 状态 | 取消后的终态，不继续查询等待成功 |

D5 的通知状态列有 expired，D6 的查询状态枚举另列 cancelled。适配器应覆盖二者的并集；D6 说明只有 queued 任务支持取消，取消记录 24 小时后自动删除。取消/删除操作的完整契约仍需补读对应接口。

创建成功只返回上游 `id`，不代表已生成成功。查询要保存原始 `content` 和 `usage`，将 `video_url`、可选 `last_frame_url`、`file_url` 映射成平台明确的输出类型。

`execution_expires_after` 默认 172800 秒（48 小时），允许 3600–259200 秒。上游仅保留最近 7 天任务记录；视频 URL 有效 24 小时，2.5 下载次数上限 100 次。[D5/D6]

因此完整支持需要定义结果保存策略：保存终态与 URL 有效期；若承诺长期取用，应及时转存到平台对象存储，并复用单份转存结果供预览和下载，避免反复消耗上游下载次数。D6 推荐使用 TOS 数据订阅自动转存，可优先评估该方式。不能把临时上游 URL 当永久交付地址。

视频 `callback_url` 是 POST 通知，结构同查询响应；成功/失败通知有 5 秒确认及最多三次回调的说明。建议平台快速持久化并响应，异步验证与结算。已读文档没有可直接依赖的回调签名契约，实施不能虚构签名头：可使用平台生成的不可猜测路由凭据，终态结算前再向上游查询确认，防止伪造通知直接触发扣款。重复通知、乱序通知、查询与通知并发必须幂等。

现有项目视频以用户查询驱动上游查询；可以保留这一模式。若承诺用户不查询时也会及时结算、转存，应补充受控回调和到期对账机制，不能假定当前已有通用视频后台轮询。

### 5.4 计费不能只沿用预估值

建议保留现有预占/结算引擎，增加 Seedance 专用的参数规范化、预占计算和实际计费快照：

- 固定时长按明确规格预占；智能时长按适用模型和任务类型的可解释上界预占，终态按选定价目规则结算。
- 保存实际 `usage.completion_tokens`、`total_tokens`、工具用量、模型版本、输出规格及价格规则版本；按秒售卖与按上游 token 成本定价需要各自明确公式。
- D6 说明 2.0 系列存在最低 token 用量，返回的 completion_tokens 已体现最低计费用量；不能用平台按时长推算的较小 token 值覆盖它。视频当前不统计输入 token，total_tokens=completion_tokens，两个字段不能相加计费。
- 查询返回的 `duration` 为实际帧数 / 24 向下取整的约数，不能当成精确媒体时长或自行认定为官方计费时长。编辑任务可能输出非整数秒。
- draft、参考视频、分辨率、音频、工具等是否影响价格，以对应计费文档为准，不在本次分析中臆定费率。
- 成功、失败、过期、取消的预占处理应有明确政策；终态只结算一次，并避免上游结果未知时简单重提导致重复扣费。

## 6. 建议的项目结构

### 6.1 渠道、素材库与人物分层

```text
火山上游账号标识（平台配置）
  ├─ 控制面 Provider：AK/SK
  ├─ 推理面 Provider：API Key
  └─ 上游 Project / 平台 AssetLibrary 路由
       └─ 平台 account / end_user
            ├─ 真人认证会话
            └─ PersonAssetGroup → 上游 LivenessFace GroupId
                 └─ Asset → 上游 AssetId、状态、来源
```

`AssetLibrary` 继续表示平台素材服务路由与项目配置，不能继续用它的单一 `upstreamGroupId` 代表所有真人。原 AIGC 组保留服务虚拟素材转换。

建议新增或扩展的数据实体（字段名为设计建议）：

| 实体 | 关键字段 |
| --- | --- |
| VisualValidationSession | accountId、endUserId、assetLibraryId、控制面/项目快照、加密 BytedToken、受限 H5Link、stateHash、expiresAt、status、结果码、upstreamGroupId |
| PersonAssetGroup | accountId、endUserId、assetLibraryId、upstreamAccountKey、upstreamProjectName、upstreamGroupId、groupType=LivenessFace、来源会话、名称、删除状态 |
| OwnedAsset | accountId、personGroupId、上游 AssetId、Image/Video/Audio、状态、来源 URL 指纹、名称、错误、媒体元数据、lastInferenceTime、来源/授权类型 |

真人会话建议状态为 pending / awaiting_user / verifying / verified / failed / expired。素材状态与上游 Processing / Active / Failed 对齐，并记录删除或不可用状态。会话结果与人物组绑定需要事务和唯一约束，避免重复跳转创建重复记录。

真人资产转换/去重键至少包含 `account + upstream account/project + group + asset type + source fingerprint`。URL 相同但人物组不同，必须独立处理。现有转换 worker 的租约、重试、替换顺序机制可以复用，不能原样复用其跨人物缓存键。

### 6.2 客户端与服务边界

建议将现有内部资产客户端扩为一个范围受控的 `VolcengineControlPlaneClient`，统一最终报文签名、ResponseMetadata 错误、RequestId、超时及配额处理。真人服务、资产服务和兼容 RPC 入口调用同一客户端，避免公开入口与内部 worker 各自实现鉴权。

新增 `VisualValidationService` 管会话、跳转和结果绑定；`PersonAssetService` 管人物/资产与归属；增加 `volcengine-seedance` 视频策略管官方路径、能力矩阵、响应/状态/usage。继续使用已有任务表、账本和额度接口，避免另起一套任务系统。

渠道绑定必须显式记录上游账号标识、项目和能力。创建资产与视频推理使用不同 Provider 是正常的，但要验证两者的上游账号/项目一致。故障切换也要满足这一约束，不能把携带私域资产的请求自动切到另一账号的通用备用渠道。

### 6.3 平台 API 建议

以下为建议路径，需要和现有公共 API 风格统一后落定：

| 平台操作 | 建议 API |
| --- | --- |
| 创建真人认证会话 | `POST /v1/visual-validation/sessions` |
| 查询/主动确认会话 | `GET /v1/visual-validation/sessions/{id}`、`POST …/{id}/confirm` |
| H5 浏览器跳转 | `GET /visual-validation/callback`，用会话 state 校验，不要求浏览器带平台 API Token |
| 人物组管理 | `/v1/person-groups` 与 `/v1/person-groups/{id}` |
| 人物素材上传/列表 | `/v1/person-groups/{id}/assets` |
| 素材查询/修改/删除 | `/v1/assets/{id}` |
| 视频创建/查询 | 保留 `POST /v1/videos/generations`、`GET /v1/tasks/{id}` |
| 视频通知 | 平台托管专用 POST 入口；与 H5 跳转分离 |

托管会话创建请求应包含平台素材库标识与终端用户标识，后者只在所属 account 命名空间内有效。平台控制回调落地页；如需要用户完成后跳回客户网站，应使用预配置返回地址，避免任意跳转。

现有根路径 `Action` 透传可作为兼容接口保留，但只能开放允许的真人/素材 Action，参数要经过平台对象归属约束；列表结果也必须按客户隔离，不能把整个上游项目资产返回给一个客户。平台当前强制 `ProjectName` 用作路由，而官方允许省略默认值，这种差异应在平台文档明确说明。

如果目标包括官方视频 API 的完整生命周期，还应覆盖任务列表、取消/删除；其权限、上游状态前置条件及费用影响需要补读对应接口文档，不能先把 DELETE 等价为上游已取消或免费。

### 6.4 QPS、重试与可观测性

D4 的账号级配额：

| Action | QPS |
| --- | --- |
| CreateVisualValidateSession | 3 |
| GetVisualValidateResult | 3 |
| GetAsset | 100 |
| ListAssetGroups / ListAssets / GetAssetGroup / UpdateAsset / UpdateAssetGroup / DeleteAsset | 各 10 |
| DeleteAssetGroup | 5 |
| CreateAsset | 按权益包配额配置 |

并发数不能代替 QPS。建议 Redis 按上游账号 + Action 做全实例共享限流；同一上游账号配置为多个 Provider 时也应合并计数。素材状态查询采用退避与抖动，避免入库排队时持续高频请求。

查询可对明确瞬时错误重试；创建会话、创建素材、创建视频遇到“请求可能已被上游接收但响应丢失”时，不能默认盲重试。需要平台幂等键、提交状态和可恢复记录；不确定结果有单独状态及对账路径。

日志保留平台 requestId、上游 RequestId、Action、项目、资产/任务 ID、错误码、阶段耗时；脱敏永久凭据、BytedToken、H5Link 及含签名的素材 URL。HTTP 200 的 ResponseMetadata.Error 也必须计入失败统计。

### 6.5 管理与客户界面

- 渠道配置：分开填写控制面 AK/SK、推理 API Key，关联账号/项目，显示模型/权益包可用性和明确配置错误。
- 真人管理：发起认证、打开或展示 H5 二维码、状态查询、失败原因、30 分钟过期后重新发起。
- 人物素材：按人物查看素材，显示 Processing/Active/Failed，支持列表、改名、删除；删除限制由实际管理接口契约决定。
- 视频生成：选择可用人物素材，按模型能力展示输入和参数；显示排队、运行、失败、超时、输出及有效期。
- 现有非真人素材转换继续可用；人物流程必须明确选择已认证组，不能自动推测某 URL 属于哪个真人。

## 7. 实施顺序与验收

### 阶段 A：打通受控的控制面基础

统一 AK/SK 请求路径；补 ResponseMetadata 错误处理；限定资产 Action；建立账号/项目归属约束和共享 QPS 限流。新增真人会话、人物组与资产的数据结构，保留 AIGC 流程兼容性。

验收：模拟上游验证完整签名，包括平台替换后的 ProjectName；超范围 Action 被拒；HTTP 200 内业务错误能正确落日志；不同客户不能访问同一上游项目中的对方对象。

### 阶段 B：完成真人认证与素材闭环

实现创建会话、H5 落地页、服务端确认、超时/重试；人物组绑定；素材创建、状态查询与全部管理操作。调整转换缓存键并对 asset URI 做来源、状态和归属校验。

验收：成功认证得到 LivenessFace 组；同人增加素材无需再认证；不同人物同 URL 不误复用；素材未 Active 不提交视频；伪造、过期、失败、重复回调不能错误绑定人物组；多用户列表严格隔离。

### 阶段 C：Seedance 官方视频策略

完成 2.0/fast/mini/2.5 的能力配置和参数处理；标准输出、过期状态、实际费用；回调及对账；结果转存策略。视频核心策略可与阶段 B 的后半段并行实施，但端到端验收依赖真人素材闭环。

验收：文生、首帧、首尾帧、多模态参考及 2.5 编辑/延长分别按能力成功或明确拒绝；支持合法的 duration=-1；expired 成为终态；输出字段齐全；查询与重复回调并发只结算一次；无人主动查询的任务能按既定策略结算和保存输出。

### 阶段 D：产品界面与真实环境验收

完成上述管理界面、配置模板、API 文档、错误码及运行指标。使用有权限的测试火山账号走一次真实 H5、真人素材入库和视频生成，核对项目一致性、限流、实际用量与账单；真实调用和费用验收不包含在本次分析范围。

建议测试覆盖签名向量及报文一致性、跨 account/group 隔离、认证超时与重复确认、素材排队/失败、完整视频状态、模型参数边界、异步通知幂等及价格预占/最终结算，不以仅断言请求头存在作为签名验收。

## 8. 实施前仍需逐项确定

1. 实际接入的火山账号、项目、权益包、模型版本及上游模型 ID；这些不能从示例模型名推导。
2. 资产管理子接口的准确分页/修改/删除字段、删除前置条件及共享授权约束。
3. 平台对真人的管理粒度：一个客户管理多个被授权人物，还是每个终端用户只管理本人；建议底层支持 account + endUser + personGroup，避免表结构先限定为一人。
4. 销售计费规则、智能时长预占上界、样片/工具费用、失败/取消政策；D1–D6 不足以确定完整费率。
5. 视频输出保存期限及对象存储选择；若只返回上游临时 URL，必须向 API 使用方明确 24 小时和 2.5 下载次数限制。
6. 视频列表、取消/删除接口的完整契约及回调可验证机制。未见明确签名协议时，以服务端复查上游结果作为终态确认依据。

这些事项不妨碍先实现受控控制面客户端和会话/人物数据基础，但在对外宣称“完整支持”前必须纳入验收。
