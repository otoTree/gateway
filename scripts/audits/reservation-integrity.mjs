// Production-safe inventory: server-enforced read-only; no application bootstrap.
import postgres from 'postgres';
import fs from 'node:fs/promises';
import path from 'node:path';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
const directory = path.resolve(process.env.AUDIT_OUTPUT_DIR ?? 'output/completed-reserved-20261123');
const sql = postgres(process.env.DATABASE_URL, {
  max: 1, prepare: false, connect_timeout: 15,
  connection: { default_transaction_read_only: 'on', statement_timeout: '20000', lock_timeout: '2000', application_name: 'reservation-integrity-readonly' }
});
let report;
try {
  report = await sql.begin('isolation level repeatable read read only', async q => {
    const [meta] = await q`select now() as snapshot_at, current_setting('transaction_read_only') as read_only`;
    const overReleased = await q`
      with net as (
        select account_id, api_request_id, sum(reserved_delta_credits) as net,
          sum(reserved_delta_credits) filter(where reserved_delta_credits > 0) as original_reserves,
          sum(-reserved_delta_credits) filter(where reserved_delta_credits < 0) as consumed,
          min(created_at) as first_at, max(created_at) as last_at
        from credit_ledger where status='applied' and api_request_id is not null
        group by account_id, api_request_id having sum(reserved_delta_credits) < 0
      ) select n.*, t.id as task_id, t.model, t.status, t.billing_status, t.estimated_credits::text, t.captured_credits::text
        from net n left join generation_tasks t on t.api_request_id=n.api_request_id order by net`;
    const ids = [...new Set(overReleased.map(row => row.api_request_id))];
    const offendingLedger = ids.length ? await q`
      select id, sequence, account_id, task_id, api_request_id, entry_type, status,
        amount_credits::text, reserved_delta_credits::text, balance_delta_credits::text,
        reserved_after_credits::text, idempotency_key, reason, created_at, applied_at
      from credit_ledger where api_request_id in ${q(ids)} order by sequence` : [];
    const openByStage = await q`
      select task_type, status, stage, billing_status, count(*)::int as tasks,
        count(*) filter(where created_at < now()-interval '24 hours')::int as older_than_day,
        sum(estimated_credits)::text as estimated_credits, min(created_at) as oldest
      from generation_tasks where billing_status='reserved' group by 1,2,3,4 order by tasks desc`;
    const completedZero = await q`
      select id, account_id, api_request_id, model, provider, billing_status,
        estimated_credits::text, captured_credits::text, output_tokens::text,
        pricing_rule_snapshot->>'pricingMode' as pricing_mode,
        pricing_rule_snapshot->>'outputCreditsPerMillionTokens' as output_rate,
        billing_multiplier::text, response_payload->'usage' as usage, error_code, created_at, finished_at
      from generation_tasks where status='completed' and captured_credits=0 order by created_at desc limit 500`;
    const staleTasks = await q`
      select id, account_id, api_request_id, task_type, model, provider, provider_task_id,
        status, stage, billing_status, estimated_credits::text, captured_credits::text,
        error_code, created_at, updated_at, finished_at
      from generation_tasks where billing_status='reserved' and created_at < now()-interval '24 hours'
      order by created_at`;
    const orphanReserves = await q`
      with net as (
        select account_id, api_request_id, sum(reserved_delta_credits) as net,
          min(created_at) as first_at, max(created_at) as last_at
        from credit_ledger where status='applied' and api_request_id is not null
        group by account_id, api_request_id having sum(reserved_delta_credits)>0
      ) select n.*, r.status as request_status, r.error_code, r.generation_task_id
        from net n left join generation_tasks t on t.api_request_id=n.api_request_id
        left join request_logs r on r.id=n.api_request_id where t.id is null order by net desc`;
    return { meta, overReleased, offendingLedger, openByStage, completedZero, staleTasks, orphanReserves };
  });
} finally { await sql.end({ timeout: 5 }); }
await fs.mkdir(directory, { recursive: true });
await fs.writeFile(path.join(directory, 'integrity.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ meta: report.meta, overReleased: report.overReleased, openByStage: report.openByStage,
  completedZero: report.completedZero.length, orphanReserves: report.orphanReserves }, null, 2));
