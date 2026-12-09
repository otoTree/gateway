// Ordinary Redis commands only. No replication, persistence triggers or deletion.
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createGzip, createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createClient, RESP_TYPES } from 'redis';

const binary = { typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer } };
const sha = value => createHash('sha256').update(value).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
class MigrationGuardError extends Error {}
const must = (condition, message) => { if (!condition) throw new MigrationGuardError(message); };
async function fileHash(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}
async function connect(url, db) {
  must(url && /^rediss?:\/\//.test(url), 'Redis URL required');
  const r = createClient({ url, commandOptions: binary, socket: { reconnectStrategy: false, connectTimeout: 10000 } });
  r.on('error', () => {});
  try { await r.connect(); await r.sendCommand(['SELECT', String(db)]); return r; }
  catch (e) { if (r.isOpen) r.destroy(); throw e; }
}
async function serverTime(r) {
  const t = await r.sendCommand(['TIME']);
  const ms = Number(t[0]) * 1000 + Math.floor(Number(t[1]) / 1000);
  must(Math.abs(ms - Date.now()) < 1000, 'Redis/client clock skew >= 1 second');
  return ms;
}
async function identity(r) {
  const info = String(await r.sendCommand(['INFO', 'server']));
  const get = name => new RegExp(`^${name}:(.*)$`, 'm').exec(info)?.[1].trim();
  const role = await r.sendCommand(['ROLE']);
  must(String(role[0]) === 'master', 'Endpoint must already be an independent primary');
  must(get('redis_mode') === 'standalone', 'Only standalone Redis supported');
  must(get('run_id'), 'Missing Redis identity');
  await serverTime(r);
  return { runId: get('run_id'), version: get('redis_version') };
}
async function atomic(r, commands) {
  // Raw EXEC requires explicit Buffer type mapping with node-redis 5.12.
  const replies = await Promise.all([
    r.sendCommand(['MULTI']), ...commands.map(c => r.sendCommand(c)), r.sendCommand(['EXEC'], binary)
  ]);
  const values = replies.at(-1);
  must(Array.isArray(values) && values.length === commands.length, 'Invalid transaction result');
  must(!values.some(v => v instanceof Error), 'Redis read transaction failed');
  return values;
}
function options(input) {
  const o = { db: 0, prefix: 'gateway:', rate: 200, maxKeys: 1000000, maxPayloadBytes: 4 * 1024 * 1024, ...input };
  must(Number.isInteger(o.db) && o.db >= 0, 'Explicit nonnegative DB required');
  must(typeof o.prefix === 'string' && o.prefix.endsWith(':') && o.prefix.length > 1, 'Nonempty namespace ending in colon required');
  must(Number.isFinite(o.rate) && o.rate >= 1 && o.rate <= 600, 'rate must be 1..600 keys/second');
  must(o.file && o.migrationId, 'file and migrationId required');
  return o;
}
function decode(item, o) {
  must(typeof item.key === 'string' && typeof item.dump === 'string', 'Malformed archive record');
  const key = Buffer.from(item.key, 'base64'), payload = Buffer.from(item.dump, 'base64');
  must(key.toString('base64') === item.key && payload.toString('base64') === item.dump, 'Invalid base64');
  const prefix = Buffer.from(o.prefix);
  must(key.subarray(0, prefix.length).equals(prefix), 'Record outside permitted namespace');
  must(payload.length > 0 && payload.length <= o.maxPayloadBytes, 'Payload limit exceeded');
  must(sha(payload) === item.sha256, 'Record checksum mismatch');
  must(item.expiresAtMs === -1 || (Number.isSafeInteger(item.expiresAtMs) && item.expiresAtMs > 0), 'Invalid expiry');
  return { key, payload, expiresAtMs: item.expiresAtMs };
}
async function* records(file) {
  const input = createReadStream(file), gunzip = createGunzip();
  const piping = pipeline(input, gunzip); piping.catch(() => {});
  const lines = createInterface({ input: gunzip, crlfDelay: Infinity });
  try { for await (const line of lines) { must(line.length > 0, 'Empty archive line'); yield JSON.parse(line); } await piping; }
  finally { lines.close(); input.destroy(); gunzip.destroy(); }
}
async function validate(o) {
  const m = JSON.parse(await fs.readFile(`${o.file}.manifest.json`, 'utf8'));
  must(m.format === 'gateway-redis-transfer-v1' && m.complete === true, 'Missing completed manifest');
  must(m.migrationId === o.migrationId && m.db === o.db && m.prefix === o.prefix, 'Archive scope does not match');
  must(await fileHash(o.file) === m.sha256, 'Archive checksum mismatch');
  const seen = new Set(); let persistent = 0, expiring = 0;
  for await (const item of records(o.file)) {
    decode(item, o); must(!seen.has(item.key), 'Duplicate archive key'); seen.add(item.key);
    must(seen.size <= o.maxKeys, 'Key limit exceeded');
    if (item.expiresAtMs === -1) persistent++; else expiring++;
  }
  must(seen.size === m.exported && persistent === m.persistent && expiring === m.expiring, 'Manifest counts mismatch');
  return m;
}
export async function exportRedis(input) {
  const o = options(input);
  must(o.frozen === true, 'Export requires an externally verified writer freeze');
  // Reserve destination before any reads; never overwrite or resume an old archive.
  const lock = await fs.open(`${o.file}.lock`, 'wx', 0o600);
  let r;
  try {
    for (const p of [o.file, `${o.file}.partial`, `${o.file}.manifest.json`]) {
      try { await fs.access(p); throw new Error('Archive path already exists'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    r = await connect(o.url, o.db);
    const source = await identity(r), startedAt = new Date().toISOString();
    const gz = createGzip({ level: 3 });
    const writing = pipeline(gz, createWriteStream(`${o.file}.partial`, { flags: 'wx', mode: 0o600 }));
    writing.catch(() => {});
    const seen = new Set(); let cursor = '0', exported = 0, persistent = 0, expiring = 0, vanished = 0;
    const startedMs = Date.now();
    const pattern = o.prefix.replace(/[\\*?\[\]]/g, '\\$&') + '*';
    try {
      do {
        const response = await r.sendCommand(['SCAN', cursor, 'MATCH', pattern, 'COUNT', '100']);
        cursor = String(response[0]);
        const keys = response[1].filter(key => {
          must(Buffer.isBuffer(key), 'Binary key decoding failed');
          const id = key.toString('base64'); if (seen.has(id)) return false;
          seen.add(id); must(seen.size <= o.maxKeys, 'Key limit exceeded');
          return true;
        });
        for (let offset = 0; offset < keys.length; offset += 50) {
          const batch = keys.slice(offset, offset + 50);
          const values = await atomic(r, batch.flatMap(key => [['DUMP', key], ['PEXPIRETIME', key]]));
          for (let j = 0; j < batch.length; j++) {
            const payload = values[j * 2], expiresAtMs = Number(values[j * 2 + 1]);
            if (payload === null || expiresAtMs === -2) { vanished++; continue; }
            must(Buffer.isBuffer(payload), 'Binary payload decoding failed');
            const item = { key: batch[j].toString('base64'), dump: payload.toString('base64'), expiresAtMs, sha256: sha(payload) };
            decode(item, o);
            if (!gz.write(JSON.stringify(item) + '\n')) await once(gz, 'drain');
            exported++; if (expiresAtMs === -1) persistent++; else expiring++;
          }
          const delay = (exported + vanished) * 1000 / o.rate - (Date.now() - startedMs);
          if (delay > 0) await sleep(delay);
          if ((exported + vanished) % 10000 < 50) o.onProgress?.({phase:'export',exported,vanished});
        }
      } while (cursor !== '0');
      gz.end(); await writing;
    } catch (e) { gz.destroy(e); await writing.catch(() => {}); throw e; }
    const endIdentity = await identity(r);
    must(endIdentity.runId === source.runId, 'Source Redis restarted during export');
    await fs.rename(`${o.file}.partial`, o.file);
    const manifest = { format: 'gateway-redis-transfer-v1', complete: true, migrationId: o.migrationId,
      db: o.db, prefix: o.prefix, source, startedAt, finishedAt: new Date().toISOString(),
      externallyVerifiedFreeze: true, exported, persistent, expiring, vanished, sha256: await fileHash(o.file) };
    await fs.writeFile(`${o.file}.manifest.json`, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return manifest;
  } finally { if (r?.isOpen) await r.quit(); await lock.close(); }
}
export async function restoreRedis(input) {
  const o = options(input);
  must(o.targetApproved === true && o.targetUrl, 'Explicit independent target approval required');
  const manifest = await validate(o); // Validate every record BEFORE the first target write.
  const source = await connect(o.url, o.db); let target;
  try {
    target = await connect(o.targetUrl, o.db);
    const s = await identity(source), t = await identity(target);
    must(s.runId === manifest.source.runId, 'Source identity changed since export; investigate before restoring');
    must(s.runId !== t.runId, 'Source and target are the same Redis process');
    must(Number(await target.sendCommand(['DBSIZE'])) === 0, 'Target DB must be completely empty');
    let restored = 0, expired = 0, pending = [];
    const startedMs = Date.now();
    async function flush() {
      if (!pending.length) return;
      const replies = await Promise.all(pending.map(args => target.sendCommand(args)));
      must(replies.every(reply => String(reply) === 'OK'), 'RESTORE failed');
      restored += pending.length; pending = [];
      await serverTime(target);
      const delay = restored * 1000 / o.rate - (Date.now() - startedMs);
      if (delay > 0) await sleep(delay);
      if (restored % 10000 === 0) o.onProgress?.({phase:'restore',restored,expired});
    }
    for await (const item of records(o.file)) {
      const { key, payload, expiresAtMs } = decode(item, o);
      if (expiresAtMs !== -1 && expiresAtMs <= Date.now()) { expired++; continue; }
      const args = ['RESTORE', key, expiresAtMs === -1 ? '0' : String(expiresAtMs), payload];
      if (expiresAtMs !== -1) args.push('ABSTTL');
      pending.push(args);
      if (pending.length >= 50) await flush();
    }
    await flush();
    return { migrationId: o.migrationId, restored, expired, targetRunId: t.runId, verified: false };
  } finally { if (target?.isOpen) await target.quit(); if (source.isOpen) await source.quit(); }
}
export async function verifyRedis(input) {
  const o = options(input); const manifest = await validate(o);
  const target = await connect(o.targetUrl, o.db);
  try {
    const t = await identity(target);
    must(t.runId !== manifest.source.runId, 'Verification target is the source');
    let verified = 0, expired = 0, processed = 0, pending = []; const expected = new Set();
    const startedMs = Date.now();
    async function flush() {
      if (!pending.length) return;
      const values = await atomic(target, pending.flatMap(v => [['DUMP',v.key],['PEXPIRETIME',v.key]]));
      for (let j = 0; j < pending.length; j++) {
        const {item,expiresAtMs}=pending[j], payload=values[j*2], expiry=values[j*2+1];
        processed++;
        if (expiresAtMs !== -1 && expiresAtMs <= Date.now() + 1000 && payload === null && Number(expiry) === -2) {expired++;continue;}
        must(payload !== null && Buffer.isBuffer(payload), 'Missing unexpired target key');
        must(sha(payload) === item.sha256, 'DUMP bytes differ; inspect semantic equivalence, do not ignore');
        must(Number(expiry) === expiresAtMs, 'Absolute expiry differs');
        expected.add(item.key); verified++;
      }
      pending=[]; await serverTime(target);
      const delay=processed*1000/o.rate-(Date.now()-startedMs);
      if(delay>0)await sleep(delay);
      if(processed%10000===0)o.onProgress?.({phase:'verify',verified,expired});
    }
    for await (const item of records(o.file)) {
      const decoded=decode(item,o);pending.push({item,...decoded});
      if(pending.length>=50)await flush();
    }
    await flush();
    let cursor = '0';
    do {
      const response = await target.sendCommand(['SCAN', cursor, 'COUNT', '100']); cursor = String(response[0]);
      for (const key of response[1]) must(expected.has(key.toString('base64')), 'Unexpected target key');
    } while (cursor !== '0');
    return { migrationId: o.migrationId, archived: manifest.exported, verified, expired, targetRunId: t.runId, strictDumpVerification: true };
  } finally { if (target.isOpen) await target.quit(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (!['export', 'restore', 'verify'].includes(mode)) {
    console.error('Usage: node scripts/migrations/redis-transfer.mjs export|restore|verify\nRequired env: MIGRATION_ID, REDIS_ARCHIVE, SOURCE_REDIS_URL (export/restore), TARGET_REDIS_URL (restore/verify), REDIS_DB, REDIS_NAMESPACE. Export: WRITERS_FROZEN=yes. Restore: TARGET_EMPTY_APPROVED=yes. Optional REDIS_RATE=200.');
    process.exitCode = 2;
  } else {
    const o = { migrationId: process.env.MIGRATION_ID, file: process.env.REDIS_ARCHIVE,
      url: process.env.SOURCE_REDIS_URL, targetUrl: process.env.TARGET_REDIS_URL,
      db: Number(process.env.REDIS_DB ?? 'NaN'), prefix: process.env.REDIS_NAMESPACE ?? '',
      rate: Number(process.env.REDIS_RATE ?? 200), frozen: process.env.WRITERS_FROZEN === 'yes',
      targetApproved: process.env.TARGET_EMPTY_APPROVED === 'yes' };
    try { console.log(JSON.stringify(await ({ export: exportRedis, restore: restoreRedis, verify: verifyRedis }[mode])(o), null, 2)); }
    catch (e) {
      const reason = e instanceof MigrationGuardError ? e.message : /^[A-Z0-9_]+$/.test(e.code ?? '') ? e.code : 'Connection/file/command failure';
      console.error(`Redis ${mode} FAILED: ${reason}. No retry/overwrite/cleanup was attempted.`);
      process.exitCode = 1;
    }
  }
}
