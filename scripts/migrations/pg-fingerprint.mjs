// Full business-row fingerprints without exposing row contents. Does not start the app.
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';

export async function fingerprint(url, { schemas = ['public', 'drizzle'], migrationId, onProgress } = {}) {
  if (!url || !migrationId) throw new Error('Database URL and migration ID required');
  const sql = postgres(url, { max: 1, prepare: false, connect_timeout: 10,
    connection: { default_transaction_read_only: 'on', statement_timeout: '600000', lock_timeout: '5000',
      application_name: 'gateway-migration-fingerprint-readonly', TimeZone: 'UTC', DateStyle: 'ISO, YMD',
      IntervalStyle: 'postgres', extra_float_digits: '3', bytea_output: 'hex' } });
  const mask = (1n << 256n) - 1n;
  try {
    return await sql.begin('isolation level repeatable read read only', async tx => {
      const [meta] = await tx`select now() as captured_at, current_database() as database,
        current_setting('server_version') as version, pg_postmaster_start_time() as started_at,
        pg_is_in_recovery() as in_recovery, current_setting('transaction_read_only') as read_only`;
      const tables = await tx`select n.nspname as schema, c.relname as name from pg_class c
        join pg_namespace n on n.oid=c.relnamespace
        where n.nspname = any(${schemas}::text[]) and c.relkind in ('r','p')
        and not c.relispartition and not exists (select 1 from pg_depend d where d.classid='pg_class'::regclass
          and d.objid=c.oid and d.deptype='e') order by n.nspname,c.relname`;
      const result = [];
      for (const table of tables) {
        const columns = await tx`select column_name,data_type,udt_schema,udt_name,is_nullable,column_default,
          is_identity,identity_generation,is_generated,generation_expression from information_schema.columns
          where table_schema=${table.schema} and table_name=${table.name} order by ordinal_position`;
        let count = 0n, sum = 0n, sumSquares = 0n;
        // Bounded cursor: no global sort/hash on the memory-constrained source.
        // Same SHA256 as the former client-side implementation; only hashes cross the network.
        for await (const rows of tx`select encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') as row_hash from ${tx(table.schema)}.${tx(table.name)} t`.cursor(1000)) {
          for (const row of rows) {
            const h = BigInt('0x' + row.row_hash);
            sum = (sum + h) & mask; sumSquares = (sumSquares + h * h) & mask; count++;
          }
        }
        result.push({ ...table, columns, count: count.toString(), sum: sum.toString(16).padStart(64, '0'), sumSquares: sumSquares.toString(16).padStart(64, '0') });
        onProgress?.({table:table.name,count:count.toString()});
      }
      const sequences = await tx`select schemaname,sequencename,data_type,start_value,min_value,max_value,increment_by,cycle,cache_size,last_value::text
        from pg_sequences where schemaname=any(${schemas}::text[]) order by schemaname,sequencename`;
      const constraints = await tx`select n.nspname as schema,c.relname as table_name,x.conname,x.contype,
        pg_get_constraintdef(x.oid,true) as definition,x.convalidated from pg_constraint x
        join pg_class c on c.oid=x.conrelid join pg_namespace n on n.oid=c.relnamespace
        where n.nspname=any(${schemas}::text[]) order by n.nspname,c.relname,x.conname`;
      const indexes = await tx`select schemaname,tablename,indexname,indexdef from pg_indexes
        where schemaname=any(${schemas}::text[]) order by schemaname,tablename,indexname`;
      const extensions = await tx`select extname,extversion from pg_extension order by extname`;
      const seqState = [];
      for (const s of sequences) {
        const [state] = await tx`select last_value::text,is_called from ${tx(s.schemaname)}.${tx(s.sequencename)}`;
        seqState.push({ ...s, ...state });
      }
      const [end] = await tx`select pg_postmaster_start_time() as started_at`;
      if (String(meta.started_at) !== String(end.started_at)) throw new Error('Source restarted');
      return { format: 'gateway-pg-fingerprint-v1', migrationId, schemas, meta, tables: result, sequences: seqState, constraints, indexes, extensions };
    });
  } finally { await sql.end({ timeout: 5 }); }
}
export function compare(a, b) {
  if (a.format !== 'gateway-pg-fingerprint-v1' || b.format !== a.format || a.migrationId !== b.migrationId) throw new Error('Snapshot identity mismatch');
  const checks = {};
  for (const field of ['schemas','tables','sequences','constraints','indexes','extensions']) checks[field] = JSON.stringify(a[field]) === JSON.stringify(b[field]);
  return { migrationId: a.migrationId, match: Object.values(checks).every(Boolean), checks,
    note: 'All selected business fields hashed; sequence values and schema metadata compared. Views/functions/triggers/ACL/roles require reviewed dump TOC/schema rehearsal.' };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === 'compare' && process.argv.length === 5) {
      const report = compare(JSON.parse(await fs.readFile(process.argv[3])), JSON.parse(await fs.readFile(process.argv[4])));
      console.log(JSON.stringify(report, null, 2)); if (!report.match) process.exitCode = 1;
    } else if (process.argv[2] === 'snapshot' && process.argv[3]) {
      const schemas = (process.env.PG_BUSINESS_SCHEMAS ?? 'public,drizzle').split(',');
      const report = await fingerprint(process.env.MIGRATION_DATABASE_URL, { schemas, migrationId: process.env.MIGRATION_ID });
      await fs.writeFile(process.argv[3], JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ file: process.argv[3], tables: report.tables.length, capturedAt: report.meta.captured_at }));
    } else { console.error('Usage: pg-fingerprint.mjs snapshot FILE | compare SOURCE.json TARGET.json'); process.exitCode = 2; }
  } catch { console.error('PostgreSQL fingerprint FAILED. No writes were performed. Check credentials, permissions, schemas and timeouts.'); process.exitCode = 1; }
}
