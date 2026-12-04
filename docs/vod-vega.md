# VOD WAND-Vega 接入与运行手册

本实现使用现有 Fastify、账户、Token/客户会话、Drizzle/PostgreSQL 和 Redis 账本。新增渠道策略为 `tencent-vod-vega-video`，不是腾讯图片策略。没有执行真实腾讯生成、活体或部署。模型、站点及扩展能力默认关闭，管理员完成供应商契约验收后逐项开启。

## 文件入口

- `src/domain/vod.ts`：版本能力、平台/原生格式、扩展参数白名单、范围、精确计价。
- `src/adapters/tencent-vod.ts`：TC3、Action 限速、超时、错误分类、输出与用量。
- `src/services/vod-service.ts`：素材、活体、异步视频、冻结/结算、租约、恢复。
- `src/repositories/vod-repository.ts`：事务、幂等、跨实例共享配额、持久化事件。
- `src/routes/vod.ts`、现有 `v1.ts`/`console.ts`：API/客户会话共用服务。
- `src/admin-ui/vod-ui.js`：管理员与客户 VOD 工作台。
- `drizzle/0021_vod_vega.sql`、`0022_vod_integrity.sql`：增量迁移。
- `docs/vod-openapi.json`：VOD 增量 OpenAPI；`examples/vod/`：Node 22 TS 客户端。

## 首次配置

1. 备份 PostgreSQL；执行现有 `npm run db:migrate`。先发布兼容代码和表结构，不开启 VOD。
2. 使用“模型 → 视频 → 新增视频渠道 → 腾讯 VOD WAND-Vega”打开创建表单，已创建的渠道通过“模型 → 视频 → 视频渠道管理”编辑。凭据沿用现有凭据存储；填写名称、渠道标识、稳定上游账户标识（推荐腾讯云主账号 UIN）、SecretId、SecretKey 和 **正安全整数** SubAppId。同一上游账号的重复渠道应使用相同账户标识。国内主机为 `vod.tencentcloudapi.com`，国际为 `vod.intl.tencentcloudapi.com`，service=`vod`、version=`2018-07-17`。
3. SubAppId 当前按 JSON number 序列化；大于 JS 安全整数拒绝。站点、上游账户、SubAppId 一经创建不能原地改变。轮换同一账户凭据可以保留渠道。应用切换请新建渠道和库。
4. 在“素材服务 → 素材库”创建 VOD 素材库，不填写火山 ProjectName；在“模型 → 视频 → 新增视频模型 → 腾讯 VOD WAND-Vega”建立默认关闭的模型并绑定版本、素材库。
5. 在“定价 → 视频定价”新增或编辑客户售价 `metadata.vod`（见下文）。“多组件售价与采购成本”入口也支持配置素材操作售价和独立采购成本。再从“模型 → 视频”启用模型。可用组合由版本能力与价格表交集决定；没有价格的组合在请求进入队列前拒绝。
6. 在“模型 → 视频 → 视频渠道管理 → 渠道配置”设置供应商确认的用量 JSONPath；字段必须是可靠的计费值。`TotalSeconds` 不能当输出秒数。勾选已验证版本和扩展功能，完成验收后启用渠道。
7. 如有合同成本，发布独立采购版本并绑定 `costProfileId`；国内 CNY、国际 USD。不填时采购状态是 `pending_contract`，不是零成本。
8. 以现有客户/Token 授予 `video:generate`、`assets:access`、模型与库访问权限。客户工作台直接使用登录身份，不创建模拟 Token。

配置保存在 `provider.config.vod`。完整可校验字段以 `vodConfigSchema` 为准，关键字段：

```json
{
  "enabled": false,
  "site": "domestic",
  "verifiedVersions": [],
  "verifiedFeatures": [],
  "materialsVerified": false,
  "livenessVerified": false,
  "realPersonEnabled": false,
  "proEnabled": false,
  "generationConcurrency": 1,
  "quotaGroup": "vega",
  "actionQps": 1,
  "actionLimits": {"DescribeTaskDetail": 2},
  "usagePaths": {},
  "maxBillableInputSeconds": 15,
  "inputSecondsAreBillable": true
}
```

`upstreamAccountKey`、`subAppId` 在渠道顶层 `config` 中保存；专用配置接口禁止修改作用域。配额按站点/稳定账户/应用/配额组共享，所有重复渠道的生成并发采用最保守值。Action 限速与生成槽位分开；槽位不随 Worker 租约到期释放。

后台遵循现有功能边界：渠道和模型在“模型”，售价与采购成本在“定价”，素材映射在“素材库”，提交核查和用量修复在“任务 → 素材操作与结算核查”。不增加供应商专属的管理菜单。

## API 工作流

所有创建/修改/删除操作传 `Idempotency-Key`（最多 200 字符）。Token 范围或真实登录用户范围内，相同 key 和内容复用同一资源；不同内容返回 409。确认请求失败前不要换 key。

1. `GET /v1/asset-libraries` 和 `GET /v1/vod/capabilities` 取得可访问库、已开放版本及已定价组合。
2. `POST /v1/asset-groups`，正文 `{ "asset_library_key":"vod-main", "name":"道具" }`，202 返回组及操作 ID。轮询操作到 completed。
3. `POST /v1/asset-groups/{id}/assets`，正文 `{ "url":"https://...", "asset_type":"Image", "name":"道具正面" }`，202 返回 `mat_*` 和操作 ID。得到上游入库 TaskId 仍不可使用，AssetId 成功落盘后状态才是 active。
4. `POST /v1/videos/estimates` 获取包含视频和自动素材操作的保守费用上界（估算不创建任务）。
5. `POST /v1/videos/generations`，202 返回 `vod_*`、阶段、视频冻结额和素材估算额。
6. `GET /v1/tasks/{id}` 返回结果、尾帧、URL 有效期、标准化用量和结算状态。completed 不代表结算已完成。
7. 素材 ID 可稳定复用。URL 自动入库默认放入客户在该库的非真人组；真人素材须显式指定认证组。

```json
{
  "model": "vod-vega-1.5-pro",
  "input_format": "platform",
  "prompt": "人物沿街道向前走，镜头缓慢跟随",
  "asset_library_key": "vod-main",
  "references": [{"kind":"image","role":"reference","source":{"type":"asset","id":"mat_xxx"}}],
  "output": {"duration":10,"resolution":"1080p","aspect_ratio":"16:9","audio":true,"storage_mode":"temporary"},
  "options": {"mode":"generate","return_last_frame":true}
}
```

时长 `auto` 转成上游 -1；1.0-lite 默认 768p，其他默认 720p。各版本参考数量独立校验；未知源文件尺寸/时长最终由供应商校验，不信任客户端声明降低冻结额。平台只把 URL 发给 VOD，不主动下载；URL 限 HTTP(S)，拒绝凭据、片段及本地私有地址。

原生请求 `input_format:"vod"` 将 `vod.Prompt/FileInfos/OutputConfig/ExtInfo` 规范化后进入相同权限、素材和计费流程。应用、模型字段不能覆盖绑定。`asset://` 只映射客户在当前范围内已有的素材；任意 FileId 当前全部拒绝（没有建立可信归属导入通道）。未知扩展、外部 SessionId/通知地址、`asset_group_id` 都拒绝。

`ExtInfo` 和内层 `WandVegaParameters` 必须分别为 JSON 字符串。Draft/finalize、edit/extend 以及尾帧仅在已验证开关开放。Finalize 只能传合法平台 Draft ID 和目标分辨率；继承原始分类，向上游省略原 Prompt/FileInfos。Draft 和成片是不同任务、各自结算。

## 素材与真人

支持组创建/改名/本地归档，素材 URL 导入/查询/改名/删除。归档不是上游删除；VOD 组删除未确认，不提供。`/person-groups` 保留兼容，VOD 组也会返回。分页新客户端使用 `/asset-groups` 与 `/asset-operations`。

同客户、完整范围、组、类型、完整 URL 的在途导入合并，签名查询参数参与指纹。完成后 URL 缓存默认关闭；跨客户不复用。当前未开放“不可变 URL 跨请求缓存”配置，使用素材 ID 复用。

国内真人：POST `/v1/visual-validation/sessions`，正文 `{ "asset_library_key":"vod-main", "end_user_id":"person-a" }`（兼容旧字段 `project_name`）；查询会话取得 H5 地址。用户完成认证后 POST `.../{id}/confirm` 仅触发后端主动查询；后台轮询也会查询。成功返回 `verified_group_id`，向该组导入素材，上游 `IsRealPerson="True"`；非真人是字符串 `"False"`。同一上游真人组不能重新绑定其他客户/人物。

H5 地址和活体 Token 加密存储，不进普通日志；成功/失败/供应商过期后清空。未知过期时间返回 null，不假造有效期。当前无 VOD H5 回跳协议实现，客户使用“我已完成，查询结果”；免活体通道及国际真人策略保持关闭。

## 价格、预算与资金

客户价格示例（单位：积分；采购表相同结构，单位为其原始币种）：

```json
{
  "version":1,"mode":"components","freeImages":0,"inputFloor":"two_thirds_output",
  "rates": {
    "1080p:with_video":{"image":"0","inputSecond":"1.58","outputSecond":"1.58"},
    "720p:without_video":{"image":"0.1","inputSecond":"0","outputSecond":"1"}
  }
}
```

`with_video` 取自真实规范化参考分类，不信任客户端标记。每个组合必须有价格（可显式为零）。计价用纳积分 bigint，最多 9 位小数。例：输出 10 秒、参考输入实际 2 秒、Pro 下限 ceil(10×2/3)=7 秒，总额 26.86。上游已提供计费 InputSeconds 时，不再加一次下限。

Token 模式 `mode:"tokens"`、`tokenField:"completion"|"total"`、各 tier 的 `tokenPerMillion`；与图片/秒数互斥。必须配置验证开关、可靠 Token 路径和冻结上界。查询时请求 ReturnVegaUsage；供应商实际是否支持必须真实验收。

自动 URL 入库费用与视频总估算共同检查 Token 单次预算；视频先独立冻结，自动素材/默认组分别按已保存价格建立操作冻结。每日/月预算和账户可用额由现有账本逐次原子校验，素材尚未冻结的余额不足会阻止该操作，不透支后继续提交。估算可能包含被合并的在途导入上界，实际仅对同一操作成功收费一次。

素材操作价格按 action 独立版本配置，默认免费。导入到 active、活体验证成功、写操作确认成功时收费；查询/轮询免费。视频失败不退已成功素材服务费用。修改/删除失败保留原 active 素材，并释放操作费用。

任务保留价格、倍率、能力、原始身份、采购版本快照。缺少有效用量（含不可信零输出秒数）时返回视频结果并保持 pending_usage 与冻结，定期补查，不能按 0/1 秒结算。实际超出冻结时沿用幂等结算补差，可产生可追溯欠额；欠额账户不能新建收费请求，历史结果仍可查询。供应商确认失败后释放客户冻结，采购侧仍可标记待核算。

## 故障恢复与审计

状态路径：queued → asset_preparing → submitting → provider_processing → completed/failed/expired。提交前持久化 submitting；超时/断连/缺 TaskId 或进程在受理窗口退出后，进入 `submission_unknown`，持有冻结和上游并发，禁止自动重提和换渠道。

Worker 采用 180 秒数据库租约和 30 秒心跳，多实例条件领取。进程退出停止新领取并等待在途落盘。完成与结算分开，账本和 Redis 恢复依旧使用原恢复凭据，未替换 portrait_objects 旧用途。

管理员核查：

- 视频使用现有任务页“处理提交结果”接口/操作，关联供应商确认存在的 TaskId，或在确认未受理后关闭。必须填写核查依据。
- 素材：POST `/admin/api/vod/operations/{id}/resolve`，`{ "upstream_task_id":"..."或null, "note":"供应商核查依据至少8字符" }`。仅素材创建能关联 TaskId；其他未知操作需先核实，再关闭或由后续专门工具修复。
- 缺用量：POST `/admin/api/vod/tasks/{id}/usage`，提交规范化 usage 和 note；仅 completed 且 reserved 可补录。不可使用随意猜测的媒体播放时长。
- 处理账本 pending 后才能关闭未知提交；优先恢复 PostgreSQL/Redis 不一致，再处理业务状态。
- 所有配置发布、核查、用量补录进入 audit 事件。敏感请求和上游原始用量加密保存。

`POST /callbacks/vod/{providerId}` 要求 `x-vod-callback-token`，回调正文加密持久化、去重后返回 202，仅唤醒主动查询，不信任正文结算。该入口适合已验证的认证代理；不能假设腾讯直接推送支持自定义 header。正式回调鉴权和可靠事件拉取/确认未验收，生产以轮询兜底，不开启未验证拉取协议。

`GET /admin/api/vod/metrics`（super_admin/ops_admin）提供任务状态/阶段/结算、操作与 callback inbox 计数及最早时间。建议监控系统每分钟采集；unknown、pending_usage、reserved 长期未决、inbox 积压告警，按业务 SLA 配阈值。现有请求耗时和上游 RequestId 用于排查；采购按币种统计，不跨币种直接计算利润。独立供应商账单自动导入、外部告警通知渠道不在当前实现中。

回退：将 `vod.enabled=false` 停止新建，保留数据库、查询、Worker、事件和账本恢复服务。不要删除上游槽位、重提 unknown 或按本地超时退款。新建渠道切换范围不能迁移旧素材/任务。

## 验证命令

```bash
npm run typecheck
npx vitest run --maxWorkers=2
TEST_REDIS_URL=redis://127.0.0.1:6379 npm run test:redis
TEST_VOD_POSTGRES_URL=postgres://.../disposable_test TEST_REDIS_URL=redis://... npx vitest run tests/vod-postgres.integration.test.ts --maxWorkers=1
npm run build
npx tsx scripts/vod-smoke.ts
```

真实 PostgreSQL 测试仅指向独立测试库，自动迁移但不清空数据。独立行锁、配额、幂等和两种计费重放测试不使用 PGlite 替代。smoke 脚本用内存库、固定假凭据、本地模拟上游；终端显示一次性本地 URL 和测试登录，退出即丢弃。不要把它暴露到公网。

## 上线门槛与尚待供应商验证

必须获取国内账号脱敏真实样本后逐项核对：SubAppId 类型/组作用域；素材/活体/视频状态和错误；各版本数量、尺寸、帧率和混合参考时长；fast/mini 与 Draft/edit/extend 精确字段；用量字段、免费图片/下限/取整；ReturnVegaUsage；SessionId 重复与未知提交恢复；回调鉴权/可靠事件确认；活体/输出 URL 有效期；素材/认证/存储合同价。国际独立验收，`internationalVerified=false`。

能力表是代码版本化校验，不是腾讯已开通权限的证明。真实端到端、活体/不同人脸、真实费用逐笔对账、永久/临时输出和灰度/回退演练尚未完成，不能把本地模拟测试当成上线验收。
