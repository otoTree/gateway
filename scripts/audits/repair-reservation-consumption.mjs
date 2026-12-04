// Narrow, append-only incident repair. No app startup, migrations, upstream calls or task edits.
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';

export const ACCOUNT = 'acct_06d99cc0046c4f05a1bd42fb8d656869';
export const FIXES = [
  { source: 'ledger_cd3fe5880b9045b7b98a65f59666162d', request: 'apireq_5722b8118bde4df28562f3f3d217bd1b', task: 'task_e0269beeaf5641fbad0a611926be3ab3', amount: '1080.000000000', type: 'release', balance: '0.000000000', status: 'failed', billing: 'released', captured: '0.000000000' },
  { source: 'ledger_9c983fac9ae44cdda4af7980c0f291d9', request: 'apireq_439c7e4a4c864b9d9f0f69920e10c631', task: 'img_087c51ff38a34cad87945b1f402c09a8', amount: '7.500000000', type: 'capture', balance: '-7.500000000', status: 'completed', billing: 'captured', captured: '7.500000000' }
];
const nanos = value => {
  if (!/^-?\d+(\.\d{1,9})?$/.test(String(value))) throw new Error('Invalid exact credit value');
  const [whole, fraction = ''] = String(value).replace(/^-/, '').split('.');
  return (String(value).startsWith('-') ? -1n : 1n) * (BigInt(whole) * 1000000000n + BigInt(fraction.padEnd(9, '0')));
};
const equal = (a, b) => nanos(a) === nanos(b);
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
const key = f => `repair:reservation-consumption:${f.source}`;
// postgres.js infers JSONB parameters and may encode a pre-serialized value again.
// Accept the two existing receipt strings without rewriting applied ledger rows.
const repairMetadata = value => typeof value === 'string' ? JSON.parse(value) : value;

// query returns rows; caller must provide one transaction. Lock order: account only;
// do not acquire task/token locks while a live settlement may wait on this account.
export async function repair(query, { apply = false } = {}) {
  const [before] = await query(`select * from credit_accounts where account_id=$1${apply ? ' for update' : ''}`, [ACCOUNT]);
  requireThat(before, 'Target credit account missing');
  async function verifyAccount() {
    const [state] = await query(`select c.balance_credits::text as balance, c.reserved_credits::text as reserved,
      coalesce(sum(l.balance_delta_credits) filter(where l.status='applied'),0)::text as ledger_balance,
      coalesce(sum(l.reserved_delta_credits) filter(where l.status='applied'),0)::text as ledger_reserved,
      count(*) filter(where l.status<>'applied')::int as unsettled
      from credit_accounts c left join credit_ledger l on l.account_id=c.account_id
      where c.account_id=$1 group by c.account_id,c.balance_credits,c.reserved_credits`, [ACCOUNT]);
    requireThat(state.unsettled === 0, 'Non-applied ledger present');
    requireThat(equal(state.balance, state.ledger_balance) && equal(state.reserved, state.ledger_reserved), 'Account differs from applied ledger sums');
  }
  await verifyAccount();
  const plan = [];
  for (const f of FIXES) {
    const [source] = await query('select * from credit_ledger where id=$1', [f.source]);
    requireThat(source && source.account_id === ACCOUNT && source.api_request_id === f.request && source.task_id === f.task && source.status === 'applied' && source.entry_type === f.type && equal(source.amount_credits, f.amount) && equal(source.balance_delta_credits, f.balance) && equal(source.reserved_delta_credits, `-${f.amount}`), `Source changed: ${f.source}`);
    const [task] = await query('select status,billing_status,captured_credits::text from generation_tasks where id=$1 and account_id=$2 and api_request_id=$3', [f.task, ACCOUNT, f.request]);
    requireThat(task && task.status === f.status && task.billing_status === f.billing && equal(task.captured_credits, f.captured), `Historical task changed: ${f.task}`);
    const [existing] = await query('select * from credit_ledger where idempotency_key=$1', [key(f)]);
    if (existing) requireThat(existing.account_id === ACCOUNT && existing.api_request_id === f.request && existing.task_id === f.task && existing.status === 'applied' && existing.entry_type === 'reserve' && equal(existing.amount_credits, f.amount) && equal(existing.reserved_delta_credits, f.amount) && equal(existing.balance_delta_credits, '0') && repairMetadata(existing.metadata)?.sourceLedgerId === f.source, `Conflicting repair key: ${f.source}`);
    const [net] = await query("select coalesce(sum(reserved_delta_credits),0)::text as reserved from credit_ledger where account_id=$1 and api_request_id=$2 and status='applied'", [ACCOUNT, f.request]);
    requireThat(equal(net.reserved, existing ? '0' : `-${f.amount}`), `Request reservation net changed: ${f.request}`);
    plan.push({ ...f, sourceToken: source.api_token_id, idempotencyKey: key(f), action: existing ? 'already_applied' : 'append_correction', existingId: existing?.id ?? null });
  }
  const inserted = [];
  if (apply) {
    for (const f of plan.filter(f => f.action === 'append_correction')) {
      const [after] = await query(`update credit_accounts set reserved_credits=reserved_credits+$2::numeric,
        billing_version=billing_version+1,billing_synced_at=now(),updated_at=now()
        where account_id=$1 returning *`, [ACCOUNT, f.amount]);
      const metadata = { repair: 'reservation-consumption-v1', sourceLedgerId: f.source, reason: 'Reverse duplicate reservation consumption only; preserve all historical balance charges', balanceUnchanged: true };
      const [entry] = await query(`insert into credit_ledger
        (id,transaction_id,account_id,task_id,api_token_id,api_request_id,entry_type,amount_credits,
         balance_delta_credits,reserved_delta_credits,balance_after_credits,reserved_after_credits,
         account_version,status,idempotency_key,reason,metadata,applied_at,attempt_count,created_at,updated_at)
        values ($1,$2,$3,$4,$5,$6,'reserve',$7::numeric,0,$7::numeric,$8::numeric,$9::numeric,$10::bigint,
         'applied',$11,'Correction of duplicate reservation consumption',$12::text::jsonb,now(),1,now(),now()) returning *`,
      [`ledger_${randomUUID().replaceAll('-', '')}`, f.request, ACCOUNT, f.task, f.sourceToken, f.request,
        f.amount, after.balance_credits, after.reserved_credits, after.billing_version, f.idempotencyKey, JSON.stringify(metadata)]);
      await query(`insert into billing_monthly_summaries(account_id,period,entry_count,captured_credits,created_at,updated_at)
        values ($1,to_char(now() at time zone 'UTC','YYYY-MM'),1,0,now(),now())
        on conflict(account_id,period) do update set entry_count=billing_monthly_summaries.entry_count+1,updated_at=now()`, [ACCOUNT]);
      inserted.push(entry);
    }
    await verifyAccount();
    for (const f of FIXES) {
      const [net] = await query("select sum(reserved_delta_credits)::text as reserved from credit_ledger where account_id=$1 and api_request_id=$2 and status='applied'", [ACCOUNT, f.request]);
      requireThat(equal(net.reserved, '0'), 'Post-repair request net is not zero');
    }
  }
  const [after] = await query('select * from credit_accounts where account_id=$1', [ACCOUNT]);
  requireThat(equal(before.balance_credits, after.balance_credits), 'Repair unexpectedly changed balance');
  const [meta] = await query('select now() as snapshot_at,current_database() as database');
  return { mode: apply ? 'applied' : 'dry_run_read_only', meta, before, plan, inserted, after };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const apply = process.argv.includes('--apply');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  const output = path.resolve(process.env.REPAIR_RECEIPT ?? `output/completed-reserved-20261123/repair-${apply ? 'execution' : 'dry-run'}.json`);
  await fs.mkdir(path.dirname(output), { recursive: true });
  if (apply) await fs.writeFile(`${output}.intent`, JSON.stringify({ startedAt: new Date().toISOString(), account: ACCOUNT, sources: FIXES.map(f => f.source) }, null, 2), { flag: 'wx', mode: 0o600 });
  const sql = postgres(process.env.DATABASE_URL, { max: 1, prepare: false, connect_timeout: 15,
    connection: { default_transaction_read_only: apply ? 'off' : 'on', statement_timeout: '15000', lock_timeout: '2000', application_name: `reservation-consumption-repair-${apply ? 'apply' : 'readonly'}` } });
  try {
    const receipt = await sql.begin(apply ? 'isolation level read committed' : 'isolation level repeatable read read only', q => repair((text, params) => q.unsafe(text, params), { apply }));
    await fs.writeFile(output, JSON.stringify(receipt, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ output, mode: receipt.mode, inserted: receipt.inserted.map(e => ({ id: e.id, reserved: e.reserved_delta_credits, balance: e.balance_delta_credits })), before: receipt.before, after: receipt.after }, null, 2));
  } finally { await sql.end({ timeout: 5 }); }
}
