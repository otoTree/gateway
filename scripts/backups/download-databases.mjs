// Online backup using ordinary reads only. Never uses Redis replication/SAVE/BGSAVE.
import fs from 'node:fs/promises';
import { createWriteStream, createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createGzip, createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import postgres from 'postgres';
import { createClient, RESP_TYPES } from 'redis';

const root = process.env.BACKUP_DIR;
if (!root || !process.env.DATABASE_URL || !process.env.REDIS_URL) throw new Error('BACKUP_DIR, DATABASE_URL and REDIS_URL required');
const startedAt = new Date().toISOString();
await fs.mkdir(root, { recursive: true });
let manifest = { format: 'gateway-online-backup-v1', startedAt, consistency: 'PostgreSQL: consistent snapshot per database; Redis: atomic DUMP/PEXPIRETIME per key, SCAN over live data; stores are not a joint point-in-time snapshot.', postgres: [], redis: [], files: [] };
if (process.env.RESUME_BACKUP === '1') {
  manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest-incomplete.json'), 'utf8'));
  delete manifest.error; delete manifest.status; delete manifest.finishedAt;
  manifest.redis = []; manifest.files = [];
  await fs.rm(path.join(root, 'redis'), { recursive: true, force: true });
  await fs.rm(path.join(root, 'manifest-incomplete.json'));
}
const binaryOptions = { typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer } };
async function atomicBatch(r, commands) {
  // Explicit EXEC mapping is required: node-redis's raw multi EXEC path decodes
  // bulk replies as text even when individual queued commands request Buffers.
  const results = await Promise.all([
    r.sendCommand(['MULTI']),
    ...commands.map(args => r.sendCommand(args)),
    r.sendCommand(['EXEC'], binaryOptions)
  ]);
  if (!Array.isArray(results.at(-1))) throw new Error('Redis transaction did not return an array');
  return results.at(-1);
}
const hash = b => createHash('sha256').update(b).digest('hex');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function run(bin, args, options = {}) {
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  let stderr = '';
  child.stderr.on('data', b => { stderr += b; });
  const output = [];
  child.stdout.on('data', b => output.push(b));
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error(`${path.basename(bin)} exit ${code}: ${stderr.slice(-2000)}`);
  return { stdout: Buffer.concat(output), stderr };
}
async function pgBackup() {
  const uri = new URL(process.env.DATABASE_URL);
  const env = { ...process.env, PGHOST: uri.hostname, PGPORT: uri.port, PGUSER: decodeURIComponent(uri.username), PGPASSWORD: decodeURIComponent(uri.password), PGAPPNAME: 'external-disk-backup-readonly', PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=0', PGCONNECT_TIMEOUT: '15' };
  const q = postgres(process.env.DATABASE_URL, { max: 1, prepare: false, connection: { default_transaction_read_only: 'on', statement_timeout: '15000', application_name: 'external-backup-inventory-readonly' } });
  let databases;
  try {
    manifest.postgresServer = (await q`select current_setting('server_version') as version,now() as checked_at`)[0];
    databases = await q`select datname,pg_database_size(oid)::text as bytes from pg_database where not datistemplate and datallowconn order by datname`;
  } finally { await q.end({ timeout: 5 }); }
  const pgDir = path.join(root, 'postgres'); await fs.mkdir(pgDir);
  const globals = await run('/opt/homebrew/bin/pg_dumpall', ['--globals-only', '--database=postgres'], { env });
    await fs.writeFile(path.join(pgDir, 'globals.sql'), globals.stdout, { mode: 0o600 });
  for (const db of databases) {
    const name = `${encodeURIComponent(db.datname)}.dump`;
    const partial = path.join(pgDir, `${name}.partial`);
    const begin = new Date().toISOString();
    console.log(JSON.stringify({ phase: 'postgres_export', database: db.datname, sourceBytes: db.bytes, at: begin }));
    const exported = await run('/opt/homebrew/bin/pg_dump', ['--dbname', db.datname, '--format=custom', '--create', '--compress=gzip:3', '--lock-wait-timeout=5s', '--file', partial], { env });
    await fs.writeFile(path.join(pgDir, `${name}.log`), exported.stderr);
    await fs.rename(partial, path.join(pgDir, name));
    const toc = await run('/opt/homebrew/bin/pg_restore', ['--list', path.join(pgDir, name)]);
    await fs.writeFile(path.join(pgDir, `${name}.toc`), toc.stdout);
    // Read and decompress every archive member, without connecting to any database.
    await run('/opt/homebrew/bin/pg_restore', ['--file=/dev/null', path.join(pgDir, name)]);
    manifest.postgres.push({ database: db.datname, sourceBytes: db.bytes, file: `postgres/${name}`, startedAt: begin, finishedAt: new Date().toISOString(), bytes: (await fs.stat(path.join(pgDir, name))).size, validation: 'TOC read and full archive extraction passed; no database restore performed' });
    console.log(JSON.stringify({ phase: 'postgres_verified', ...manifest.postgres.at(-1) }));
  }
}

async function redisBackup() {
  const r = createClient({ url: process.env.REDIS_URL, commandOptions: binaryOptions, socket: { connectTimeout: 15000, reconnectStrategy: false } });
  r.on('error', () => {});
  const redisDir = path.join(root, 'redis'); await fs.mkdir(redisDir);
  try {
    await r.connect();
    const info = {};
    for (const section of ['server', 'memory', 'keyspace', 'persistence']) info[section] = String(await r.sendCommand(['INFO', section]));
    await fs.writeFile(path.join(redisDir, 'source-info.json'), JSON.stringify({ at: new Date().toISOString(), ...info }, null, 2));
    const dbs = [...info.keyspace.matchAll(/^db(\d+):/gm)].map(m => Number(m[1]));
    for (const db of dbs) {
      await r.sendCommand(['SELECT', String(db)]);
      const before = Number(await r.sendCommand(['DBSIZE']));
      const record = { db, startedAt: new Date().toISOString(), keysBefore: before, exported: 0, vanishedDuringScan: 0, persistent: 0, expiring: 0, payloadBytes: 0, file: `redis/db${db}.ndjson.gz` };
      const partial = path.join(root, `${record.file}.partial`);
      const gz = createGzip({ level: 3 });
      const writing = pipeline(gz, createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
      writing.catch(() => {});
      const seen = new Set(); let cursor = '0', reported = Date.now();
      const begin = Date.now();
      do {
        const response = await r.sendCommand(['SCAN', cursor, 'COUNT', '500']);
        cursor = String(response[0]);
        const keys = response[1].filter(key => { const id = key.toString('base64'); if (seen.has(id)) return false; seen.add(id); return true; });
        for (let i = 0; i < keys.length; i += 50) {
          const batch = keys.slice(i, i + 50);
          const commands = [];
          for (const key of batch) { commands.push(['DUMP', key], ['PEXPIRETIME', key]); }
          const values = await atomicBatch(r, commands);
          for (let j = 0; j < batch.length; j++) {
            const payload = values[j * 2], expiresAtMs = Number(values[j * 2 + 1]);
            if (payload === null || expiresAtMs === -2) { record.vanishedDuringScan++; continue; }
            if (!Buffer.isBuffer(payload) || (expiresAtMs !== -1 && !(expiresAtMs > 0))) throw new Error('Invalid Redis payload/expiry');
            const line = JSON.stringify({ key: batch[j].toString('base64'), dump: payload.toString('base64'), expiresAtMs, sha256: hash(payload) }) + '\n';
            if (!gz.write(line)) await once(gz, 'drain');
            record.exported++; record.payloadBytes += payload.length;
            if (expiresAtMs === -1) record.persistent++; else record.expiring++;
          }
          // Bound source rate to 600 keys/sec, single connection and small batches.
          const expectedElapsed = seen.size ? (record.exported + record.vanishedDuringScan) * 1000 / 600 : 0;
          const sleepMs = expectedElapsed - (Date.now() - begin);
          if (sleepMs > 0) await wait(sleepMs);
          if (Date.now() - reported > 10000) { console.log(JSON.stringify({ phase: 'redis_export', db, exported: record.exported, keysBefore: before, payloadBytes: record.payloadBytes })); reported = Date.now(); }
        }
      } while (cursor !== '0');
      gz.end(); await writing;
      await fs.rename(partial, path.join(root, record.file));
      record.keysAfter = Number(await r.sendCommand(['DBSIZE']));
      record.finishedAt = new Date().toISOString();
      manifest.redis.push(record);
      console.log(JSON.stringify({ phase: 'redis_exported', ...record }));
    }
  } finally { if (r.isOpen) await r.quit(); }
}

async function verifyRedis() {
  // All RESTORE commands target an isolated, temporary LOCAL Unix-socket instance.
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-backup-verify-'));
  const socket = path.join(temp, 'redis.sock');
  const child = spawn('/opt/homebrew/bin/redis-server', ['--port', '0', '--unixsocket', socket, '--unixsocketperm', '700', '--save', '', '--appendonly', 'no', '--dir', temp], { stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = ''; child.stderr.on('data', b => { errors += b; });
  const r = createClient({ socket: { path: socket, reconnectStrategy: false } }).withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
  r.on('error', () => {});
  try {
    for (let i = 0; i < 100; i++) { try { await fs.access(socket); break; } catch { await wait(50); } }
    await r.connect();
    for (const db of manifest.redis) {
      await r.sendCommand(['SELECT', String(db.db)]);
      let verified = 0, restored = 0, expired = 0, pending = [];
      async function flush() {
        if (!pending.length) return;
        const multi = r.multi();
        for (const item of pending) {
          const args = ['RESTORE', item.keyBytes, item.expiresAtMs === -1 ? '0' : String(item.expiresAtMs), item.dumpBytes];
          if (item.expiresAtMs !== -1) args.push('ABSTTL');
          multi.addCommand(args);
        }
        const results = await multi.exec();
        if (results.some(v => String(v) !== 'OK')) throw new Error('Local Redis RESTORE validation failed');
        restored += pending.length; pending = [];
      }
      for await (const line of createInterface({ input: createReadStream(path.join(root, db.file)).pipe(createGunzip()), crlfDelay: Infinity })) {
        const item = JSON.parse(line); const dumpBytes = Buffer.from(item.dump, 'base64');
        if (hash(dumpBytes) !== item.sha256) throw new Error('Redis record checksum mismatch');
        verified++;
        if (item.expiresAtMs !== -1 && item.expiresAtMs <= Date.now()) { expired++; continue; }
        pending.push({ ...item, keyBytes: Buffer.from(item.key, 'base64'), dumpBytes });
        if (pending.length >= 250) await flush();
      }
      await flush();
      if (verified !== db.exported) throw new Error('Redis archive count mismatch');
      db.validation = { verified, restoredIntoIsolatedLocalRedis: restored, expiredBeforeVerification: expired, localKeysAfter: Number(await r.sendCommand(['DBSIZE'])), localRedisVersion: '8.10.3', noProductionRestore: true };
      console.log(JSON.stringify({ phase: 'redis_verified', db: db.db, ...db.validation }));
    }
  } finally {
    if (r.isOpen) await r.quit();
    child.kill('SIGTERM'); await once(child, 'close');
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function fileChecksums(dir = root) {
  for (const file of await fs.readdir(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, file.name);
    if (file.isDirectory()) await fileChecksums(absolute);
    else {
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(absolute)) digest.update(chunk);
      manifest.files.push({ file: path.relative(root, absolute), bytes: (await fs.stat(absolute)).size, sha256: digest.digest('hex') });
    }
  }
}

try {
  // Sequential source exports keep load bounded; every output is written directly to external disk.
  if (!manifest.postgres.length) await pgBackup();
  await redisBackup();
  await verifyRedis();
  await fileChecksums();
  manifest.finishedAt = new Date().toISOString(); manifest.status = 'complete';
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify(manifest, null, 2));
  await fs.writeFile(path.join(root, 'SHA256SUMS'), manifest.files.map(f => `${f.sha256}  ${f.file}`).join('\n') + '\n');
  await fs.writeFile(path.join(root, 'README.txt'), `在线备份已完成。\nPostgreSQL：postgres/ 下每库一个自定义格式 dump，globals.sql 保存集群角色和全局定义。pg_restore 已完整解压检查所有归档。\nRedis：redis/dbN.ndjson.gz，每行包含 base64 key、DUMP 二进制、绝对过期时间和 SHA256；全部记录已校验，尚未过期记录已在本地隔离 Redis 实例 RESTORE 验证。恢复需解码 key/dump；永久键 RESTORE TTL=0，未过期键按 expiresAtMs 使用 ABSTTL，已过期键跳过。默认不使用 REPLACE。\n所有导出直接保存到外置硬盘，未执行 Redis 主从复制、SAVE、BGSAVE 或清空操作。\n这是运行中的在线备份：PG 每库有一致性快照；Redis 每键原子读取，整个 Redis 和 PG 之间不是同一停写时间点。\n连接口令未写入备份元数据。备份本身含业务数据、角色密码哈希和应用密钥密文，应妥善保管。\n查看 manifest.json 和 SHA256SUMS 获取数量、时段和校验信息。\n`);
  console.log(JSON.stringify({ phase: 'complete', directory: root, postgres: manifest.postgres.map(d => ({ database: d.database, bytes: d.bytes })), redis: manifest.redis.map(d => ({ db: d.db, exported: d.exported, payloadBytes: d.payloadBytes })), totalBytes: manifest.files.reduce((sum, f) => sum + f.bytes, 0) }));
} catch (error) {
  manifest.status = 'failed'; manifest.error = error.message; manifest.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(root, 'manifest-incomplete.json'), JSON.stringify(manifest, null, 2));
  throw error;
}
