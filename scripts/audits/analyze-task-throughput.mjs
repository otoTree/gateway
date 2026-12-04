import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const dir=path.resolve(process.env.AUDIT_OUTPUT_DIR ?? 'output/task-throughput-20261106');
const d=JSON.parse(await fs.readFile(path.join(dir,'source.json'),'utf8'));
const DAY=86400000,HOUR=3600000,cut=Date.parse(d.meta.snapshot_at),today=Date.parse(d.meta.today_start),start=Date.parse(d.meta.window_start);
const day=t=>new Date(t+8*HOUR).toISOString().slice(0,10);
const bj=t=>new Date(t+8*HOUR).toISOString().replace('T',' ').slice(0,23)+' 北京时间';
const types=['image','video','text'],terminal=new Set(['completed','failed','expired']);
const rows=d.tasks.map(t=>({...t,s:Date.parse(t.created_at),e:t.finished_at?Date.parse(t.finished_at):NaN}));
const valid=t=>terminal.has(t.status)&&Number.isFinite(t.e)&&t.e>=t.s&&t.e<=cut;
function quantile(a,p){if(!a.length)return null;const b=a.toSorted((x,y)=>x-y);return b[Math.max(0,Math.ceil(p*b.length)-1)];}
function concurrency(a,b,filter,includeOpen=false){
  const ev=new Map([[a,0],[b,0]]);let included=0;
  for(const t of rows){if(!filter(t))continue;const end=valid(t)?t.e:includeOpen&&!terminal.has(t.status)?cut:NaN;
    const l=Math.max(t.s,a),r=Math.min(end,b);if(!(r>l))continue;included++;ev.set(l,(ev.get(l)??0)+1);ev.set(r,(ev.get(r)??0)-1);}
  const events=[...ev].sort((x,y)=>x[0]-y[0]);let n=0,max=0,maxAt=a,area=0,busy=0;const hist=new Map();
  for(let i=0;i<events.length-1;i++){const [at,delta]=events[i];n+=delta;assert(n>=0);const dt=events[i+1][0]-at;
    if(dt>0&&n>max){max=n;maxAt=at;}area+=n*dt;if(n>0)busy+=dt;hist.set(n,(hist.get(n)??0)+dt);}
  const percentile=(p,busyOnly)=>{const total=busyOnly?busy:b-a;let x=0;if(!total)return 0;for(const [n,ms] of [...hist].sort((x,y)=>x[0]-y[0])){if(busyOnly&&!n)continue;x+=ms;if(x>=total*p)return n;}return 0;};
  return {max,maxAt:bj(maxAt),mean:area/(b-a),p50:percentile(.5,false),p95:percentile(.95,false),busyP50:percentile(.5,true),busyP95:percentile(.95,true),busyHours:busy/HOUR,includedIntervals:included};
}
function burst(tasks,windowMs){const a=tasks.map(t=>t.s).sort((x,y)=>x-y);let left=0,best=0,at=null;for(let i=0;i<a.length;i++){while(a[i]-a[left]>=windowMs)left++;if(i-left+1>best){best=i-left+1;at=a[left];}}return {count:best,startAt:at===null?null:bj(at),windowSeconds:windowMs/1000};}
function stats(a,b){const tasks=rows.filter(t=>t.s>=a&&t.s<b);const normal=t=>valid(t)&&t.e-t.s<=HOUR;
  const byType=Object.fromEntries(types.map(type=>{const r=tasks.filter(t=>t.task_type===type),dur=r.filter(t=>valid(t)&&t.status==='completed').map(t=>(t.e-t.s)/1000);return [type,{created:r.length,completed:r.filter(t=>t.status==='completed').length,failed:r.filter(t=>['failed','expired'].includes(t.status)).length,unfinished:r.filter(t=>!terminal.has(t.status)).length,successDurationSeconds:{samples:dur.length,p50:quantile(dur,.5),p95:quantile(dur,.95),p99:quantile(dur,.99),max:dur.length?Math.max(...dur):null},closedUnder1hConcurrency:concurrency(a,b,t=>normal(t)&&t.task_type===type)}];}));
  const hourMap=new Map();for(const t of tasks){const h=new Date(t.s+8*HOUR).toISOString().slice(0,13).replace('T',' ')+':00';hourMap.set(h,(hourMap.get(h)??0)+1);}
  return {from:bj(a),toExclusive:bj(b),days:(b-a)/DAY,total:tasks.length,averagePerDay:tasks.length/((b-a)/DAY),byType,burst1s:burst(tasks,1000),burst1m:burst(tasks,60000),burst5m:burst(tasks,300000),peakHour:[...hourMap].sort((x,y)=>y[1]-x[1])[0]??null,closedUnder1hConcurrency:concurrency(a,b,normal),allClosedConcurrency:concurrency(a,b,valid),rawOpenStateOverlap:concurrency(a,b,()=>true,true),quality:{created:tasks.length,validClosed:tasks.filter(valid).length,closedOver1h:tasks.filter(t=>valid(t)&&t.e-t.s>HOUR).length,terminalInvalidOrMissingEnd:tasks.filter(t=>terminal.has(t.status)&&!valid(t)).length,open:tasks.filter(t=>!terminal.has(t.status)).length}};
}
const daily=[];for(let a=start;a<=today;a+=DAY){const b=Math.min(a+DAY,cut);if(b<=a)continue;const s=stats(a,b),key=day(a);
 for(const type of types){const source=d.dailyCreated.find(x=>x.day===key&&x.task_type===type);assert.equal(s.byType[type].created,source?.tasks??0);assert.equal(s.byType[type].completed,source?.completed??0);}
 const ended=d.dailyFinished.filter(x=>x.day===key);daily.push({day:key,partial:a===today,...s,finishedThatDay:ended.reduce((n,x)=>n+x.ended,0),succeededThatDay:ended.reduce((n,x)=>n+x.completed,0)});
}
const periods={last7Complete:stats(today-7*DAY,today),last14Complete:stats(today-14*DAY,today),last30Complete:stats(start,today),today:stats(today,cut)};
for(const [name,n] of [['last7Complete',7],['last14Complete',14],['last30Complete',30]])assert.equal(periods[name].total,daily.filter(x=>!x.partial).slice(-n).reduce((s,x)=>s+x.total,0));
const open=rows.filter(t=>!terminal.has(t.status));
const openGroups=new Map();for(const t of open){const key=[t.task_type,t.stage,t.has_provider_task_id,(cut-t.s)/HOUR<1?'under_1h':(cut-t.s)/DAY<1?'1h_to_1d':'over_1d'].join('|');openGroups.set(key,(openGroups.get(key)??0)+1);}
const models=new Map();for(const t of rows.filter(t=>t.s>=today-7*DAY&&t.s<today)){const key=t.model;const m=models.get(key)??{model:key,type:t.task_type,tasks:0,completed:0};m.tasks++;m.completed+=t.status==='completed'?1:0;models.set(key,m);}
const hourlyProfile=Array.from({length:24},(_,hour)=>({hour,tasks:0}));for(const t of rows.filter(t=>t.s>=today-7*DAY&&t.s<today))hourlyProfile[new Date(t.s+8*HOUR).getUTCHours()].tasks++;
const result={snapshot:bj(cut),timeZone:'Asia/Shanghai',periods,daily,open:{total:open.length,groups:[...openGroups].map(([group,tasks])=>({group,tasks}))},topModels7d:[...models.values()].sort((a,b)=>b.tasks-a.tasks),hourlyProfile7d:hourlyProfile,tokenLimits:d.tokenLimits,requests:d.requests,verification:{dailyCreatedAndSuccess:'all day/type counts match independent SQL aggregation',windowSums:'7/14/30-day sums match daily rows'},definitions:{daily:'Created tasks, not output images, API calls, or billing entries; complete Beijing dates include zero-task days.',concurrency:'Half-open intervals [created_at,finished_at). All known closed intervals vs closed intervals <=1h; task lifecycle overlap, not HTTP/socket/CPU concurrency. Missing finishes and unfinished tasks excluded from closed metrics.',raw:'Unfinished tasks remain open until snapshot, including historic stuck tasks. This is database state overlap, not measured load.',endTime:'Platform observation/settlement time may lag upstream completion; started_at was not used as upstream acceptance time.'}};
await fs.writeFile(path.join(dir,'analysis.json'),JSON.stringify(result,null,2));
console.log(JSON.stringify({snapshot:result.snapshot,periods,daily:daily.slice(-9).map(x=>({day:x.day,tasks:x.total,image:x.byType.image.created,video:x.byType.video.created,text:x.byType.text.created,completed:x.byType.image.completed+x.byType.video.completed+x.byType.text.completed,failed:x.byType.image.failed+x.byType.video.failed+x.byType.text.failed,open:x.quality.open,closedPeak:x.closedUnder1hConcurrency.max,allClosedPeak:x.allClosedConcurrency.max,rawPeak:x.rawOpenStateOverlap.max})),open:result.open,models:result.topModels7d.slice(0,8)},null,2));
