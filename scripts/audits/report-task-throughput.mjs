import fs from 'node:fs/promises';
import path from 'node:path';
const dir=path.resolve(process.env.AUDIT_OUTPUT_DIR ?? 'output/task-throughput-20261106');
const a=JSON.parse(await fs.readFile(path.join(dir,'analysis.json'),'utf8'));
const v=JSON.parse(await fs.readFile(path.join(dir,'sql-verification.json'),'utf8'));
const p=a.periods,seven=p.last7Complete,month=p.last30Complete;
const complete=a.daily.filter(x=>!x.partial),last7=complete.slice(-7);
const round=(n,k=1)=>n===null?'—':Number(n.toFixed(k));
const total=(s,key)=>Object.values(s.byType).reduce((n,t)=>n+t[key],0);
const cell=x=>String(x).replaceAll('|',' / ');
const table=(headers,rows)=>`| ${headers.map(cell).join(' | ')} |\n| ${headers.map(()=> '---').join(' | ')} |\n${rows.map(r=>`| ${r.map(cell).join(' | ')} |`).join('\n')}`;
const dailyRows=list=>list.map(d=>[d.day,d.total,d.byType.image.created,d.byType.video.created,d.byType.text.created,total(d,'completed'),total(d,'failed'),d.quality.open,d.allClosedConcurrency.max]);
const dailyHeads=['日期（北京）','新增任务','图片','视频','文本','新增中已成功','新增中已失败/过期','新增中未结束','已结束任务重建并发峰值'];
const high=[...complete].sort((a,b)=>b.total-a.total)[0];
const report=`# 任务量与并发盘点

只读数据快照：${a.snapshot}。统计当前 gateway 数据库，按北京时间自然日；主表统计使用完整日期，不将今天不足一天的数据外推。任务指 generation_tasks 一条记录，不等于图片张数、上游调用次数或账单条数。

## 主要结果

${table(['区间','新增任务总数','日均任务','图片','视频','文本','新增中已成功','新增中失败/过期','新增中未结束'],[['近7个完整日：10/30–11/05',seven.total,round(seven.averagePerDay),seven.byType.image.created,seven.byType.video.created,seven.byType.text.created,total(seven,'completed'),total(seven,'failed'),seven.quality.open],['近14个完整日：10/23–11/05',p.last14Complete.total,round(p.last14Complete.averagePerDay),p.last14Complete.byType.image.created,p.last14Complete.byType.video.created,p.last14Complete.byType.text.created,total(p.last14Complete,'completed'),total(p.last14Complete,'failed'),p.last14Complete.quality.open],['近30个完整日：10/07–11/05',month.total,round(month.averagePerDay),month.byType.image.created,month.byType.video.created,month.byType.text.created,total(month,'completed'),total(month,'failed'),month.quality.open]])}

近30天单日最多：${high.day}，${high.total} 个任务。近7天图片占 ${round(seven.byType.image.created/seven.total*100)}%，视频占 ${round(seven.byType.video.created/seven.total*100)}%。新建任务数包含后来失败及尚未结束的任务；“成功”是这些新建任务在快照时的状态，不是任意按完成日期统计的任务数。

## 最近7天逐日

${table(dailyHeads,dailyRows(last7))}

11 月 1 日任务和请求日志均为 0，已独立 SQL 核对。仅能确认当前库没有这些记录，不能仅凭这一点判定当天停机或没有客户需求。日均包含这一天。

## 并发、突发与耗时

${table(['指标','近7天','近30天'],[['已结束任务完整生命周期重叠峰值',seven.allClosedConcurrency.max,month.allClosedConcurrency.max],['其中只计生命周期≤1小时的任务，重叠峰值',seven.closedUnder1hConcurrency.max,month.closedUnder1hConcurrency.max],['≤1小时样本：有任务运行时，时间加权P50并发',seven.closedUnder1hConcurrency.busyP50,month.closedUnder1hConcurrency.busyP50],['≤1小时样本：有任务运行时，时间加权P95并发',seven.closedUnder1hConcurrency.busyP95,month.closedUnder1hConcurrency.busyP95],['最密集任意连续1秒新建任务数',seven.burst1s.count,month.burst1s.count],['最密集任意连续60秒新建任务数',seven.burst1m.count,month.burst1m.count],['最密集任意连续5分钟新建任务数',seven.burst5m.count,month.burst5m.count],['整点小时内最多新建任务数',seven.peakHour[1],month.peakHour[1]]])}

近7天重建并发峰值发生在 ${seven.allClosedConcurrency.maxAt}。逐条核对，这 ${seven.allClosedConcurrency.max} 个都是 seedance-2-0-fast 视频任务，最终均成功，生命周期约155–299秒。近7天图片单独重叠峰值 ${seven.byType.image.closedUnder1hConcurrency.max} 个，视频 ${seven.byType.video.closedUnder1hConcurrency.max} 个；两类峰值时刻不同，不相加。

近30天峰值发生在 ${month.allClosedConcurrency.maxAt}。其中生命周期不超过一小时的 ${month.closedUnder1hConcurrency.max} 个均为视频任务：seedance-2-5 18 个、seedance-2-0-fast 17 个、seedance-2-0 16 个；其余8个来自长生命周期记录。不能把长生命周期直接解释为持续运行的上游生成。

突发创建时刻：1秒峰值从 ${seven.burst1s.startAt} 开始，60秒峰值从 ${seven.burst1m.startAt} 开始；小时峰值是 ${seven.peakHour[0]}–下一整点，${seven.peakHour[1]} 个任务。近7天有集中批处理，全天日均不足以代表峰值。

近7天成功任务耗时（从平台创建到平台记录结束）：

${table(['类型','成功样本','P50','P95','最大'],['image','video'].map(type=>{const z=seven.byType[type].successDurationSeconds;return [type==='image'?'图片':'视频',z.samples,round(z.p50)+'秒',round(z.p95)+'秒',round(z.max)+'秒'];}))}

**并发口径与限制：**按 [created_at, finished_at) 半开区间计算同一时刻未结束的任务数，同一时刻开始/结束统一合并事件。使用快照时已经结束且时间有效的记录；缺失结束时间、尚未结束的任务不进入这项重建。30天表中≤1小时指标是剔除长尾后的观察值，不是把任务强制截断到一小时；完整生命周期峰值另行保留。

这是平台任务生命周期重叠，包含上游等待、轮询发现终态、素材和落库时间，不等于HTTP连接并发、网关线程数、上游GPU并发或CPU占用。当前库没有历史入口连接数/完整访问日志，本次也没有压测，因此不能宣称这些数是服务器承载上限。1秒创建14个任务也不能称为全站HTTP QPS=14：查单、媒体下载、未落任务的失败请求都不包含在内。

## 历史未决项与当前状态

快照时 ${a.open.total} 个未结束任务，全部已经超过一天：

${table(['类型/阶段/是否有上游任务ID/账龄','数量'],a.open.groups.map(g=>[g.group,g.tasks]))}

这是105个无provider_task_id的历史视频、3个历史图片，以及70个受理不明任务。没有一小时内新建且仍未结束的任务。不能由此推断178个上游正在同时生成。如果机械地把这些任务全部累计成在途，近7天峰值会显示 ${seven.rawOpenStateOverlap.max}，这种值主要反映历史未结状态，不适合作为资源并发。

## 配置限制与观测负载的区别

当前数据库 active Token 的并发配置从1到4,111,111，部分明显大于观测负载；不能把允许值当成实际并发。源码客户账户请求并发默认64，渠道请求并发读取 provider.config.requestConcurrency、未设时默认1；实际线上行为还取决于部署版本及Redis协调。

${table(['可用渠道配置的请求并发值','渠道数'],v.checks.providerLimits.filter(x=>x.status==='available').map(x=>[x.configured_concurrency,x.providers]))}

这些限制约束正在执行的请求/提交/查询，不等于已经提交给上游的异步视频在途数。例如视频提交返回后释放请求租约，上游生成仍会继续，所以32个视频在途不要求32条HTTP连接一直占用。

近30天请求日志记录的429/并发限流：

${table(['HTTP状态','错误码','次数'],v.checks.recentLimitErrors.map(x=>[x.status_code,x.error_code,x.requests]))}

这些是已写入数据库的错误记录；发生在鉴权/限流早期且未落日志的拒绝不一定被包含，不能据此称限流总共只发生4次。

## 对迁移安排的影响

目前日均是数百个任务，但存在每小时数百个、每秒十余个创建以及数十个视频同时未结束的集中时段。不能因为日均较低就省略任务排空，也不能以178个历史未决项估算实际活跃并发。特别是11月4日01点有469个任务，凌晨并非天然低峰。根据近7天分布，02–09点可作为候选维护时段，正式选择前应结合客户批任务安排和实时入口指标确认。

本报告没有进行压力测试，不更新迁移窗口的耗时承诺，不变更现有并发限制、任务状态或账本。

## 完整30天日表

${table(dailyHeads,dailyRows(complete))}

另一个口径“当天记录结束的任务”可跨越创建日：

${table(['日期','当天新增','当天结束（含失败）','当天成功结束'],last7.map(x=>[x.day,x.total,x.finishedThatDay,x.succeededThatDay]))}

11月6日为不完整日，截至快照新增 ${p.today.total} 个任务（图片${p.today.byType.image.created}、视频${p.today.byType.video.created}），未计入上述完整日均值。

## 数据与验证

- source.json：单连接 repeatable read/read only 快照；只读取任务元数据，不读取客户提示词、请求/响应payload或渠道密钥。
- analysis.json：完整日表、小时分布、时间加权并发、突发窗口、模型分布和质量分类。
- sql-verification.json：独立 PostgreSQL 事件扫描与峰值时刻任务组成验证。近7天32、近30天59/51均与本地计算一致。
- 日/类型创建与成功数量已逐项对照独立SQL汇总；7/14/30日合计与日表求和一致；11月1日零值已再次查询确认。

脚本：scripts/audits/task-throughput.mjs、analyze-task-throughput.mjs、verify-task-throughput.mjs、report-task-throughput.mjs。连接由环境变量注入。分析为只读，未修改生产配置和数据。
`;
await fs.writeFile(path.join(dir,'report.md'),report);
console.log(path.join(dir,'report.md'));
