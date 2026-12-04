// Read-only workload inventory. Writes sanitized local evidence only.
import postgres from 'postgres';
import fs from 'node:fs/promises';
import path from 'node:path';
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const dir=path.resolve(process.env.AUDIT_OUTPUT_DIR ?? 'output/task-throughput-20261106');
const sql=postgres(process.env.DATABASE_URL,{max:1,prepare:false,connect_timeout:15,connection:{default_transaction_read_only:'on',statement_timeout:'30000',lock_timeout:'2000',application_name:'task-throughput-readonly'}});
let data;
try {
  data=await sql.begin('isolation level repeatable read read only',async q=>{
    const [meta]=await q`select now() as snapshot_at,(date_trunc('day',now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai') as today_start,((date_trunc('day',now() at time zone 'Asia/Shanghai')-interval '30 days') at time zone 'Asia/Shanghai') as window_start,current_setting('transaction_read_only') as read_only`;
    const from=meta.window_start,cut=meta.snapshot_at;
    const tasks=await q`select task_type,model,status,stage,billing_status,created_at,started_at,finished_at,updated_at,(provider_task_id is not null and provider_task_id <> '') as has_provider_task_id from generation_tasks where created_at <= ${cut} and (created_at >= ${from} or finished_at >= ${from} or status in ('queued','processing')) order by created_at`;
    const dailyCreated=await q`select (created_at at time zone 'Asia/Shanghai')::date::text as day,task_type,count(*)::int as tasks,count(*) filter(where status='completed')::int as completed,count(*) filter(where status in ('failed','expired'))::int as failed,count(*) filter(where status in ('queued','processing'))::int as unfinished from generation_tasks where created_at >= ${from} and created_at <= ${cut} group by 1,2 order by 1,2`;
    const dailyFinished=await q`select (finished_at at time zone 'Asia/Shanghai')::date::text as day,task_type,count(*)::int as ended,count(*) filter(where status='completed')::int as completed,count(*) filter(where status in ('failed','expired'))::int as failed from generation_tasks where finished_at >= ${from} and finished_at <= ${cut} and status in ('completed','failed','expired') group by 1,2 order by 1,2`;
    const requests=await q`select (created_at at time zone 'Asia/Shanghai')::date::text as day,protocol,capability,status,count(*)::int as requests,count(*) filter(where error_code like '%concurrency%' or error_code like '%rpm%' or status_code=429)::int as limited from request_logs where created_at >= ${from} and created_at <= ${cut} group by 1,2,3,4 order by 1,2,3,4`;
    const hourly=await q`select to_char(created_at at time zone 'Asia/Shanghai','YYYY-MM-DD HH24:00') as hour,task_type,count(*)::int as tasks from generation_tasks where created_at >= ${from} and created_at <= ${cut} group by 1,2 order by 1,2`;
    const tokenLimits=await q`select status,rate_limit->>'concurrency' as concurrency,rate_limit->>'rpm' as rpm,count(*)::int as tokens from api_tokens group by 1,2,3 order by 1,2,3`;
    const totals=await q`select task_type,status,count(*)::int as tasks from generation_tasks group by 1,2 order by 1,2`;
    return {meta,tasks,dailyCreated,dailyFinished,requests,hourly,tokenLimits,totals};
  });
}finally{await sql.end({timeout:5});}
await fs.mkdir(dir,{recursive:true});
await fs.writeFile(path.join(dir,'source.json'),JSON.stringify(data,null,2));
console.log(JSON.stringify({snapshot:data.meta,tasksFetched:data.tasks.length,dailyGroups:data.dailyCreated.length,output:path.join(dir,'source.json')}));
