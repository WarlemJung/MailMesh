import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe,it,expect,afterEach,vi } from 'vitest';
import {openLedger} from './storage/ledger.js';
import { openQueue,recoverQueue } from './storage/queue.js';
import { buildApp } from './http/app.js';
import { attachManagedRoutes } from './http/managed.js';
import { ProviderError, type EmailProviderAdapter } from '@mailmesh/core';

const admin='admin-secret-with-more-than-thirty-two-characters';
const master=randomBytes(32);
const message={from:'sender@example.org',to:['receiver@example.org'],subject:'Private subject',text:'Private message',idempotencyKey:'order/1'};
const dirs:string[]=[];
const apps:ReturnType<typeof buildApp>[]=[];
function dbPath(){const dir=mkdtempSync(join(tmpdir(),'mailmesh-queue-'));dirs.push(dir);return join(dir,'ledger.sqlite');}
afterEach(async()=>{for(const app of apps.splice(0))await app.close();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
describe('durable queue',()=>{
  it('persists encrypted payload, deduplicates, fences claims and recovers offline',()=>{
    const path=dbPath();
    let q=openQueue(path,master);
    const first=q.enqueue('project-a',message);
    if(first.kind!=='ok')throw Error('enqueue failed');
    expect(q.enqueue('project-a',message)).toMatchObject({kind:'ok',replayed:true});
    expect(q.enqueue('project-a',{...message,text:'changed'})).toEqual({kind:'conflict'});
    expect(q.status('project-b',first.job.jobId)).toBeNull();
    q.close();
    q=openQueue(path,master);
    const row=q.take()!;
    expect(row.payload).not.toContain('Private message');
    expect(q.decrypt(row)).toEqual(message);
    expect(q.take()).toBeUndefined();
    q.close();
    expect(recoverQueue(path)).toBe(1);
    q=openQueue(path,master);
    expect(q.status('project-a',first.job.jobId)?.state).toBe('uncertain');
    expect(q.take()).toBeUndefined();
    expect(()=>q.finish(row,'accepted',null,'late')).toThrow();
    q.close();
    const db=new DatabaseSync(path);
    expect(db.prepare('SELECT payload FROM email_jobs').get()?.payload).toBeNull();
    db.close();
  });
  it('recovers a job whose linked delivery accepted before a crash without dispatching again',()=>{
    const path=dbPath(),ledger=openLedger(path,master),q=openQueue(path,master);
    const queued=q.enqueue('project-a',message);
    if(queued.kind!=='ok')throw Error('enqueue failed');
    const job=q.take()!;
    const claim=ledger.claim(message,100,100,'project-a',String(job.id));
    if(claim.state!=='new')throw Error('claim failed');
    claim.accept('already-accepted');
    q.close();ledger.close();
    expect(recoverQueue(path)).toBe(0);
    const reopened=openQueue(path,master);
    expect(reopened.status('project-a',queued.job.jobId)).toMatchObject({state:'accepted',providerMessageId:'already-accepted'});
    expect(reopened.take()).toBeUndefined();
    reopened.close();
  });
  it('only retries explicitly scheduled jobs and persists dead-letter state',()=>{
    const q=openQueue(dbPath(),master);
    const result=q.enqueue('project-a',message);
    if(result.kind!=='ok')throw Error('enqueue failed');
    const row=q.take()!;
    q.finish(row,'queued','provider_rate_limit',null,0);
    const next=q.take()!;
    expect(next.attempts).toBe(2);
    expect(()=>q.finish(row,'accepted')).toThrow();
    q.finish(next,'dead','provider_validation');
    expect(q.status('project-a',result.job.jobId)).toMatchObject({state:'dead',attempts:2});
    expect(q.take()).toBeUndefined();
    q.close();
  });
  async function setup(send:EmailProviderAdapter['send']){
    const path=dbPath(),app=buildApp();
    attachManagedRoutes(app,{controlDb:path+'.control',ledgerDb:path,adminKey:admin,masterKey:master.toString('base64url'),adapterFactory:()=>({id:'stub',send})});
    apps.push(app);
    const headers={authorization:'Bearer '+admin};
    const project=async(name:string)=>{
      const id=(await app.inject({method:'POST',url:'/v1/admin/projects',headers,payload:{name}})).json().id as string;
      const key=(await app.inject({method:'POST',url:'/v1/admin/projects/'+id+'/keys',headers,payload:{name:'service'}})).json().token as string;
      return {id,headers:{authorization:'Bearer '+key}};
    };
    const a=await project('A'),b=await project('B');
    expect((await app.inject({method:'POST',url:'/v1/admin/projects/'+a.id+'/providers',headers,payload:{kind:'resend',priority:0,token:'test-provider-token'}})).statusCode).toBe(201);
    return {app,a,b,path};
  }
  it('accepts asynchronously, isolates status and replays without a second send',async()=>{
    const send=vi.fn(async()=>({accepted:true,providerMessageId:'upstream-1'}));
    const {app,a,b}=await setup(send);
    const post=()=>app.inject({method:'POST',url:'/v1/email-jobs',headers:a.headers,payload:message});
    const first=await post();
    expect(first.statusCode).toBe(202);
    const id=first.json().jobId as string;
    const url='/v1/email-jobs/'+id;
    expect((await app.inject({url,headers:b.headers})).statusCode).toBe(404);
    await vi.waitFor(async()=>{expect((await app.inject({url,headers:a.headers})).json().state).toBe('accepted');},{timeout:4000});
    expect((await post()).json()).toMatchObject({jobId:id,replayed:true,state:'accepted'});
    expect(send).toHaveBeenCalledTimes(1);
    const sync=await app.inject({method:'POST',url:'/v1/emails',headers:a.headers,payload:message});
    expect(sync.statusCode).toBe(202);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('rejects cross-mode conflicts immediately and replays a synchronous acceptance as terminal job metadata',async()=>{
    const send=vi.fn(async()=>({accepted:true,providerMessageId:'sync-id'}));
    const {app,a}=await setup(send);
    const post=(url:string,payload:typeof message)=>app.inject({method:'POST',url,headers:a.headers,payload});
    expect((await post('/v1/emails',message)).statusCode).toBe(202);
    expect((await post('/v1/email-jobs',{...message,text:'different'})).statusCode).toBe(409);
    const replay=await post('/v1/email-jobs',message);
    expect(replay.json()).toMatchObject({state:'accepted',attempts:0,replayed:true,providerMessageId:'sync-id'});
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('reserves one namespace while the queue owns the key and while a synchronous call is in flight',async()=>{
    let resolve!: (value:{accepted:true;providerMessageId:string})=>void;
    const send=vi.fn(()=>new Promise<{accepted:true;providerMessageId:string}>(r=>{resolve=r;}));
    const {app,a}=await setup(send);
    const post=(url:string,payload:typeof message)=>app.inject({method:'POST',url,headers:a.headers,payload});
    const queued=await post('/v1/email-jobs',message);
    expect(queued.statusCode).toBe(202);
    expect((await post('/v1/emails',{...message,text:'different'})).json().error).toBe('idempotency_conflict');
    expect((await post('/v1/emails',message)).json().error).toBe('idempotency_pending');
    await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(1));
    resolve({accepted:true,providerMessageId:'queued-id'});
    await vi.waitFor(async()=>expect((await app.inject({url:'/v1/email-jobs/'+queued.json().jobId,headers:a.headers})).json().state).toBe('accepted'));
    const m={...message,idempotencyKey:'sync-in-flight'};
    const inFlight=post('/v1/emails',m);
    try{
      await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(2));
      expect((await post('/v1/email-jobs',m)).json().error).toBe('idempotency_pending');
      expect((await post('/v1/email-jobs',{...m,text:'different'})).json().error).toBe('idempotency_conflict');
    }finally{resolve({accepted:true,providerMessageId:'sync-id'});await inFlight;}
    expect(send).toHaveBeenCalledTimes(2);
  });
  it.each(['accepted','not_accepted'] as const)('reconciles queue, delivery and attempt atomically: %s',async(decision)=>{
    const send=vi.fn(async()=>{throw Error('network uncertainty');});
    const {app,a,path}=await setup(send);
    const queued=await app.inject({method:'POST',url:'/v1/email-jobs',headers:a.headers,payload:message});
    const url='/v1/email-jobs/'+queued.json().jobId;
    await vi.waitFor(async()=>expect((await app.inject({url,headers:a.headers})).json().state).toBe('uncertain'));
    const result=await app.inject({method:'POST',url:'/v1/admin/projects/'+a.id+'/deliveries/reconcile',
      headers:{authorization:'Bearer '+admin},payload:{idempotencyKey:message.idempotencyKey,decision,
        ...(decision==='accepted'?{providerMessageId:'verified-id'}:{}),confirmation:'I_HAVE_CHECKED_PROVIDER_RECORDS'}});
    expect(result.statusCode).toBe(200);
    expect((await app.inject({url,headers:a.headers})).json()).toMatchObject({state:decision==='accepted'?'accepted':'dead',
      providerMessageId:decision==='accepted'?'verified-id':null});
    const db=new DatabaseSync(path);
    expect(db.prepare('SELECT state,upstream_message_id FROM provider_attempts').get()).toMatchObject({state:decision==='accepted'?'accepted':'rejected',upstream_message_id:decision==='accepted'?'verified-id':null});
    expect(db.prepare('SELECT dispatch_id,job_id FROM reconciliation_audit').get()).toMatchObject({dispatch_id:expect.any(String),job_id:queued.json().jobId});
    expect(db.prepare('SELECT payload FROM email_jobs').get()?.payload).toBeNull();
    db.close();
    const replay=await app.inject({method:'POST',url:'/v1/emails',headers:a.headers,payload:message});
    expect(replay.statusCode).toBe(decision==='accepted'?202:409);
    if(decision==='not_accepted')expect(replay.json().error).toBe('idempotency_closed');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('retries definitive rate limiting, then accepts via the same ledger',async()=>{
    const send=vi.fn<EmailProviderAdapter['send']>()
      .mockRejectedValueOnce(new ProviderError(429,'1'))
      .mockResolvedValueOnce({accepted:true,providerMessageId:'after-retry'});
    const {app,a,path}=await setup(send);
    const first=await app.inject({method:'POST',url:'/v1/email-jobs',headers:a.headers,payload:message});
    const url='/v1/email-jobs/'+first.json().jobId;
    await vi.waitFor(async()=>{
      expect((await app.inject({url,headers:a.headers})).json()).toMatchObject({state:'queued',attempts:1,error:'provider_rate_limit'});
    },{timeout:4000});
    // Keep the production Retry-After intact; advance only the test job's schedule
    // after the provider cooldown has elapsed.
    await new Promise(resolve=>setTimeout(resolve,1100));
    const db=new DatabaseSync(path);
    db.prepare('UPDATE email_jobs SET available_at=0 WHERE id=?').run(first.json().jobId);
    db.close();
    await vi.waitFor(async()=>{expect((await app.inject({url,headers:a.headers})).json().state).toBe('accepted');},{timeout:4000});
    expect(send).toHaveBeenCalledTimes(2);
  },10000);
  it('moves definitive invalid messages to the DLQ without retry',async()=>{
    const send=vi.fn(async()=>{throw new ProviderError(422);});
    const {app,a}=await setup(send);
    const first=await app.inject({method:'POST',url:'/v1/email-jobs',headers:a.headers,payload:message});
    const url='/v1/email-jobs/'+first.json().jobId;
    await vi.waitFor(async()=>{
      expect((await app.inject({url,headers:a.headers})).json()).toMatchObject({state:'dead',attempts:1,error:'provider_validation'});
    },{timeout:4000});
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('never retries an ambiguous upstream outcome',async()=>{
    const send=vi.fn(async()=>{throw Error('network uncertainty');});
    const {app,a}=await setup(send);
    const first=await app.inject({method:'POST',url:'/v1/email-jobs',headers:a.headers,payload:message});
    const url='/v1/email-jobs/'+first.json().jobId;
    await vi.waitFor(async()=>{expect((await app.inject({url,headers:a.headers})).json().state).toBe('uncertain');},{timeout:4000});
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([false,true])('refuses a different master key before consuming jobs (legacy=%s)',async legacy=>{
    const {app,a,path}=await setup(async()=>{throw Error('unexpected dispatch');});
    await app.close();
    const q=openQueue(path,master);
    q.enqueue(a.id,message);
    q.close();
    if(legacy){
      for(const file of [path,path+'.control']){
        const db=new DatabaseSync(file);
        db.exec('DROP TABLE master_check');
        db.close();
      }
    }
    const start=(key:Buffer)=>{
      const next=buildApp();
      attachManagedRoutes(next,{controlDb:path+'.control',ledgerDb:path,adminKey:admin,masterKey:key.toString('base64url'),
        adapterFactory:()=>({id:'stub',send:async()=>{throw Error('unexpected dispatch');}})});
      return next;
    };
    expect(()=>start(randomBytes(32))).toThrow('MAILMESH_MASTER_KEY');
    const db=new DatabaseSync(path);
    expect(db.prepare('SELECT state,attempts,payload IS NOT NULL AS preserved FROM email_jobs').get())
      .toMatchObject({state:'queued',attempts:0,preserved:1});
    db.close();
    const reopened=start(master);
    await reopened.close();
    expect(()=>start(randomBytes(32))).toThrow('MAILMESH_MASTER_KEY');
  });
  it('requires proof when only legacy project keys remain',async()=>{
    const {app,a,path}=await setup(async()=>{throw Error('unexpected dispatch');});
    await app.close();
    const control=new DatabaseSync(path+'.control');
    control.exec('DROP TABLE master_check; DELETE FROM providers; DELETE FROM provider_credentials');
    control.close();
    const ledger=new DatabaseSync(path);
    ledger.exec('DROP TABLE master_check');
    ledger.close();
    const options={controlDb:path+'.control',ledgerDb:path,adminKey:admin,masterKey:master.toString('base64url')};
    expect(()=>attachManagedRoutes(buildApp(),options)).toThrow('MAILMESH_UPGRADE_PROJECT_KEY');
    expect(()=>attachManagedRoutes(buildApp(),{...options,upgradeProjectKey:'invalid'})).toThrow('MAILMESH_UPGRADE_PROJECT_KEY');
    const upgraded=buildApp();
    attachManagedRoutes(upgraded,{...options,upgradeProjectKey:a.headers.authorization.slice(7)});
    await upgraded.close();
    const again=buildApp();
    attachManagedRoutes(again,options);
    await again.close();
  });
  it('keeps ownership fenced across deferrals',()=>{
    const q=openQueue(dbPath(),master);
    try{
      q.enqueue('project-a',message);
      const first=q.take()!;
      q.defer(first,'all_provider_circuits_open',0);
      const next=q.take()!;
      expect(()=>q.finish(first,'dead')).toThrow('ownership');
      q.finish(next,'accepted',null,'ok');
      expect(q.status('project-a',String(next.id))).toMatchObject({attempts:1,state:'accepted'});
    } finally {q.close();}
  });
  it('quarantines unreadable ciphertext without erasing it or calling a provider',async()=>{
    const send=vi.fn(async()=>({accepted:true,providerMessageId:'unused'}));
    const {app,a,path}=await setup(send);
    const first=await app.inject({method:'POST',url:'/v1/email-jobs',headers:a.headers,payload:message});
    const db=new DatabaseSync(path);
    try {
      db.exec("UPDATE email_jobs SET tag='broken'");
      await vi.waitFor(async()=>{
        const status=await app.inject({url:'/v1/email-jobs/'+first.json().jobId,headers:a.headers});
        expect(status.json()).toMatchObject({state:'uncertain',error:'payload_unreadable'});
      },{timeout:4000});
      expect(db.prepare('SELECT payload,nonce,tag FROM email_jobs').get())
        .toMatchObject({payload:expect.any(String),nonce:expect.any(String),tag:'broken'});
      expect(send).not.toHaveBeenCalled();
    } finally {db.close();}
  });
  it('waits out a full open circuit without using the job retry budget',async()=>{
    vi.useFakeTimers({toFake:['Date','setInterval','clearInterval']});
    try{
      const send=vi.fn(async()=>({accepted:true,providerMessageId:'recovered'}));
      for(let i=0;i<3;i++)send.mockRejectedValueOnce(new ProviderError(500));
      const {app,a}=await setup(send);
      for(let i=0;i<3;i++){
        const result=await app.inject({method:'POST',url:'/v1/emails',headers:a.headers,
          payload:{...message,idempotencyKey:'before-'+i}});
        expect(result.statusCode).toBe(502);
      }
      const first=await app.inject({method:'POST',url:'/v1/email-jobs',headers:a.headers,payload:message});
      const status=async()=>(await app.inject({url:'/v1/email-jobs/'+first.json().jobId,headers:a.headers})).json();
      await vi.advanceTimersByTimeAsync(31000);
      expect(await status()).toMatchObject({state:'queued',attempts:0,error:'all_provider_circuits_open'});
      expect(send).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(31000);
      expect(await status()).toMatchObject({state:'accepted',attempts:1});
      expect(send).toHaveBeenCalledTimes(4);
      await app.close();
      apps.splice(apps.indexOf(app),1);
    } finally {vi.useRealTimers();}
  });
  it('drains the active job but starts no new job during shutdown',async()=>{
    let resolve!: (r:{accepted:true;providerMessageId:string})=>void;
    const send=vi.fn(()=>new Promise<{accepted:true;providerMessageId:string}>(r=>{resolve=r;}));
    const {app,a,path}=await setup(send);
    for(const idempotencyKey of ['jobA','jobB']){
      await app.inject({method:'POST',url:'/v1/email-jobs',headers:a.headers,payload:{...message,idempotencyKey}});
    }
    await vi.waitFor(()=>expect(send).toHaveBeenCalledOnce(),{timeout:4000});
    const closed=app.close();
    await new Promise(done=>setImmediate(done));
    resolve({accepted:true,providerMessageId:'done'});
    await closed;
    apps.splice(apps.indexOf(app),1);
    const db=new DatabaseSync(path);
    expect(db.prepare('SELECT state FROM email_jobs ORDER BY state').all()).toEqual([{state:'accepted'},{state:'queued'}]);
    db.close();
    expect(send).toHaveBeenCalledOnce();
  });
});
