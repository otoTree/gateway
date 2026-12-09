// Lightweight read-only inventory. No app startup or database/Redis mutations.
import fs from 'node:fs/promises';
import postgres from 'postgres';
import { createClient } from 'redis';
const credentials = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
const report = { checkedAt: new Date().toISOString(), mode: 'read-only', endpoints: {} };
for (const side of ['source', 'target']) {
  const input = credentials[side];
  const p = postgres(input.postgres, { max: 1, prepare: false, connect_timeout: 10,
    connection: { default_transaction_read_only: 'on', statement_timeout: '10000', lock_timeout: '2000', application_name: 'gateway-migration-endpoints-readonly' } });
  const r = createClient({ url: input.redis, socket: { reconnectStrategy: false, connectTimeout: 10000 } });
  r.on('error', () => {});
  const item = report.endpoints[side] = {};
  try {
    [item.postgres] = await p`select current_database() as database, current_setting('server_version') as version,
      pg_is_in_recovery() as recovery, pg_postmaster_start_time() as started_at,
      pg_database_size(current_database())::text as database_bytes, current_setting('transaction_read_only') as read_only`;
    item.tables = await p`select n.nspname as schema,c.relname as name,c.relkind as kind from pg_class c
      join pg_namespace n on n.oid=c.relnamespace where c.relkind in ('r','p','f','m')
      and n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_toast%'
      and n.nspname not like 'pg_temp%' and not exists(select 1 from pg_depend d
        where d.classid='pg_class'::regclass and d.objid=c.oid and d.deptype='e') order by 1,2`;
    item.extensions = await p`select extname,extversion from pg_extension order by extname`;
    if (side === 'source' && item.tables.some(t => t.schema === 'public' && t.name === 'media_artifacts')) {
      [item.media] = await p`select count(*)::text as total,coalesce(sum(bytes),0)::text as recorded_bytes,
        count(*) filter(where expires_at>now())::text as currently_valid,
        max(created_at) as newest_created,max(expires_at) as latest_expiry from media_artifacts`;
    }
  } catch (e) { item.pgError = String(e.code ?? 'connection_or_query_failed'); }
  finally { await p.end({ timeout: 3 }); }
  try {
    await r.connect();
    const role = await r.sendCommand(['ROLE']);
    const pick = (s, fields) => Object.fromEntries(String(s).split(/\r?\n/).map(l => {const i=l.indexOf(':');return [l.slice(0,i),l.slice(i+1)];}).filter(([k])=>fields.includes(k)));
    item.redis = { role: String(role[0]), db0Keys: await r.dbSize(),
      ...pick(await r.sendCommand(['INFO','server']), ['redis_version','redis_mode','run_id','uptime_in_seconds']),
      ...pick(await r.sendCommand(['INFO','memory']), ['used_memory','maxmemory','maxmemory_policy']),
      ...pick(await r.sendCommand(['INFO','keyspace']), Array.from({length:16},(_,i)=>`db${i}`)) };
  } catch (e) { item.redisError = String(e.code ?? 'connection_or_query_failed'); }
  finally { if (r.isOpen) await r.quit(); }
}
await fs.writeFile(process.argv[3], JSON.stringify(report, null, 2)+'\n', {mode:0o600});
console.log(JSON.stringify(report,null,2));
