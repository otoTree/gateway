// Explicit phases, authenticated endpoints supplied in a protected local file.
// Source is read-only in every phase. No replication or source role changes.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import postgres from 'postgres';
import { createClient } from 'redis';
import { fingerprint, compare } from './pg-fingerprint.mjs';
import { exportRedis, restoreRedis, verifyRedis } from './redis-transfer.mjs';

const [phase, credentialsFile, rootArg] = process.argv.slice(2);
const root = path.resolve(rootArg), credentials = JSON.parse(await fs.readFile(credentialsFile, 'utf8'));
const migrationId = path.basename(root);
await fs.mkdir(root, { recursive: true, mode: 0o700 });
const stamp = () => new Date().toISOString().replace(/[:.]/g,'-');
const save = (name, data) => fs.writeFile(path.join(root,name), JSON.stringify(data,null,2)+'\n', { flag: 'wx', mode: 0o600 });
const check = (ok, message) => {if(!ok)throw new Error(message);};
const q = side => postgres(credentials[side].postgres,{max:1,prepare:false,connect_timeout:10,
  connection:{default_transaction_read_only:'on',statement_timeout:'15000',lock_timeout:'2000',application_name:'gateway-migration-guard-readonly'}});
const redisOptions = {url:credentials.source.redis,targetUrl:credentials.target.redis,
  db:0,prefix:'gateway:',rate:phase==='redis-export'?200:600,file:path.join(root,'gateway.redis.ndjson.gz'),migrationId,
  onProgress:p=>console.log(JSON.stringify({at:new Date().toISOString(),...p}))};
async function redis(side){const r=createClient({url:credentials[side].redis,socket:{connectTimeout:10000,reconnectStrategy:false}});r.on('error',()=>{});await r.connect();return r;}
async function guard() {
  const out = {at:new Date().toISOString(),source:{},target:{}};
  for(const side of ['source','target']) {
    const p=q(side); const item=out[side];
    try {
      [item.meta]=await p`select current_database() as database,pg_is_in_recovery() as recovery,pg_postmaster_start_time() as started_at`;
      check(item.meta.database==='gateway'&&!item.meta.recovery,`${side} identity/recovery mismatch`);
      item.sessions=await p`select application_name,backend_type,state,count(*)::int as count from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() group by 1,2,3 order by 1,2,3`;
      item.unexpectedSessions=item.sessions.filter(s=>s.backend_type==='client backend'&&!['Patroni heartbeat','Patroni restapi',''].includes(s.application_name));
      // Empty-name sessions need review too; do not silently classify them as harmless.
      item.unnamedSessions=item.sessions.filter(s=>s.backend_type==='client backend'&&s.application_name==='');
      item.relations=await p`select n.nspname as schema,c.relname as name,c.relkind as kind from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.relkind in ('r','p','f','m') and n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_toast%' and n.nspname not like 'pg_temp%' and not exists(select 1 from pg_depend d where d.classid='pg_class'::regclass and d.objid=c.oid and d.deptype='e') order by 1,2`;
      if(side==='target') {
        item.businessTypes=await p`select n.nspname,t.typname from pg_type t join pg_namespace n on n.oid=t.typnamespace where n.nspname in ('public','drizzle') and t.typtype in ('e','d') and not exists(select 1 from pg_depend d where d.classid='pg_type'::regclass and d.objid=t.oid and d.deptype='e') order by 1,2`;
        item.businessFunctions=await p`select n.nspname,p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','drizzle') and not exists(select 1 from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e') order by 1,2`;
        item.businessSequences=await p`select schemaname,sequencename from pg_sequences where schemaname in ('public','drizzle') order by 1,2`;
      }
      if(side==='source') {
        item.accounts=await p`select account_id,balance_credits::text,reserved_credits::text,billing_version::text,updated_at from credit_accounts order by account_id`;
        item.ledger=await p`select status,count(*)::text as rows,max(sequence)::text as sequence,max(updated_at) as last_update from credit_ledger group by status order by status`;
        item.tasks=await p`select status,stage,billing_status,count(*)::text as rows,max(updated_at) as last_update from generation_tasks group by 1,2,3 order by 1,2,3`;
        item.outbox=await p`select count(*)::text as rows,max(sequence)::text as sequence,max(updated_at) as last_update,count(*) filter(where processed_at is null)::text as pending from config_change_outbox`;
        item.tableCounters=await p`select schemaname,relname,n_tup_ins::text,n_tup_upd::text,n_tup_del::text from pg_stat_user_tables where schemaname in ('public','drizzle') order by 1,2`;
        item.pendingWorkers=await p`select count(*)::text as active_lease_count from generation_tasks where worker_lease_until>now()`;
        const [{exists}]=await p`select to_regclass('cron.job') is not null as exists`;
        item.cronJobs=exists?await p.unsafe('select jobid,active,database from cron.job order by jobid'):[];
        check(item.cronJobs.every(j=>!j.active||j.database!=='gateway'),'Active database cron jobs require review');
      }
    } finally {await p.end({timeout:3});}
    const r=await redis(side);
    try {
      const role=await r.sendCommand(['ROLE']);item.redisRole=String(role[0]);check(item.redisRole==='master',`${side} Redis not primary`);
      item.redisDbsize=await r.dbSize();
      item.redisClients=String(await r.sendCommand(['CLIENT','LIST'])).trim().split('\n').map(line=>Object.fromEntries(line.split(' ').map(s=>s.split('=')))).map(c=>({name:c.name,db:c.db,cmd:c.cmd,flags:c.flags,age:c.age,idle:c.idle}));
      item.redisCommandstats=String(await r.sendCommand(['INFO','commandstats']));
      item.redisInfo=String(await r.sendCommand(['INFO','server'])).split('\n').filter(l=>/^(redis_version|run_id|uptime_in_seconds):/.test(l));
    } finally {await r.quit();}
  }
  const file=`guard-${stamp()}.json`;await save(file,out);
  console.log(JSON.stringify({file,source:{sessions:out.source.sessions,unnamedSessions:out.source.unnamedSessions,redisClients:out.source.redisClients,ledger:out.source.ledger,pendingWorkers:out.source.pendingWorkers},target:{sessions:out.target.sessions,relations:out.target.relations,redisKeys:out.target.redisDbsize}},null,2));
  return out;
}
async function runPG(args,logName,readOnly=false) {
  const secrets=path.join(root,'credentials');await fs.mkdir(secrets,{recursive:true,mode:0o700});
  const services=[], passwords=[];
  const escape=v=>String(v).replace(/\\/g,'\\\\').replace(/:/g,'\\:');
  for(const side of ['source','target']) {
    const u=new URL(credentials[side].postgres), db=decodeURIComponent(u.pathname.slice(1));
    services.push(`[gateway_${side}]\nhost=${u.hostname}\nport=${u.port}\nuser=${decodeURIComponent(u.username)}\ndbname=${db}\nconnect_timeout=15\napplication_name=gateway-migration-${side}\n`);
    passwords.push([u.hostname,u.port,db,decodeURIComponent(u.username),decodeURIComponent(u.password)].map(escape).join(':'));
  }
  await fs.writeFile(path.join(secrets,'pg_service.conf'),services.join('\n'),{mode:0o600});
  await fs.writeFile(path.join(secrets,'pgpass'),passwords.join('\n')+'\n',{mode:0o600});
  const image='postgres:16-alpine@sha256:0cefaabd882e42bcb2a2f3dc56d3ce4770560ba62fd7f197f1a2e008fd5731ab';
  const logfile=path.join(root,`${logName}.log`),stream=createWriteStream(logfile,{flags:'wx',mode:0o600});
  const child=spawn('docker',['run','--rm','--read-only','--tmpfs','/tmp:rw,size=64m',
    '--mount',`type=bind,src=${secrets},dst=/run/migration,readonly`,
    '--mount',`type=bind,src=${root},dst=/backup`,
    '--env','PGSERVICEFILE=/run/migration/pg_service.conf','--env','PGPASSFILE=/run/migration/pgpass',
    ...(readOnly?['--env','PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=0']:[]),image,...args],{stdio:['ignore','pipe','pipe']});
  child.stdout.pipe(stream,{end:false});child.stderr.pipe(stream,{end:false});
  const [code]=await once(child,'close');stream.end();await once(stream,'finish');
  check(code===0,`PG command failed (exit ${code}); see ${logName}.log`);
  return logfile;
}
try {
  if(phase==='status') {
    const result={at:new Date().toISOString()};
    for(const side of ['source','target']) {
      const p=q(side);
      try {
        const [meta]=await p`select pg_postmaster_start_time() as started_at,pg_is_in_recovery() as recovery,pg_database_size(current_database())::text as bytes`;
        const active=await p`select application_name,state,wait_event_type,wait_event,extract(epoch from(clock_timestamp()-query_start))::int as seconds from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() order by application_name`;
        const copies=await p`select command,type,bytes_processed::text,bytes_total::text,tuples_processed::text from pg_stat_progress_copy where datname=current_database()`;
        const indexes=await p`select command,phase,blocks_total::text,blocks_done::text,tuples_total::text,tuples_done::text from pg_stat_progress_create_index where datname=current_database()`;
        result[side]={meta,active,copies,indexes};
      } catch(e) {result[side]={error:String(e.code??'connection_failed'),message:String(e.message??'').slice(0,300)};}
      finally {await p.end({timeout:3});}
    }
    await save(`status-${stamp()}.json`,result);
    console.log(JSON.stringify(result,null,2));
  }
  else if(phase==='guard')await guard();
  else if(phase==='schema') {
    await runPG(['pg_dump','--dbname=service=gateway_source','--schema-only','--no-owner','--no-acl','--file=/backup/source-schema.sql'],'schema-export',true);
    console.log('Schema export ready for review');
  } else if(phase==='source-fingerprint'||phase==='target-fingerprint') {
    const side=phase.split('-')[0];const result=await fingerprint(credentials[side].postgres,{migrationId,onProgress:p=>console.log(JSON.stringify({at:new Date().toISOString(),phase,...p}))});
    await save(`${side}-pg-fingerprint.json`,result);console.log(JSON.stringify({phase,tables:result.tables.map(t=>({name:t.name,count:t.count})),meta:result.meta}));
  } else if(phase==='pg-export') {
    await fs.access(path.join(root,'freeze-approved.json'));
    for(const name of ['gateway.dump','gateway.dump.partial'])await fs.access(path.join(root,name)).then(()=>{throw new Error('Dump already exists');},e=>{if(e.code!=='ENOENT')throw e;});
    // Business schemas only; the matching managed-service extensions already exist on target.
    // metric_helpers/user_management are platform infrastructure, not application data.
    await runPG(['pg_dump','--dbname=service=gateway_source','--schema=public','--schema=drizzle','--strict-names','--format=custom','--compress=1','--no-owner','--no-acl','--lock-wait-timeout=5s','--file=/backup/gateway.dump.partial'],'pg-export',true);
    await runPG(['pg_restore','--list','/backup/gateway.dump.partial'],'pg-toc');
    await runPG(['pg_restore','--file=/dev/null','/backup/gateway.dump.partial'],'pg-archive-verify');
    await fs.rename(path.join(root,'gateway.dump.partial'),path.join(root,'gateway.dump'));
    const hash=createHash('sha256');for await(const chunk of createReadStream(path.join(root,'gateway.dump')))hash.update(chunk);
    await save('pg-archive.json',{migrationId,at:new Date().toISOString(),bytes:(await fs.stat(path.join(root,'gateway.dump'))).size,sha256:hash.digest('hex')});
    console.log('PG archive exported and checked; target unchanged');
  } else if(phase==='redis-export') {
    await fs.access(path.join(root,'freeze-approved.json'));
    const result=await exportRedis({...redisOptions,frozen:true});await save('redis-export-result.json',result);console.log(JSON.stringify(result));
  } else if(phase==='pg-restore') {
    const g=await guard();check(g.target.relations.length===0&&g.target.businessTypes.length===0&&g.target.businessFunctions.length===0&&g.target.businessSequences.length===0,'Target PG nonempty');check(g.target.unexpectedSessions.length===0&&g.target.unnamedSessions.length===0,'Target has clients');
    const approved=JSON.parse(await fs.readFile(path.join(root,'restore-approved.json')));
    check(createHash('sha256').update(await fs.readFile(path.join(root,'approved.toc'))).digest('hex')===approved.approvedTocSha256,'Reviewed TOC changed');
    const h=createHash('sha256');for await(const chunk of createReadStream(path.join(root,'gateway.dump')))h.update(chunk);
    check(h.digest('hex')===approved.archive.sha256,'PG archive checksum changed');
    await runPG(['pg_restore','--dbname=service=gateway_target','--no-owner','--no-acl','--exit-on-error','--single-transaction','--use-list=/backup/approved.toc','/backup/gateway.dump'],'pg-restore');console.log('PG restore completed');
  } else if(phase==='redis-restore') {
    await fs.access(path.join(root,'restore-approved.json'));
    const result=await restoreRedis({...redisOptions,targetApproved:true});await save('redis-restore-result.json',result);console.log(JSON.stringify(result));
  } else if(phase==='redis-verify') {
    const v=await verifyRedis(redisOptions);await save('redis-verify-result.json',v);console.log(JSON.stringify(v));
  } else if(phase==='target-analyze') {
    const baseline=JSON.parse(await fs.readFile(path.join(root,'source-pg-fingerprint.json')));
    const statements=baseline.tables.map(t=>`ANALYZE ${'"'+t.schema.replaceAll('"','""')+'"'}.${'"'+t.name.replaceAll('"','""')+'"'};`).join('\n');
    await fs.writeFile(path.join(root,'target-analyze.sql'),statements+'\n',{flag:'wx',mode:0o600});
    await runPG(['psql','service=gateway_target','-X','-v','ON_ERROR_STOP=1','-f','/backup/target-analyze.sql'],'target-analyze');console.log('Target ANALYZE completed; source unchanged');
  } else if(phase==='pg-compare'||phase==='verify') {
    const result=compare(JSON.parse(await fs.readFile(path.join(root,'source-pg-fingerprint.json'))),JSON.parse(await fs.readFile(path.join(root,'target-pg-fingerprint.json'))));
    await save('pg-compare.json',result);console.log(JSON.stringify(result));check(result.match,'PG comparison differs');
    if(phase==='verify'){const v=await verifyRedis(redisOptions);await save('redis-verify-result.json',v);console.log(JSON.stringify(v));}
  } else throw new Error('Unknown explicit phase');
} catch(e) {console.error(`FAILED ${phase}: ${e.message}`);process.exitCode=1;}
