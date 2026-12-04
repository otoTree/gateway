// Read-only migration inventory. No replication, dumps, writes, or app bootstrap.
// Usage: DATABASE_URL=... REDIS_URL=... node scripts/audits/migration-preflight.mjs
import postgres from 'postgres';
import { createClient } from 'redis';

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
if (!databaseUrl || !redisUrl) throw new Error('DATABASE_URL and REDIS_URL are required.');
const prefix = process.env.REDIS_KEY_PREFIX ?? 'gateway';
const sql = postgres(databaseUrl, {
  max: 1, connect_timeout: 10, idle_timeout: 5, prepare: false,
  connection: { default_transaction_read_only: 'on', statement_timeout: '15000', lock_timeout: '2000', application_name: 'migration-preflight-readonly' }
});
const redis = createClient({ url: redisUrl, socket: { connectTimeout: 10000, reconnectStrategy: false } });
redis.on('error', () => {});
const report = { startedAt: new Date().toISOString(), mode: 'read-only', prefix, checks: {}, errors: [] };
async function check(name, fn) {
  const start = performance.now();
  try { report.checks[name] = { elapsedMs: Math.round(performance.now() - start), result: await fn() }; report.checks[name].elapsedMs = Math.round(performance.now() - start); }
  catch (error) { report.errors.push({ check: name, code: String(error.code ?? 'check_failed') }); }
}
function parseInfo(raw, fields) {
  const values = Object.fromEntries(raw.split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => {
    const i = line.indexOf(':'); return [line.slice(0, i), line.slice(i + 1)];
  }));
  return Object.fromEntries(fields.filter(key => key in values).map(key => [key, values[key]]));
}
try {
  await check('postgres', () => sql.begin('isolation level repeatable read read only', async tx => {
    const meta = await tx`select now() as snapshot_at, current_database() as database, current_setting('server_version') as server_version, current_setting('transaction_read_only') as read_only, pg_database_size(current_database())::text as database_bytes`;
    const relations = await tx`select relname as table_name, n_live_tup::text as estimated_rows, pg_total_relation_size(relid)::text as total_bytes, pg_table_size(relid)::text as table_bytes from pg_stat_user_tables order by pg_total_relation_size(relid) desc`;
    const ledger = await tx`select status, count(*)::text as rows, min(created_at) as oldest, max(sequence)::text as max_sequence from credit_ledger group by status`;
    const tasks = await tx`select task_type, status, stage, billing_status, count(*)::text as rows, min(created_at) as oldest_created, max(updated_at) as latest_updated from generation_tasks group by task_type,status,stage,billing_status order by task_type,status,stage`;
    const requests = await tx`select status,count(*)::text as rows from request_logs group by status`;
    const traffic = await tx`select count(*)::text as requests_last_hour, count(*) filter(where created_at >= now()-interval '5 minutes')::text as requests_last_5_minutes from request_logs where created_at >= now()-interval '1 hour'`;
    const credits = await tx`select account_id,balance_credits::text,reserved_credits::text,billing_version::text from credit_accounts`;
    const artifacts = await tx`select count(*)::text as rows, coalesce(sum(bytes),0)::text as bytes, count(*) filter(where expires_at > now())::text as unexpired_rows, coalesce(sum(bytes) filter(where expires_at > now()),0)::text as unexpired_bytes from media_artifacts`;
    const outbox = await tx`select count(*)::text as total,count(*) filter(where processed_at is null)::text as pending from config_change_outbox`;
    const extensions = await tx`select extname,extversion from pg_extension order by extname`;
    const duration = await tx`select task_type,count(*)::text as samples,percentile_disc(0.95) within group(order by extract(epoch from(finished_at-created_at))) as p95_seconds,max(extract(epoch from(finished_at-created_at))) as max_seconds from generation_tasks where created_at >= now()-interval '7 days' and status='completed' and finished_at is not null group by task_type`;
    // Account IDs stay in memory for comparison, never in the exported report.
    report._credits = credits;
    return { meta,relations,ledger,tasks,requests,traffic,creditAccounts: credits.length,artifacts,outbox,extensions,duration };
  }));
  await redis.connect();
  await check('redisServer', async () => parseInfo(await redis.info('server'), ['redis_version','redis_mode','uptime_in_seconds']));
  await check('redisMemory', async () => parseInfo(await redis.info('memory'), ['used_memory','used_memory_rss','used_memory_peak','maxmemory','maxmemory_policy','mem_fragmentation_ratio']));
  await check('redisPersistence', async () => parseInfo(await redis.info('persistence'), ['loading','rdb_bgsave_in_progress','rdb_last_bgsave_status','rdb_last_save_time','rdb_changes_since_last_save','aof_enabled','aof_rewrite_in_progress','aof_last_write_status','aof_current_size','aof_base_size']));
  await check('redisKeyspace', async () => ({ dbsize: await redis.dbSize(), info: parseInfo(await redis.info('keyspace'), Array.from({length:16},(_,i)=>`db${i}`)) }));
  await check('redisBacklogs', async () => {
    const results = {};
    for (const suffix of ['billing:dirty','billing:projections','usage:dirty']) {
      const key = `${prefix}:${suffix}`; const type = await redis.type(key);
      results[suffix] = { type, count: type === 'set' ? await redis.sCard(key) : type === 'none' ? 0 : null };
    }
    const key = `${prefix}:billing:health`; const type = await redis.type(key);
    if (type === 'hash') {
      const h = await redis.hGetAll(key);
      results.health = Object.fromEntries(['status','pendingCount','oldestPendingMs','checkedAt'].filter(k => k in h).map(k=>[k,h[k]]));
    } else results.health = { type };
    return results;
  });
  await check('crossStoreAccounts', async () => {
    let initialized = 0, missing = 0, mismatched = 0;
    function nanos(v) { const [a,b=''] = v.replace(/^[-+]/,'').split('.'); return (BigInt(a)*1000000000n+BigInt((b+'000000000').slice(0,9)))*(v.startsWith('-')?-1n:1n); }
    for (const account of report._credits ?? []) {
      const key = `${prefix}:billing:account:${account.account_id}`;
      const type = await redis.type(key);
      if (type === 'none') { missing++; continue; }
      if (type !== 'hash') { mismatched++; continue; }
      const r = await redis.hGetAll(key);
      if (!r.initialized) { missing++; continue; }
      initialized++;
      if (r.balanceNanos !== nanos(account.balance_credits).toString() || r.reservedNanos !== nanos(account.reserved_credits).toString() || r.version !== account.billing_version) mismatched++;
    }
    return { initialized,missing,mismatched, note: 'Live comparison is not atomic across stores. Missing keys do not prove BILLING_ENGINE; verify deployed environment.' };
  });
} catch(error) { report.errors.push({check:'connection',code:String(error.code ?? 'connection_failed')}); }
finally {
  delete report._credits;
  await Promise.allSettled([sql.end({timeout:5}), redis.isOpen ? redis.quit() : Promise.resolve()]);
}
report.finishedAt = new Date().toISOString();
console.log(JSON.stringify(report,null,2));
if (report.errors.length) process.exitCode = 2;
