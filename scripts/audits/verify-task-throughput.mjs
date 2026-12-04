import fs from 'node:fs/promises';
import postgres from 'postgres';
import path from 'node:path';
import assert from 'node:assert/strict';
const dir=path.resolve(process.env.AUDIT_OUTPUT_DIR ?? 'output/task-throughput-20261106');
const d=JSON.parse(await fs.readFile(path.join(dir,'source.json'),'utf8'));
const a=JSON.parse(await fs.readFile(path.join(dir,'analysis.json'),'utf8'));
const s=postgres(process.env.DATABASE_URL,{max:1,prepare:false,connect_timeout:15,connection:{default_transaction_read_only:'on',statement_timeout:'30000',lock_timeout:'2000',application_name:'task-throughput-verify-readonly'}});
const out={checkedAt:new Date().toISOString(),originalCutoff:d.meta.snapshot_at,checks:{}};
try{
await s.begin('isolation level repeatable read read only',async q=>{
for(const [name,days] of [['last7Complete',7],['last30Complete',30]]){
 const end=d.meta.today_start,from=new Date(Date.parse(end)-days*86400000).toISOString();
 const peaks=await q`with intervals as (select greatest(created_at,${from}::timestamptz) as lo,least(finished_at,${end}::timestamptz) as hi,(finished_at-created_at <= interval '1 hour') as normal from generation_tasks where status in ('completed','failed','expired') and finished_at is not null and finished_at>=created_at and finished_at<=${d.meta.snapshot_at}::timestamptz and finished_at>${from}::timestamptz and created_at<${end}::timestamptz),events as (select lo as at,1 as delta,case when normal then 1 else 0 end as normal_delta from intervals where hi>lo union all select hi,-1,case when normal then -1 else 0 end from intervals where hi>lo),grouped as(select at,sum(delta) as delta,sum(normal_delta) as normal_delta from events group by at),running as(select at,sum(delta) over(order by at) as n,sum(normal_delta) over(order by at) as normal_n from grouped) select max(n)::int as all_closed,max(normal_n)::int as closed_under_1h from running`;
 assert.equal(peaks[0].all_closed,a.periods[name].allClosedConcurrency.max);
 assert.equal(peaks[0].closed_under_1h,a.periods[name].closedUnder1hConcurrency.max);
 const stamp=a.periods[name].closedUnder1hConcurrency.maxAt.slice(0,23).replace(' ','T')+'+08:00';
 const members=await q`select task_type,model,status,count(*)::int as tasks,min(extract(epoch from(finished_at-created_at))) as min_seconds,max(extract(epoch from(finished_at-created_at))) as max_seconds from generation_tasks where status in ('completed','failed','expired') and created_at<=${stamp}::timestamptz and finished_at>${stamp}::timestamptz and finished_at<=${d.meta.snapshot_at}::timestamptz and finished_at-created_at<=interval '1 hour' group by 1,2,3 order by tasks desc`;
 assert.equal(members.reduce((n,r)=>n+r.tasks,0),peaks[0].closed_under_1h);
 out.checks[name]={peaks:peaks[0],peakTime:stamp,members};
}
out.checks.providerLimits=await q`select status,coalesce(config->>'requestConcurrency','(code default 1)') as configured_concurrency,count(*)::int as providers from providers group by 1,2 order by 1,2`;
out.checks.recentLimitErrors=await q`select status_code,error_code,count(*)::int as requests from request_logs where created_at>=${new Date(Date.parse(d.meta.today_start)-30*86400000).toISOString()}::timestamptz and created_at<${d.meta.today_start}::timestamptz and (status_code=429 or error_code like '%concurrency%' or error_code like '%rpm%') group by 1,2 order by requests desc`;
out.checks.zeroDay=await q`select count(*)::int as task_count,(select count(*)::int from request_logs where created_at>='2026-10-31T16:00:00Z' and created_at<'2026-11-01T16:00:00Z') as request_count from generation_tasks where created_at>='2026-10-31T16:00:00Z' and created_at<'2026-11-01T16:00:00Z'`;
});
}finally{await s.end({timeout:5});}
out.result='SQL event sweep and point-in-time membership match local calculation';
await fs.writeFile(path.join(dir,'sql-verification.json'),JSON.stringify(out,null,2));console.log(JSON.stringify(out,null,2));
