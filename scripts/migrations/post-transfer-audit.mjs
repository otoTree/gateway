// Final read-only acceptance against the frozen source; never starts applications.
import fs from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';
import { createClient } from 'redis';

const [credentialsFile, directory] = process.argv.slice(2);
const root = path.resolve(directory);
const credentials = JSON.parse(await fs.readFile(credentialsFile, 'utf8'));
const guards = (await fs.readdir(root)).filter(n => /^guard-.*\.json$/.test(n)).sort();
const baseline = JSON.parse(await fs.readFile(path.join(root, guards[0]), 'utf8'));
const latest = JSON.parse(await fs.readFile(path.join(root, guards.at(-1)), 'utf8'));
const comparison = JSON.parse(await fs.readFile(path.join(root, 'pg-compare.json'), 'utf8'));
const redisVerification = JSON.parse(await fs.readFile(path.join(root, 'redis-verify-result.json'), 'utf8'));
const result = { at: new Date().toISOString(), mode: 'read-only', checks: {}, postgres: {}, redis: {} };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
result.checks.fullPgFingerprint = comparison.match === true;
for (const field of ['meta', 'accounts', 'ledger', 'tasks', 'outbox', 'tableCounters', 'pendingWorkers', 'cronJobs']) {
  result.checks[`sourceFrozen_${field}`] = equal(baseline.source[field], latest.source[field]);
}
result.checks.sourceNoClients = latest.source.sessions.length === 0;
for (const side of ['source', 'target']) {
  const sql = postgres(credentials[side].postgres, { max: 1, prepare: false, connect_timeout: 10,
    connection: { default_transaction_read_only: 'on', statement_timeout: '15000', lock_timeout: '2000', application_name: 'gateway-migration-acceptance-readonly' } });
  try {
    const item = result.postgres[side] = {};
    [item.meta] = await sql`select current_database() as database,pg_postmaster_start_time() as started_at,
      pg_is_in_recovery() as recovery,pg_database_size(current_database())::text as bytes`;
    item.accounts = await sql`select account_id,balance_credits::text,reserved_credits::text,billing_version::text,updated_at from credit_accounts order by account_id`;
    item.ledger = await sql`select status,count(*)::text as rows,max(sequence)::text as sequence,max(updated_at) as last_update from credit_ledger group by status order by status`;
    item.tasks = await sql`select status,stage,billing_status,count(*)::text as rows,max(updated_at) as last_update from generation_tasks group by 1,2,3 order by 1,2,3`;
    item.outbox = await sql`select count(*)::text as rows,max(sequence)::text as sequence,max(updated_at) as last_update,count(*) filter(where processed_at is null)::text as pending from config_change_outbox`;
    item.invalidIndexes = await sql`select n.nspname as schema,c.relname as name from pg_index i
      join pg_class c on c.oid=i.indexrelid join pg_namespace n on n.oid=c.relnamespace
      where n.nspname in ('public','drizzle') and (not i.indisvalid or not i.indisready) order by 1,2`;
    item.otherClients = await sql`select application_name,state,count(*)::int as count from pg_stat_activity
      where datname=current_database() and pid<>pg_backend_pid() and backend_type='client backend' group by 1,2 order by 1,2`;
    result.checks[`${side}Primary`] = item.meta.database === 'gateway' && item.meta.recovery === false;
    result.checks[`${side}ValidIndexes`] = item.invalidIndexes.length === 0;
    result.checks[`${side}NoOtherClients`] = item.otherClients.length === 0;
    const fingerprint = JSON.parse(await fs.readFile(path.join(root, `${side}-pg-fingerprint.json`), 'utf8'));
    result.checks[`${side}StableSinceFingerprint`] = item.meta.started_at.toISOString() === fingerprint.meta.started_at;
    for (const field of ['accounts','ledger','tasks','outbox']) {
      result.checks[`${side}Frozen_${field}`] = equal(baseline.source[field], item[field]);
    }
  } finally { await sql.end({ timeout: 3 }); }
  const r = createClient({ url: credentials[side].redis, socket: { connectTimeout: 10000, reconnectStrategy: false } });
  r.on('error', () => {});
  try {
    await r.connect();
    const pick = (value, fields) => Object.fromEntries(String(value).split(/\r?\n/).map(line => {
      const i = line.indexOf(':'); return [line.slice(0, i), line.slice(i + 1)];
    }).filter(([key]) => fields.includes(key)));
    result.redis[side] = { role: String((await r.sendCommand(['ROLE']))[0]),
      ...pick(await r.sendCommand(['INFO','server']), ['run_id','uptime_in_seconds']),
      ...pick(await r.sendCommand(['INFO','memory']), ['used_memory','maxmemory','maxmemory_policy']),
      ...pick(await r.sendCommand(['INFO','stats']), ['evicted_keys']) };
    result.checks[`${side}RedisPrimary`] = result.redis[side].role === 'master';
  } finally { if (r.isOpen) await r.quit(); }
}
const archive = JSON.parse(await fs.readFile(path.join(root, 'redis-export-result.json'), 'utf8'));
result.checks.redisVerified = redisVerification.strictDumpVerification === true && redisVerification.archived === archive.exported &&
  redisVerification.verified + redisVerification.expired === archive.exported;
result.checks.sourceRedisStable = result.redis.source.run_id === archive.source.runId;
result.checks.targetRedisStable = result.redis.target.run_id === redisVerification.targetRunId;
result.checks.targetRedisNoEvictions = result.redis.target.evicted_keys === '0';
result.match = Object.values(result.checks).every(Boolean);
const filename = `acceptance-${new Date().toISOString().replace(/[:.]/g,'-')}.json`;
await fs.writeFile(path.join(root, filename), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({file:filename,match:result.match,checks:result.checks,pgMeta:Object.fromEntries(Object.entries(result.postgres).map(([side,value])=>[side,value.meta]))},null,2));
if (!result.match) process.exitCode = 1;
