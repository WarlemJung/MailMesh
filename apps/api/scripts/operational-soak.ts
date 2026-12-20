/**
 * Isolated loopback operational soak. Never uses real providers/credentials.
 * Run: pnpm --filter @mailmesh/api soak [seconds] [requests-per-second]
 */
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance,monitorEventLoopDelay} from 'node:perf_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {parseBacklog} from '../src/http/network.js';
import {buildApp} from '../src/http/app.js';
import {attachManagedRoutes} from '../src/http/managed.js';
import type {EmailMessage} from '@mailmesh/core';

const seconds=Number(process.argv[2]??600),rate=Number(process.argv[3]??10);
if(!Number.isInteger(seconds)||seconds<1||seconds>3600||!Number.isInteger(rate)||rate<3||rate>100)
  throw Error('Expected duration 1..3600 seconds and request rate 3..100');
const directory=mkdtempSync(join(tmpdir(),'mailmesh-soak-')),ledgerDb=join(directory,'ledger.sqlite');
const adminKey=randomBytes(32).toString('base64url'),app=buildApp(),calls=new Map<string,number>();
let duplicates=0,peakRss=0;
attachManagedRoutes(app,{ledgerDb,controlDb:join(directory,'control.sqlite'),adminKey,
  masterKey:randomBytes(32).toString('base64url'),perMinute:1000000,daily:1000000000,
  adapterFactory:()=>({id:'isolated-stub',async send(m:EmailMessage){
    const count=(calls.get(m.idempotencyKey)??0)+1;
    calls.set(m.idempotencyKey,count);
    if(count>1)duplicates++;
    return {accepted:true,providerMessageId:'simulated-'+m.idempotencyKey};
  }})});
const eventLoop=monitorEventLoopDelay({resolution:20});
let db:DatabaseSync|undefined;
try{
  const base=await app.listen({host:'127.0.0.1',port:0,backlog:parseBacklog()});
  async function post(url:string,token:string,payload:unknown,status:number|number[]){
    const started=performance.now();
    const response=await fetch(base+url,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)});
    const body=await response.json();
    if(!(Array.isArray(status)?status:[status]).includes(response.status))
      throw Error('Unexpected HTTP '+response.status+' at '+url);
    return {body,status:response.status,ms:performance.now()-started};
  }
  const project=(await post('/v1/admin/projects',adminKey,{name:'isolated-soak'},201)).body.id as string;
  const token=(await post('/v1/admin/projects/'+project+'/keys',adminKey,{name:'soak'},201)).body.token as string;
  for(const kind of ['resend','brevo']){
    const account=(await post('/v1/admin/provider-accounts',adminKey,{kind,name:'isolated-'+kind,perMinute:1000000,daily:1000000000},201)).body.id as string;
    await post('/v1/admin/projects/'+project+'/providers',adminKey,{kind,accountId:account,priority:0,token:'isolated-stub-only',weight:kind==='resend'?1:2},201);
  }
  eventLoop.enable();
  const start=performance.now(),latencies:number[]=[];
  let accepted=0,conflicts=0,expected=0,requests=0;
  for(let tick=0;tick<seconds;tick++){
    const baseMessage={from:'sender@example.invalid',to:['receiver@example.invalid'],subject:'Simulation',text:'No real email'};
    const jobs=Array.from({length:rate-2},(_,index)=>({...baseMessage,idempotencyKey:'soak-'+tick+'-'+index}));
    expected+=jobs.length;
    const results=await Promise.all([...jobs.map(m=>post('/v1/emails',token,m,202)),
      post('/v1/emails',token,jobs[0], [202,409])]);
    accepted+=results.filter(r=>r.status===202).length;conflicts+=results.filter(r=>r.status===409).length;
    latencies.push(...results.map(r=>r.ms));
    const conflict=await post('/v1/email-jobs',token,{...jobs[0],text:'different'},409);
    latencies.push(conflict.ms);conflicts++;requests+=results.length+1;
    peakRss=Math.max(peakRss,process.memoryUsage().rss);
    if((tick+1)%60===0)console.log(JSON.stringify({elapsedSeconds:tick+1,requests,uniqueDispatches:calls.size,duplicates,peakRssMiB:Math.round(peakRss/1048576)}));
    await sleep(Math.max(0,start+(tick+1)*1000-performance.now()));
  }
  eventLoop.disable();
  db=new DatabaseSync(ledgerDb,{readOnly:true});
  const stored=Number(db.prepare("SELECT count(*) AS n FROM deliveries WHERE state='accepted'").get()?.n);
  const dispatches=Number(db.prepare("SELECT count(*) AS n FROM provider_attempts WHERE state='accepted'").get()?.n);
  const percentile=(p:number)=>latencies.sort((a,b)=>a-b)[Math.floor((latencies.length-1)*p)]!;
  const report={durationSeconds:Math.round((performance.now()-start)/1000),requests,accepted,expectedConflicts:conflicts,
    expectedUniqueDispatches:expected,uniqueDispatches:calls.size,stored,dispatches,duplicates,
    p50Ms:Number(percentile(.5).toFixed(2)),p95Ms:Number(percentile(.95).toFixed(2)),
    eventLoopP95Ms:Number((eventLoop.percentile(95)/1e6).toFixed(2)),peakRssMiB:Math.round(peakRss/1048576),realEmails:0};
  console.log(JSON.stringify(report));
  if(duplicates||stored!==expected||dispatches!==expected||calls.size!==expected)throw Error('Integrity invariant failed');
}finally{
  eventLoop.disable();db?.close();await app.close();rmSync(directory,{recursive:true,force:true});
}
