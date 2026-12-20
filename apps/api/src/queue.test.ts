import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe,it,expect,afterEach,vi } from 'vitest';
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
});
