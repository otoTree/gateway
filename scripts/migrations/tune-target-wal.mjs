// Authorized target-only WAL tuning. No source connections or file deletion.
import fs from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';

const [credentialsFile, outputDirectory] = process.argv.slice(2);
const credentials = JSON.parse(await fs.readFile(credentialsFile, 'utf8'));
const target = new URL(credentials.target.postgres);
if (target.hostname !== 'dbconn.sealoshzh.site' || target.port !== '30667' || target.pathname !== '/gateway') throw Error('Target identity mismatch');
const output = path.resolve(outputDirectory);
const id = new Date().toISOString().replace(/[:.]/g, '-');
const file = path.join(output, `wal-tuning-change-${id}.json`);
const record = { at: new Date().toISOString(), endpoint: 'HZH ONEBEAT gateway', requested: { min_wal_size: '128MB', max_wal_size: '1GB' }, actions: [] };
const save = () => fs.writeFile(file, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
const sql = postgres(credentials.target.postgres, { max: 1, prepare: false, connect_timeout: 10,
  connection: { statement_timeout: '15000', lock_timeout: '2000', application_name: 'gateway-authorized-wal-tuning' } });
let changed = false;
const settings = async connection => connection`select name,setting,unit,source,sourcefile,pending_restart from pg_settings
  where name in ('min_wal_size','max_wal_size','wal_keep_size','checkpoint_timeout','archive_mode','fsync','full_page_writes','synchronous_commit') order by name`;
try {
  [record.health] = await sql`select current_database() as database,pg_is_in_recovery() as recovery,pg_postmaster_start_time() as started_at`;
  if (record.health.database !== 'gateway' || record.health.recovery) throw Error('Target is not an independent primary');
  record.before = await settings(sql);
  record.previousOverrides = await sql`select name,setting from pg_file_settings where name in ('min_wal_size','max_wal_size') and sourcefile like '%/postgresql.auto.conf' order by seqno`;
  [record.archiveCommandBefore] = await sql`select encode(sha256(convert_to(current_setting('archive_command'),'UTF8')),'hex') as hash`;
  [record.walBefore] = await sql`select count(*)::int as files,coalesce(sum(size),0)::text as bytes from pg_ls_waldir()`;
  await save();
  await sql.unsafe("ALTER SYSTEM SET min_wal_size = '128MB'");
  changed = true;
  record.actions.push({ action: 'ALTER SYSTEM SET min_wal_size', value: '128MB', at: new Date().toISOString() });
  await save();
  await sql.unsafe("ALTER SYSTEM SET max_wal_size = '1GB'");
  record.actions.push({ action: 'ALTER SYSTEM SET max_wal_size', value: '1GB', at: new Date().toISOString() });
  const [reload] = await sql`select pg_reload_conf() as accepted`;
  if (!reload.accepted) throw Error('Reload not accepted');
  record.actions.push({ action: 'pg_reload_conf', accepted: true, at: new Date().toISOString() });
  await save();
} catch (e) {
  record.error = { code: e.code ?? 'change_failed', message: e.message };
  if (changed) {
    record.rollback = [];
    for (const name of ['min_wal_size','max_wal_size']) {
      const previous = record.previousOverrides.filter(x => x.name === name).at(-1);
      try {
        if (previous) await sql.unsafe(`ALTER SYSTEM SET ${name} = '${previous.setting.replaceAll("'", "''")}'`);
        else await sql.unsafe(`ALTER SYSTEM RESET ${name}`);
        record.rollback.push({ name, restored: true });
      } catch (rollbackError) { record.rollback.push({ name, restored: false, code: rollbackError.code }); }
    }
    await sql`select pg_reload_conf()`;
  }
  await save();
  console.error(JSON.stringify({ file, error: record.error, rollback: record.rollback }));
  process.exitCode = 1;
} finally { await sql.end({ timeout: 3 }); }
if (record.error) process.exit();

const verify = postgres(credentials.target.postgres, { max: 1, prepare: false, connect_timeout: 10,
  connection: { default_transaction_read_only: 'on', statement_timeout: '10000', application_name: 'gateway-wal-tuning-verification-readonly' } });
try {
  record.after = await settings(verify);
  [record.archiveCommandAfter] = await verify`select encode(sha256(convert_to(current_setting('archive_command'),'UTF8')),'hex') as hash`;
  [record.healthAfter] = await verify`select pg_is_in_recovery() as recovery,pg_postmaster_start_time() as started_at`;
  const values = Object.fromEntries(record.after.map(x => [x.name, x.setting]));
  const untouched = record.before.filter(x => !['min_wal_size','max_wal_size'].includes(x.name));
  record.checks = {
    minWal128MB: values.min_wal_size === '128', maxWal1024MB: values.max_wal_size === '1024',
    noPendingRestart: record.after.every(x => !x.pending_restart),
    otherSettingsUnchanged: untouched.every(x => values[x.name] === x.setting),
    archiveCommandUnchanged: record.archiveCommandBefore.hash === record.archiveCommandAfter.hash,
    noRestart: record.health.started_at.toISOString() === record.healthAfter.started_at.toISOString(),
    primary: record.healthAfter.recovery === false
  };
  record.success = Object.values(record.checks).every(Boolean);
  record.verifiedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ file, success: record.success, checks: record.checks, after: record.after }, null, 2));
  if (!record.success) process.exitCode = 1;
} finally { await verify.end({ timeout: 3 }); }
