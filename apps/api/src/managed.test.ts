import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { EmailProviderAdapter } from '@mailmesh/core';
import { buildApp } from './http/app.js';
import { attachManagedRoutes } from './http/managed.js';
import { ProviderError } from '@mailmesh/core';
import { CircuitBreaker } from './resilience/circuit.js';
import { brevo } from '@mailmesh/adapter-brevo';

const ADMIN = 'admin-secret-with-more-than-thirty-two-characters';
const sender = { from: 'sender@example.org', to: ['recipient@example.org'], subject:'Hi', text:'Hello', idempotencyKey:'order/1' };
const adminHeaders = { authorization: 'Bearer ' + ADMIN };
const dirs: string[]=[];
const apps: ReturnType<typeof buildApp>[]=[];
function setup(factory: (kind:'resend'|'brevo', token:string) => EmailProviderAdapter, limits:{perMinute?:number;daily?:number}={}) {
  const dir=mkdtempSync(join(tmpdir(),'mailmesh-managed-'));dirs.push(dir);
  const app=buildApp();
  attachManagedRoutes(app,{
    adminKey:ADMIN, masterKey:randomBytes(32).toString('base64url'),
    controlDb:join(dir,'control.sqlite'), ledgerDb:join(dir,'ledger.sqlite'),
    adapterFactory:factory,
    ...limits,
  });
  apps.push(app);
  return { app, dir };
}
async function project(app:ReturnType<typeof buildApp>, name='Example') {
  const result=await app.inject({method:'POST',url:'/v1/admin/projects',headers:adminHeaders,payload:{name}});
  expect(result.statusCode).toBe(201);
  return result.json().id as string;
}
async function issueKey(app:ReturnType<typeof buildApp>,projectId:string) {
  const response=await app.inject({method:'POST',url:`/v1/admin/projects/${projectId}/keys`,
    headers:adminHeaders,payload:{name:'service'}});
  expect(response.statusCode).toBe(201);
  return response.json() as {id:string;token:string};
}
async function addProvider(app:ReturnType<typeof buildApp>,projectId:string,kind:'resend'|'brevo',priority:number,token:string) {
  return app.inject({method:'POST',url:`/v1/admin/projects/${projectId}/providers`,
    headers:adminHeaders,payload:{kind,priority,token}});
}
afterEach(async()=>{
  for(const app of apps.splice(0)) await app.close();
  for(const dir of dirs.splice(0)) rmSync(dir,{recursive:true,force:true});
});
describe('managed control plane',()=>{
  it('authenticates before schema validation and exposes managed readiness',async()=>{
    const {app}=setup(()=>({id:'stub',send:async()=>({accepted:true,providerMessageId:'ok'})}));
    expect((await app.inject('/ready')).statusCode).toBe(200);
    expect((await app.inject({method:'POST',url:'/v1/emails',payload:{}})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url:'/v1/emails',headers:{authorization:'Bearer invalid'},payload:{}})).statusCode).toBe(401);
    const id=await project(app),key=await issueKey(app,id);
    expect((await app.inject({method:'POST',url:'/v1/emails',headers:{authorization:'Bearer '+key.token},payload:{}})).statusCode).toBe(400);
  });
  it('requires admin authentication and stores secrets encrypted',async()=>{
    const {app,dir}=setup(()=>({id:'stub',send:async()=>({accepted:true,providerMessageId:'abc'})}));
    expect((await app.inject({method:'POST',url:'/v1/admin/projects',payload:{name:'X'}})).statusCode).toBe(401);
    const id=await project(app);
    const key=await issueKey(app,id);
    expect(key.token.startsWith('mm_')).toBe(true);
    expect((await addProvider(app,id,'resend',0,'SUPER_SECRET_PROVIDER_TOKEN')).statusCode).toBe(201);
    const raw=readFileSync(join(dir,'control.sqlite')).toString('latin1');
    expect(raw).not.toContain('SUPER_SECRET_PROVIDER_TOKEN');
    expect(raw).not.toContain(key.token);
    const keys=await app.inject({url:`/v1/admin/projects/${id}/keys`,headers:adminHeaders});
    expect(keys.body).not.toContain(key.token);
    const providers=await app.inject({url:`/v1/admin/projects/${id}/providers`,headers:adminHeaders});
    expect(providers.body).not.toContain('SUPER_SECRET_PROVIDER_TOKEN');
  });
  it('uses project-scoped keys, replays, and supports revocation',async()=>{
    const calls:string[]=[];
    const {app}=setup((kind)=>({id:kind,send:async m=>{
      calls.push(m.idempotencyKey);
      return {accepted:true,providerMessageId:'msg-'+calls.length};
    }}));
    const a=await project(app,'a'),b=await project(app,'b');
    const ka=await issueKey(app,a),kb=await issueKey(app,b);
    await addProvider(app,a,'resend',1,'long-provider-token-123');
    await addProvider(app,b,'resend',1,'long-provider-token-456');
    const send=(token:string)=>app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+token},payload:sender});
    expect((await send(ka.token)).statusCode).toBe(202);
    const replay=await send(ka.token);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().replayed).toBe(true);
    expect((await send(kb.token)).statusCode).toBe(202);
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toBe(calls[1]);
    const revoked=await app.inject({method:'DELETE',url:`/v1/admin/projects/${a}/keys/${ka.id}`,
      headers:adminHeaders});
    expect(revoked.statusCode).toBe(204);
    expect((await send(ka.token)).statusCode).toBe(401);
  });
  it('replays accepted messages even when all provider circuits are open',async()=>{
    let fail=false, attempts=0;
    const {app}=setup(()=>({id:'resend',send:async()=>{
      attempts++;
      if(fail) throw new ProviderError(403);
      return {accepted:true,providerMessageId:'accepted-before-circuit'};
    }}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'long-provider-token-123');
    const send=(body=sender)=>app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+key.token},payload:body});
    expect((await send()).statusCode).toBe(202);
    fail=true;
    for(let i=0;i<3;i++){
      const rejected=await send({...sender,idempotencyKey:'blocked-'+i});
      expect(rejected.statusCode).toBe(502);
      expect(rejected.json().error).toBe('provider_configuration');
    }
    expect((await app.inject({url:'/v1/admin/circuits',headers:adminHeaders})).json().circuits[0].open).toBe(true);
    const replay=await send();
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toEqual({accepted:true,providerMessageId:'accepted-before-circuit',replayed:true});
    const conflict=await send({...sender,text:'Changed content'});
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toBe('idempotency_conflict');
    const newSend=await send({...sender,idempotencyKey:'new-while-open'});
    expect(newSend.statusCode).toBe(503);
    expect(newSend.json().error).toBe('all_provider_circuits_open');
    expect(attempts).toBe(4);
  });
  it('replays accepted messages after all providers are disabled',async()=>{
    let sends=0;
    const {app}=setup(()=>({id:'resend',send:async()=>({accepted:true,providerMessageId:'id-'+(++sends)})}));
    const id=await project(app),key=await issueKey(app,id);
    const provider=(await addProvider(app,id,'resend',0,'resend-secret-token')).json() as {id:string};
    const send=(body=sender)=>app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+key.token},payload:body});
    expect((await send()).statusCode).toBe(202);
    expect((await app.inject({method:'DELETE',url:`/v1/admin/projects/${id}/providers/${provider.id}`,headers:adminHeaders})).statusCode).toBe(204);
    expect((await send()).json().replayed).toBe(true);
    expect((await send({...sender,idempotencyKey:'not-accepted-yet'})).json().error).toBe('no_provider');
    expect(sends).toBe(1);
  });
  it('updates provider priority without replacing tokens and changes routing for new sends', async()=>{
    const calls:string[]=[];
    const {app}=setup(kind=>({id:kind,send:async()=>{
      calls.push(kind); return {accepted:true,providerMessageId:'upstream-'+calls.length};
    }}));
    const a=await project(app,'A'),b=await project(app,'B'),key=await issueKey(app,a);
    const resendId=(await addProvider(app,a,'resend',0,'private-resend-secret')).json().id as string;
    const brevoId=(await addProvider(app,a,'brevo',0,'private-brevo-secret')).json().id as string;
    const path=(projectId:string,id:string)=>'/v1/admin/projects/'+projectId+'/providers/'+id;
    const update=(projectId:string,id:string,body:Record<string,unknown>)=>app.inject({
      method:'PATCH',url:path(projectId,id),
      headers:{...adminHeaders,'content-type':'application/json'},payload:JSON.stringify(body),
    });
    expect((await app.inject({method:'PATCH',url:path(a,resendId),payload:{priority:2}})).statusCode).toBe(401);
    for(const priority of [-1,1.5,10001,'invalid'])
      expect((await update(a,resendId,{priority})).statusCode).toBe(400);
    expect((await update(a,resendId,{})).statusCode).toBe(400);
    expect((await update(a,resendId,{priority:2,token:'injected'})).statusCode).toBe(400);
    expect((await update(b,resendId,{priority:2})).statusCode).toBe(404);
    const updated=await update(a,resendId,{priority:2});
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({id:resendId,kind:'resend',priority:2,enabled:1});
    expect(updated.body).not.toContain('private-resend-secret');
    const list=await app.inject({url:'/v1/admin/projects/'+a+'/providers',headers:adminHeaders});
    expect(list.json().providers[0].id).toBe(brevoId);
    const send=(idempotencyKey:string)=>app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+key.token},payload:{...sender,idempotencyKey}});
    expect((await send('routing-1')).json().provider).toBe('brevo');
    expect((await update(a,resendId,{priority:0})).statusCode).toBe(200);
    expect((await update(a,brevoId,{priority:3})).statusCode).toBe(200);
    expect((await send('routing-2')).json().provider).toBe('resend');
    expect((await send('routing-1')).json()).toMatchObject({replayed:true,providerMessageId:'upstream-1'});
    expect(calls).toEqual(['brevo','resend']);
    expect((await app.inject({method:'DELETE',url:path(a,resendId),headers:adminHeaders})).statusCode).toBe(204);
    expect((await update(a,resendId,{priority:5})).statusCode).toBe(404);
  });
  it('renames projects and soft-deactivates without exposing credentials or affecting other projects',async()=>{
    const {app}=setup(kind=>({id:kind,send:async()=>({accepted:true,providerMessageId:'upstream-accepted'})}));
    const first=await project(app,'Before');
    const second=await project(app,'Other');
    const firstKey=await issueKey(app,first);
    const secondKey=await issueKey(app,second);
    const provider=(await addProvider(app,first,'resend',0,'nonpublic-secret')).json() as {id:string};
    await addProvider(app,second,'brevo',0,'other-secret');
    const path='/v1/admin/projects/'+first;
    const rename=(body:Record<string,unknown>)=>app.inject({
      method:'PATCH',url:path,headers:{...adminHeaders,'content-type':'application/json'},
      payload:JSON.stringify(body),
    });
    expect((await app.inject({method:'PATCH',url:path,payload:{name:'Unauthorized'}})).statusCode).toBe(401);
    expect((await rename({name:''})).statusCode).toBe(400);
    expect((await rename({name:'X',extra:'not-allowed'})).statusCode).toBe(400);
    expect((await rename({name:'Renamed'})).json()).toMatchObject({id:first,name:'Renamed',active:1});
    expect((await app.inject({method:'DELETE',url:path})).statusCode).toBe(401);
    expect((await app.inject({method:'DELETE',url:path,headers:adminHeaders})).statusCode).toBe(204);
    expect((await app.inject({method:'DELETE',url:path,headers:adminHeaders})).statusCode).toBe(404);
    expect((await rename({name:'Cannot rename'})).statusCode).toBe(404);
    const list=(await app.inject({url:'/v1/admin/projects',headers:adminHeaders})).json().projects as Array<{id:string;active:number;name:string}>;
    expect(list.find(p=>p.id===first)).toMatchObject({active:0,name:'Renamed'});
    expect(list.find(p=>p.id===second)?.active).toBe(1);
    const send=(token:string,key:string)=>app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+token},payload:{...sender,idempotencyKey:key}});
    expect((await send(firstKey.token,'old-project')).statusCode).toBe(401);
    expect((await send(secondKey.token,'active-project')).statusCode).toBe(202);
    const createKey=await app.inject({method:'POST',url:path+'/keys',headers:adminHeaders,payload:{name:'new'}});
    expect(createKey.statusCode).toBe(404);
    const createProvider=await addProvider(app,first,'brevo',1,'new-token');
    expect(createProvider.statusCode).toBe(404);
    const retained=(await app.inject({url:path+'/providers',headers:adminHeaders})).json().providers as Array<{id:string}>;
    expect(retained.some(p=>p.id===provider.id)).toBe(true);
  });
  it('rejects blank names, trims project names and preserves the selected project identity',async()=>{
    const {app}=setup(()=>({id:'stub',send:async()=>({accepted:true,providerMessageId:'no-send'})}));
    const create=(name:string)=>app.inject({method:'POST',url:'/v1/admin/projects',headers:adminHeaders,payload:{name}});
    expect((await create('   ')).statusCode).toBe(400);
    expect((await create('\t \n')).statusCode).toBe(400);
    const created=await create('  Project Alpha  ');
    expect(created.statusCode).toBe(201);
    expect(created.json().name).toBe('Project Alpha');
    const id=created.json().id as string;
    const rename=(name:string)=>app.inject({method:'PATCH',url:'/v1/admin/projects/'+id,headers:adminHeaders,payload:{name}});
    expect((await rename('    ')).statusCode).toBe(400);
    expect((await rename('  Project Beta   ')).json()).toMatchObject({id,name:'Project Beta'});
    const all=(await app.inject({url:'/v1/admin/projects',headers:adminHeaders})).json().projects as Array<{id:string;name:string}>;
    expect(all.find(p=>p.id===id)?.name).toBe('Project Beta');
    const key=await issueKey(app,id);
    expect(key.token.startsWith('mm_')).toBe(true);
  });
  it('returns 404 on missing project IDs but preserves archived project audit read access',async()=>{
    const {app}=setup(()=>({id:'stub',send:async()=>({accepted:true,providerMessageId:'ok'})}));
    const missing='00000000-0000-4000-8000-000000000000';
    const base='/v1/admin/projects/'+missing;
    for(const path of [base+'/keys',base+'/providers',base+'/deliveries/reconciliations']){
      const response=await app.inject({url:path,headers:adminHeaders});
      expect(response.statusCode).toBe(404);
      expect(response.json().error).toBe('not_found');
    }
    const payload={idempotencyKey:'missing-key'};
    expect((await app.inject({method:'POST',url:base+'/deliveries/inspect',headers:adminHeaders,payload})).statusCode).toBe(404);
    expect((await app.inject({method:'POST',url:base+'/deliveries/reconcile',headers:adminHeaders,payload:{...payload,decision:'not_accepted',confirmation:'I_HAVE_CHECKED_PROVIDER_RECORDS'}})).statusCode).toBe(404);
    const existing=await project(app);
    const active='/v1/admin/projects/'+existing;
    expect((await app.inject({method:'DELETE',url:active,headers:adminHeaders})).statusCode).toBe(204);
    expect((await app.inject({url:active+'/keys',headers:adminHeaders})).statusCode).toBe(200);
    expect((await app.inject({url:active+'/providers',headers:adminHeaders})).statusCode).toBe(200);
  });
  it('sets browser defense headers without weakening access controls',async()=>{
    const {app}=setup(()=>({id:'stub',send:async()=>({accepted:true,providerMessageId:'ok'})}));
    for(const path of ['/health','/ready','/v1/admin/projects']){
      const response=await app.inject({url:path});
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      if(path.startsWith('/v1/admin')) expect(response.statusCode).toBe(401);
    }
  });
  it('records circuit failures on accepted:false and blocks ambiguous fallback',async()=>{
    const calls:string[]=[];
    const {app}=setup(kind=>({id:kind,send:async()=>{
      calls.push(kind);return {accepted:false,providerMessageId:'not-confirmed'};
    }}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-key-1234');
    await addProvider(app,id,'brevo',1,'brevo-key-5678');
    const send=()=>app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+key.token},payload:sender});
    expect((await send()).json().error).toBe('delivery_uncertain');
    expect((await send()).json().error).toBe('idempotency_pending');
    expect(calls).toEqual(['resend']);
    const circuits=(await app.inject({url:'/v1/admin/circuits',headers:adminHeaders})).json().circuits as Array<{failures:number}>;
    expect(circuits[0]?.failures).toBe(1);
  });
  it('preserves upstream Retry-After after mixed 429 then 401',async()=>{
    const calls:string[]=[];
    const {app}=setup(kind=>({id:kind,send:async()=>{
      calls.push(kind);throw new ProviderError(kind==='resend'?429:401,kind==='resend'?'42':null);
    }}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-key-1234');
    await addProvider(app,id,'brevo',1,'brevo-key-5678');
    const result=await app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+key.token},payload:sender});
    expect(result.statusCode).toBe(429);
    expect(result.headers['retry-after']).toBe('42');
    expect(result.json().error).toBe('provider_rate_limit');
    expect(calls).toEqual(['resend','brevo']);
  });
  it('returns the earliest usable account Retry-After rather than the last 429',async()=>{
    const {app}=setup(kind=>({id:kind,send:async()=>{throw new ProviderError(429,kind==='resend'?'5':'120');}}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-token');
    await addProvider(app,id,'brevo',1,'brevo-token');
    const response=await app.inject({method:'POST',url:'/v1/emails',headers:{authorization:'Bearer '+key.token},payload:sender});
    expect(response.statusCode).toBe(429);
    expect(Number(response.headers['retry-after'])).toBe(5);
  });
  it('advertises immediate retry when an earlier cooldown expires during a slower fallback',async()=>{
    const now=Date.now();
    const clock=vi.spyOn(Date,'now').mockReturnValue(now);
    try{
      const {app}=setup(kind=>({id:kind,send:async()=>{
        if(kind==='resend')throw new ProviderError(429,'5');
        clock.mockReturnValue(now+6000);throw new ProviderError(429,'120');
      }}));
      const id=await project(app),key=await issueKey(app,id);
      await addProvider(app,id,'resend',0,'resend-token');
      await addProvider(app,id,'brevo',1,'brevo-token');
      const response=await app.inject({method:'POST',url:'/v1/emails',headers:{authorization:'Bearer '+key.token},payload:sender});
      expect(response.statusCode).toBe(429);
      expect(Number(response.headers['retry-after'])).toBe(1);
    }finally{clock.mockRestore();}
  });
  it('does not advertise early retry when the first account has exhausted local quota',async()=>{
    const {app}=setup(kind=>({id:kind,send:async()=>{throw new ProviderError(429,kind==='resend'?'5':'120');}}));
    const id=await project(app),key=await issueKey(app,id);
    expect((await app.inject({method:'PATCH',url:'/v1/admin/provider-accounts/resend:default',headers:adminHeaders,payload:{perMinute:60,daily:1}})).statusCode).toBe(200);
    await addProvider(app,id,'resend',0,'resend-token');
    await addProvider(app,id,'brevo',1,'brevo-token');
    const response=await app.inject({method:'POST',url:'/v1/emails',headers:{authorization:'Bearer '+key.token},payload:sender});
    expect(response.statusCode).toBe(429);
    const untilMidnight=86400-Math.floor(Date.now()/1000)%86400;
    expect(Number(response.headers['retry-after'])).toBeGreaterThanOrEqual(Math.min(Math.max(untilMidnight,5),120)-1);
  });
  it('records a skipped dispatch as definitive when breaker acquisition refuses before network I/O',async()=>{
    const calls:string[]=[];
    const {app}=setup(kind=>({id:kind,send:async()=>{calls.push(kind);return {accepted:true,providerMessageId:'ok'};}}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-token');
    await addProvider(app,id,'brevo',1,'brevo-token');
    const spy=vi.spyOn(CircuitBreaker.prototype,'tryAcquire').mockReturnValueOnce(false);
    try{
      const response=await app.inject({method:'POST',url:'/v1/emails',headers:{authorization:'Bearer '+key.token},payload:sender});
      expect(response.statusCode).toBe(202);
      expect(calls).toEqual(['brevo']);
      const attempts=(await app.inject({url:'/v1/admin/projects/'+id+'/deliveries/attempts',headers:adminHeaders})).json().attempts;
      expect(attempts).toHaveLength(2);
      expect(attempts).toContainEqual(expect.objectContaining({state:'rejected',upstream_status:null}));
      expect(attempts).toContainEqual(expect.objectContaining({state:'accepted',upstream_message_id:'ok'}));
    }finally{spy.mockRestore();}
  });
  it('supports worst-case escaped and multibyte UTF-8 data up to the configured JSON byte limit',async()=>{
    const {app}=setup(()=>({id:'stub',send:async()=>({accepted:true,providerMessageId:'large-message'})}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-token');
    const headers={authorization:'Bearer '+key.token};
    const payload={...sender,html:'😀'.repeat(280000)};
    expect((await app.inject({method:'POST',url:'/v1/emails',headers,payload})).statusCode).toBe(202);
    expect((await app.inject({method:'POST',url:'/v1/email-jobs',headers,payload:{...payload,idempotencyKey:'large-queue'}})).statusCode).toBe(202);
    expect((await app.inject({method:'POST',url:'/v1/emails',headers,payload:{...sender,html:'x'.repeat(4*1024*1024)}})).statusCode).toBe(413);
  });
  it('reattaches a disabled link with its original identity, refuses duplicate active links and clears circuits on global disable',async()=>{
    const {app}=setup(()=>({id:'stub',send:async()=>{throw Error('down');}}));
    const id=await project(app),key=await issueKey(app,id);
    const headers={authorization:'Bearer '+key.token};
    const base='/v1/admin/projects/'+id;
    const created=(await addProvider(app,id,'resend',0,'resend-token')).json();
    const link=()=>app.inject({method:'POST',url:base+'/provider-links',headers:adminHeaders,payload:{credentialId:created.credentialId,priority:2,weight:3}});
    expect((await link()).statusCode).toBe(409);
    expect((await app.inject({method:'DELETE',url:base+'/providers/'+created.id,headers:adminHeaders})).statusCode).toBe(204);
    const restored=await link();
    expect(restored.statusCode).toBe(201);
    expect(restored.json()).toMatchObject({id:created.id,priority:2,weight:3});
    expect((await app.inject({method:'POST',url:'/v1/emails',headers,payload:sender})).statusCode).toBe(502);
    expect((await app.inject({url:'/v1/admin/circuits',headers:adminHeaders})).json().circuits).toHaveLength(1);
    expect((await app.inject({method:'DELETE',url:'/v1/admin/provider-credentials/'+created.credentialId,headers:adminHeaders})).statusCode).toBe(204);
    expect((await app.inject({url:'/v1/admin/circuits',headers:adminHeaders})).json().circuits).toEqual([]);
    expect((await link()).statusCode).toBe(409);
  });
  it('cleans stale circuit entries when providers are disabled or projects deactivated',async()=>{
    const {app}=setup(kind=>({id:kind,send:async()=>{throw new ProviderError(401);}}));
    const id=await project(app),key=await issueKey(app,id);
    const resendId=(await addProvider(app,id,'resend',0,'resend-token-123456')).json().id as string;
    const send=(suffix:string)=>app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+key.token},
      payload:{...sender,idempotencyKey:'circuit-test-'+suffix}});
    const circuits=async()=>{
      const r=await app.inject({url:'/v1/admin/circuits',headers:adminHeaders});
      expect(r.statusCode).toBe(200);
      return r.json().circuits as Array<{id:string;failures:number}>;
    };
    expect((await send('one')).statusCode).toBe(502);
    expect(await circuits()).toMatchObject([{id:resendId,failures:1}]);
    expect((await app.inject({method:'DELETE',
      url:'/v1/admin/projects/'+id+'/providers/'+resendId,headers:adminHeaders})).statusCode).toBe(204);
    expect(await circuits()).toEqual([]);
    const brevoId=(await addProvider(app,id,'brevo',1,'brevo-token-123456')).json().id as string;
    expect((await send('two')).statusCode).toBe(502);
    expect(await circuits()).toMatchObject([{id:brevoId,failures:1}]);
    expect((await app.inject({method:'DELETE',url:'/v1/admin/projects/'+id,headers:adminHeaders})).statusCode).toBe(204);
    expect(await circuits()).toEqual([]);
    expect((await send('three')).statusCode).toBe(401);
  });
  it('uses Brevo after a definitive Resend 429',async()=>{
    const calls:string[]=[];
    const {app}=setup((kind)=>({id:kind,send:async()=>{
      calls.push(kind);
      if(kind==='resend') throw new ProviderError(429);
      return {accepted:true,providerMessageId:'via-brevo'};
    }}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-secret-key');
    await addProvider(app,id,'brevo',1,'brevo-secret-key');
    const result=await app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+key.token},payload:sender});
    expect(result.statusCode).toBe(202);
    expect(result.json().provider).toBe('brevo');
    expect(calls).toEqual(['resend','brevo']);
  });
  it('never fails over on an ambiguous timeout',async()=>{
    const calls:string[]=[];
    const {app}=setup(kind=>({id:kind,send:async()=>{
      calls.push(kind);
      throw new DOMException('Timed out','TimeoutError');
    }}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-secret-key');
    await addProvider(app,id,'brevo',1,'brevo-secret-key');
    const send=()=>app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+key.token},payload:sender});
    expect((await send()).statusCode).toBe(504);
    expect((await send()).json().error).toBe('idempotency_pending');
    expect(calls).toEqual(['resend']);
  });
  it('manually reconciles a timed-out send with an audit trail and no duplicate', async () => {
    let attempts=0;
    const {app}=setup(()=>({id:'stub',send:async()=>{
      attempts++;
      throw new DOMException('Timed out','TimeoutError');
    }}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-provider-token');
    const send=()=>app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+key.token},payload:sender});
    expect((await send()).statusCode).toBe(504);
    const inspect=await app.inject({method:'POST',
      url:`/v1/admin/projects/${id}/deliveries/inspect`,headers:adminHeaders,
      payload:{idempotencyKey:sender.idempotencyKey}});
    expect(inspect.json().status).toBe('pending');
    const reconcile=await app.inject({method:'POST',
      url:`/v1/admin/projects/${id}/deliveries/reconcile`,headers:adminHeaders,
      payload:{idempotencyKey:sender.idempotencyKey,decision:'accepted',
        providerMessageId:'confirmed-provider-id',confirmation:'I_HAVE_CHECKED_PROVIDER_RECORDS'}});
    expect(reconcile.statusCode).toBe(200);
    const replay=await send();
    expect(replay.statusCode).toBe(202);
    expect(replay.json().providerMessageId).toBe('confirmed-provider-id');
    expect(attempts).toBe(1);
    const history=await app.inject({url:`/v1/admin/projects/${id}/deliveries/reconciliations`,headers:adminHeaders});
    expect(history.json().reconciliations).toHaveLength(1);
    expect(history.json().reconciliations[0].decision).toBe('accepted');
  });
  it('enforces dispatch budgets independently for each project',async()=>{
    const {app}=setup(()=>({id:'stub',send:async()=>({accepted:true,providerMessageId:'accepted'})}),{perMinute:1});
    const first=await project(app,'A'),second=await project(app,'B');
    const a=await issueKey(app,first),b=await issueKey(app,second);
    await addProvider(app,first,'resend',0,'token-alpha-key');
    await addProvider(app,second,'resend',0,'token-bravo-key');
    const send=(token:string,key:string)=>app.inject({method:'POST',url:'/v1/emails',
      headers:{authorization:'Bearer '+token},payload:{...sender,idempotencyKey:key}});
    expect((await send(a.token,'alpha')).statusCode).toBe(202);
    expect((await send(b.token,'alpha')).statusCode).toBe(202);
    const blocked=await send(a.token,'beta');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toBe('rate_limit');
    expect((await send(a.token,'alpha')).statusCode).toBe(202);
  });
});
describe('hybrid routing and delivery ownership',()=>{
  const send=(app:ReturnType<typeof buildApp>,token:string,idempotencyKey:string,extra:Record<string,unknown>={})=>
    app.inject({method:'POST',url:'/v1/emails',headers:{authorization:'Bearer '+token},payload:{...sender,idempotencyKey,...extra}});
  const admin=(app:ReturnType<typeof buildApp>,url:string,payload?:Record<string,unknown>)=>
    app.inject({method:payload?'POST':'GET',url,headers:adminHeaders,...(payload?{payload}:{})});
  it('cannot reconcile an in-flight reservation, and sends only once',async()=>{
    let start!:()=>void, finish!:()=>void;
    const running=new Promise<void>(resolve=>start=resolve), paused=new Promise<void>(resolve=>finish=resolve);
    let calls=0;
    const {app}=setup(()=>({id:'stub',send:async()=>{calls++;start();await paused;return {accepted:true,providerMessageId:'one'};}}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-test-token');
    const first=send(app,key.token,'race');
    await running;
    try {
      const base='/v1/admin/projects/'+id+'/deliveries';
      expect((await admin(app,base+'/inspect',{idempotencyKey:'race'})).json().phase).toBe('processing');
      for (const decision of ['not_accepted','accepted']) {
        const response=await admin(app,base+'/reconcile',{idempotencyKey:'race',decision,providerMessageId:'manual',confirmation:'I_HAVE_CHECKED_PROVIDER_RECORDS'});
        expect(response.statusCode).toBe(409);
      }
      expect((await send(app,key.token,'race')).json().error).toBe('idempotency_pending');
    } finally {finish();}
    expect((await first).statusCode).toBe(202);
    expect((await send(app,key.token,'race')).json()).toMatchObject({replayed:true,providerMessageId:'one'});
    expect(calls).toBe(1);
  });
  it('balances equal priority by weight and preserves higher-priority failover',async()=>{
    const calls:string[]=[];
    const {app}=setup(kind=>({id:kind,send:async()=>{calls.push(kind);return {accepted:true,providerMessageId:'msg-'+calls.length};}}));
    const id=await project(app),key=await issueKey(app,id);
    const base='/v1/admin/projects/'+id+'/providers';
    await admin(app,base,{kind:'resend',priority:0,weight:3,token:'resend-private-token'});
    await admin(app,base,{kind:'brevo',priority:0,weight:1,token:'brevo-private-token'});
    await admin(app,base,{kind:'brevo',priority:1,weight:100,token:'backup-private-token'});
    const results=await Promise.all(Array.from({length:20},(_,i)=>send(app,key.token,'balance-'+i)));
    expect(results.every(r=>r.statusCode===202)).toBe(true);
    expect(calls.filter(k=>k==='resend')).toHaveLength(15);
    expect(calls.filter(k=>k==='brevo')).toHaveLength(5);
    expect((await admin(app,'/v1/admin/metrics')).json().routing.accepted).toBe(20);
  });
  it('shares account quota across projects and credentials, with independent account fallback',async()=>{
    const calls:string[]=[];
    const {app}=setup((kind,token)=>({id:kind,send:async()=>{calls.push(token);return {accepted:true,providerMessageId:'msg-'+calls.length};}}));
    const a=await project(app,'a'),b=await project(app,'b'),ka=await issueKey(app,a),kb=await issueKey(app,b);
    const account=(await admin(app,'/v1/admin/provider-accounts',{kind:'resend',name:'shared',perMinute:10,daily:2})).json().id;
    const credential=(await admin(app,'/v1/admin/provider-credentials',{accountId:account,token:'shared-private-token'})).json().id;
    for(const id of [a,b]) {
      expect((await admin(app,'/v1/admin/projects/'+id+'/provider-links',{credentialId:credential,priority:0})).statusCode).toBe(201);
    }
    expect((await admin(app,'/v1/admin/projects/'+a+'/provider-links',{credentialId:credential,priority:0})).statusCode).toBe(409);
    await admin(app,'/v1/admin/projects/'+b+'/providers',{kind:'resend',accountId:account,priority:0,token:'other-private-token'});
    await addProvider(app,b,'brevo',1,'backup-private-token');
    expect((await send(app,ka.token,'one')).statusCode).toBe(202);
    expect((await send(app,kb.token,'two')).statusCode).toBe(202);
    expect((await send(app,kb.token,'three')).json().provider).toBe('brevo');
    expect((await send(app,ka.token,'four')).statusCode).toBe(429);
    expect(calls).toHaveLength(3);
    const data=await admin(app,'/v1/admin/provider-accounts');
    expect(data.json().usage.find((u:{accountId:string})=>u.accountId===account).recipients).toBe(2);
    expect((await admin(app,'/v1/admin/provider-credentials')).body).not.toContain('private-token');
    expect((await app.inject({method:'DELETE',url:'/v1/admin/provider-credentials/'+credential,headers:adminHeaders})).statusCode).toBe(204);
    expect((await send(app,ka.token,'five')).json().error).toBe('no_provider');
  });
  it('enforces monthly quota and persists per-attempt outcomes without message contents',async()=>{
    let sent=0;
    const {app}=setup(kind=>({id:kind,send:async()=>({accepted:true,providerMessageId:'id-'+(++sent)})}));
    const id=await project(app),key=await issueKey(app,id);
    const account=(await admin(app,'/v1/admin/provider-accounts',{kind:'resend',name:'monthly',perMinute:10,daily:10,monthly:1})).json().id;
    await admin(app,'/v1/admin/projects/'+id+'/providers',{kind:'resend',accountId:account,priority:0,token:'monthly-secret-token'});
    expect((await send(app,key.token,'one')).statusCode).toBe(202);
    const blocked=await send(app,key.token,'two');
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    const attempts=await admin(app,'/v1/admin/projects/'+id+'/deliveries/attempts');
    expect(attempts.json().attempts).toMatchObject([{state:'accepted',upstream_message_id:'id-1'}]);
    expect(attempts.body).not.toContain('Hello');
    expect(attempts.body).not.toContain('monthly-secret-token');
    const usage=(await admin(app,'/v1/admin/provider-accounts')).json().usage;
    expect(usage.find((u:{accountId:string})=>u.accountId===account).monthly).toBe(1);
  });
  it('honors account cooldown and never retries another key on the same rate-limited account',async()=>{
    const calls:string[]=[];
    const {app}=setup((kind,token)=>({id:kind,send:async()=>{calls.push(token);if(kind==='resend')throw new ProviderError(429,'60');return {accepted:true,providerMessageId:'ok'};}}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-key-first');
    await addProvider(app,id,'resend',0,'resend-key-second');
    await addProvider(app,id,'brevo',1,'brevo-key-backup');
    expect((await send(app,key.token,'first')).json().provider).toBe('brevo');
    expect((await send(app,key.token,'next')).json().provider).toBe('brevo');
    expect(calls.filter(x=>x.startsWith('resend'))).toHaveLength(1);
  });
  it('supports HTML-only content, includes all recipients in quota and fingerprints the richer content',async()=>{
    let captured:unknown;
    const {app}=setup(()=>({id:'stub',send:async m=>{captured=m;return {accepted:true,providerMessageId:'html'};}}),{daily:3});
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'resend-token-html');
    const payload={text:undefined,html:'<h1>Hello</h1>',cc:['cc@example.org'],bcc:['bcc@example.org'],replyTo:'reply@example.org'};
    expect((await send(app,key.token,'html',payload)).statusCode).toBe(202);
    expect(captured).toMatchObject({html:payload.html,cc:payload.cc,bcc:payload.bcc,replyTo:payload.replyTo});
    expect((await send(app,key.token,'html',{...payload,html:'changed'})).json().error).toBe('idempotency_conflict');
    expect((await send(app,key.token,'missing',{text:undefined})).statusCode).toBe(400);
    expect((await send(app,key.token,'next')).json().error).toBe('daily_quota');
  });
});
describe('Brevo adapter',()=>{
  it('sends mapped payload without exposing credential in body',async()=>{
    const calls:{url:string; init?:RequestInit}[]=[];
    const transport=async (input:RequestInfo|URL,init?:RequestInit)=>{
      calls.push(init ? {url:String(input),init} : {url:String(input)});
      return Response.json({messageId:'brevo-1'}, {status:201});
    };
    const result=await brevo('test-secret',transport).send(sender);
    expect(result.providerMessageId).toBe('brevo-1');
    expect(calls[0]?.url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(JSON.parse(String(calls[0]?.init?.body)).textContent).toBe('Hello');
    expect(String(calls[0]?.init?.body)).not.toContain('test-secret');
  });
});


describe('managed-only HTTP regression coverage',()=>{
  it('rejects malformed payloads before invoking an adapter',async()=>{
    let calls=0;
    const {app}=setup(()=>({id:'stub',send:async()=>{calls++;return {accepted:true,providerMessageId:'ok'};}}));
    const id=await project(app),key=await issueKey(app,id);
    await addProvider(app,id,'resend',0,'test-provider-token');
    const headers={authorization:'Bearer '+key.token};
    for(const change of [{to:[]},{from:'invalid'},{subject:'a\nb'},{idempotencyKey:''},{extra:true}]){
      expect((await app.inject({method:'POST',url:'/v1/emails',headers,payload:{...sender,...change}})).statusCode).toBe(400);
    }
    expect(calls).toBe(0);
  });
  it('shares reservations and quota across connections and replays after restart',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'mm-managed-restart-'));dirs.push(dir);
    const masterKey=randomBytes(32).toString('base64url');
    let calls=0,complete!:(value:{accepted:true;providerMessageId:string})=>void;
    const start=()=>{
      const app=buildApp();apps.push(app);
      attachManagedRoutes(app,{adminKey:ADMIN,masterKey,controlDb:join(dir,'control.sqlite'),ledgerDb:join(dir,'ledger.sqlite'),daily:1,
        adapterFactory:()=>({id:'stub',send:async()=>{calls++;return new Promise<{accepted:true;providerMessageId:string}>(resolve=>{complete=resolve;});}})});
      return app;
    };
    const first=start(),second=start();
    const id=await project(first),key=await issueKey(first,id);
    await addProvider(first,id,'resend',0,'test-provider-token');
    const headers={authorization:'Bearer '+key.token};
    const send=(app:ReturnType<typeof buildApp>,payload=sender)=>app.inject({method:'POST',url:'/v1/emails',headers,payload});
    const pending=send(first).then(response=>response);
    try{
      for(let i=0;i<100&&calls===0;i++)await new Promise(resolve=>setTimeout(resolve,10));
      expect(calls).toBe(1);
      expect((await send(second)).statusCode).toBe(409);
    }finally{complete?.({accepted:true,providerMessageId:'original'});}
    expect((await pending).statusCode).toBe(202);
    await first.close();apps.splice(apps.indexOf(first),1);
    await second.close();apps.splice(apps.indexOf(second),1);
    const restarted=start();
    expect((await send(restarted)).json()).toMatchObject({providerMessageId:'original',replayed:true});
    expect((await send(restarted,{...sender,subject:'changed'})).statusCode).toBe(409);
    expect((await send(restarted,{...sender,idempotencyKey:'another'})).statusCode).toBe(429);
    expect(calls).toBe(1);
  });
});

it('supports safe account management without deleting credential history',async()=>{
  const {app}=setup(()=>({id:'stub',send:async()=>({accepted:true,providerMessageId:'stub'})}));
  const create=async(name:string)=>(await app.inject({method:'POST',url:'/v1/admin/provider-accounts',headers:adminHeaders,payload:{kind:'brevo',name,perMinute:10,daily:100,monthly:500}})).json().id as string;
  const id=await create('Edit me'),path='/v1/admin/provider-accounts/'+id;
  expect((await app.inject({method:'PATCH',url:path,headers:adminHeaders,payload:{name:'Renamed',perMinute:20,daily:200,monthly:null}})).json()).toMatchObject({name:'Renamed',per_minute:20,daily:200,monthly:null});
  expect((await app.inject({method:'DELETE',url:path})).statusCode).toBe(401);
  expect((await app.inject({method:'DELETE',url:path,headers:adminHeaders})).statusCode).toBe(204);
  expect((await app.inject({method:'DELETE',url:path,headers:adminHeaders})).statusCode).toBe(404);
  const protectedId=await create('Protected');
  const credential=await app.inject({method:'POST',url:'/v1/admin/provider-credentials',headers:adminHeaders,payload:{accountId:protectedId,token:'fake-token-only'}});
  expect(credential.statusCode).toBe(201);
  await app.inject({method:'DELETE',url:'/v1/admin/provider-credentials/'+credential.json().id,headers:adminHeaders});
  expect((await app.inject({method:'DELETE',url:'/v1/admin/provider-accounts/'+protectedId,headers:adminHeaders})).statusCode).toBe(409);
  expect((await app.inject({method:'DELETE',url:'/v1/admin/provider-accounts/brevo:default',headers:adminHeaders})).statusCode).toBe(409);
});
it.each([400,422,429])('keeps two upstream failures through definitive HTTP %s',async(status)=>{
  const send=vi.fn<EmailProviderAdapter['send']>()
    .mockRejectedValueOnce(new ProviderError(500))
    .mockRejectedValueOnce(new ProviderError(500))
    .mockRejectedValueOnce(new ProviderError(status,'1'))
    .mockRejectedValueOnce(new ProviderError(500));
  const {app}=setup(()=>({id:'stub',send}));
  const id=await project(app),key=await issueKey(app,id);
  await addProvider(app,id,'resend',0,'stub-token');
  const post=(n:number)=>app.inject({method:'POST',url:'/v1/emails',headers:{authorization:'Bearer '+key.token},payload:{...sender,idempotencyKey:'breaker-'+n}});
  expect((await post(1)).statusCode).toBe(502);expect((await post(2)).statusCode).toBe(502);
  expect((await post(3)).statusCode).toBe(status===429?429:422);
  expect((await app.inject({url:'/v1/admin/circuits',headers:adminHeaders})).json().circuits[0].failures).toBe(2);
  if(status===429)await new Promise(r=>setTimeout(r,1050));
  expect((await post(4)).statusCode).toBe(502);
  expect((await app.inject({url:'/v1/admin/circuits',headers:adminHeaders})).json().circuits[0]).toMatchObject({failures:3,open:true});
  expect((await post(5)).statusCode).toBe(503);expect(send).toHaveBeenCalledTimes(4);
});
