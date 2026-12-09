// Creates disposable LOCAL containers only; never connects to the production endpoints.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { createClient } from 'redis';
import { exportRedis, restoreRedis, verifyRedis } from './redis-transfer.mjs';
import { fingerprint, compare } from './pg-fingerprint.mjs';
const exec = promisify(execFile);
const docker = async (...args) => (await exec('docker', args)).stdout.trim();
const id = randomUUID().slice(0, 8), names = [], clients = [];
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-migration-self-test-'));
const results = { at: new Date().toISOString(), localOnly: true, tests: [] };
async function container(kind) {
  const name = `gateway-migration-test-${id}-${kind}`; names.push(name);
  const redis = kind.startsWith('redis');
  await docker('run','-d','--rm','--name',name,'--memory',redis?'128m':'256m',
    '-p',`127.0.0.1::${redis?6379:5432}`,
    ...(redis ? ['redis:7.2.7-alpine','redis-server','--save','','--appendonly','no'] :
      ['-e','POSTGRES_HOST_AUTH_METHOD=trust','-e','POSTGRES_USER=migration_test','postgres:16-alpine']));
  const port = (await docker('port',name,`${redis?6379:5432}/tcp`)).split(':').at(-1);
  return { name, url: redis?`redis://127.0.0.1:${port}/0`:`postgresql://migration_test@127.0.0.1:${port}/postgres` };
}
async function ready(create) {
  for (let i=0;i<60;i++) {
    try { return await create(); } catch { await new Promise(r=>setTimeout(r,250)); }
  }
  throw new Error('Local test container did not become ready');
}
try {
  const a = await container('redis-source'), b = await container('redis-target');
  for (const c of [a,b]) {
    c.client = await ready(async()=>{ const r=createClient({url:c.url,socket:{reconnectStrategy:false}}); r.on('error',()=>{}); try { await r.connect(); return r; } catch(e) { if(r.isOpen)r.destroy(); throw e; } }); clients.push(c.client);
  }
  const r=a.client, t=b.client, binaryKey=Buffer.concat([Buffer.from('gateway:binary:'),Buffer.from([0,255,128])]);
  await r.sendCommand(['SET',binaryKey,Buffer.from([0,255,128,13,10])]);
  await r.sendCommand(['HSET','gateway:hash','field','value']);
  await r.sendCommand(['LPUSH','gateway:list','one','two']);
  await r.sendCommand(['SADD','gateway:set','alpha','beta']);
  await r.sendCommand(['ZADD','gateway:zset','1.125','member']);
  await r.sendCommand(['XADD','gateway:stream','*','field','value']);
  await r.sendCommand(['SET','gateway:expires','ttl','PX','60000']);
  await r.sendCommand(['SET','gateway:short','ttl','PX','1500']);
  await r.sendCommand(['SET','kinelyx:untouched','not-in-scope']);
  const o={url:a.url,targetUrl:b.url,file:path.join(root,'redis.gz'),migrationId:id,db:0,prefix:'gateway:',rate:600,frozen:true,targetApproved:true};
  await assert.rejects(()=>exportRedis({...o,frozen:false}),/freeze/);
  const manifest=await exportRedis(o); assert.equal(manifest.exported,8); assert.equal(manifest.persistent,6);
  await assert.rejects(()=>exportRedis(o));
  await assert.rejects(()=>restoreRedis({...o,targetUrl:a.url}),/same Redis/);
  await t.sendCommand(['SET','existing','value']);
  await assert.rejects(()=>restoreRedis(o),/empty/); await t.sendCommand(['DEL','existing']);
  // Tampering is detected before target receives writes.
  const archive=await fs.readFile(o.file); await fs.appendFile(o.file,'bad');
  await assert.rejects(()=>restoreRedis(o),/checksum/); assert.equal(await t.dbSize(),0); await fs.writeFile(o.file,archive);
  await new Promise(r=>setTimeout(r,1600));
  const restored=await restoreRedis(o); assert.equal(restored.expired,1);
  const verified=await verifyRedis(o); assert.equal(verified.verified,7); assert.equal(verified.expired,1);
  assert.equal(await t.exists('kinelyx:untouched'),0); assert.equal(await r.get('kinelyx:untouched'),'not-in-scope');
  await t.sendCommand(['SET','gateway:hash','corrupt']); await assert.rejects(()=>verifyRedis(o),/differ/);
  results.tests.push({test:'redis 7.2.7 binary key/value + hash/list/set/zset/stream + absolute TTL/expiry + namespace + same-source/nonempty/tamper/overwrite/content-drift guards',passed:true});

  const pg=await container('pg');
  const admin=await ready(async()=>{const p=postgres(pg.url,{max:1,connect_timeout:1});try{await p`select 1`;return p;}catch(e){await p.end({timeout:1});throw e;}});clients.push(admin);
  await admin.unsafe('create database source_db');await admin.unsafe('create database target_db');
  const sourceUrl=pg.url.replace('/postgres','/source_db'),targetUrl=pg.url.replace('/postgres','/target_db');
  const source=postgres(sourceUrl,{max:1}); clients.push(source);
  await source.unsafe("create table ledger (id bigserial primary key, amount numeric(24,9) not null, payload jsonb, data bytea, at timestamptz default now()); create index ledger_amount on ledger(amount)");
  await source`insert into ledger(amount,payload,data) values ('1234567890.123456789',${source.json({b:2,a:'中文'})},${Buffer.from([0,255,128])}),('-0.000000001',null,null)`;
  const before=await fingerprint(sourceUrl,{migrationId:id});
  const dump='/tmp/gateway-self-test.dump';
  await docker('exec',pg.name,'pg_dump','--username','migration_test','--dbname','source_db','--format=custom','--no-owner','--no-acl','--file',dump);
  await docker('exec',pg.name,'pg_restore','--username','migration_test','--dbname','target_db','--no-owner','--no-acl','--exit-on-error',dump);
  const after=await fingerprint(targetUrl,{migrationId:id}); assert.equal(compare(before,after).match,true);
  const target=postgres(targetUrl,{max:1});clients.push(target);
  await target`update ledger set amount=amount+0.000000001 where id=1`;
  assert.equal(compare(before,await fingerprint(targetUrl,{migrationId:id})).match,false);
  results.postgresClient=await docker('exec',pg.name,'pg_dump','--version');
  results.tests.push({test:'PostgreSQL 16 clients + server real custom dump/restore; full row fingerprint including exact numeric/json/binary/time; indexes/constraints/sequences; one-nano-credit mutation detected',passed:true});
  results.passed=true;
} finally {
  await Promise.allSettled(clients.map(c=>c.end?c.end({timeout:2}):c.isOpen?c.quit():Promise.resolve()));
  await Promise.allSettled(names.map(name=>docker('rm','-f',name)));
  await fs.rm(root,{recursive:true,force:true});
}
if(process.argv[2])await fs.writeFile(process.argv[2],JSON.stringify(results,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify(results,null,2));
