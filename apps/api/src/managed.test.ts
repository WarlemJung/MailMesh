import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import type { EmailProviderAdapter } from '@mailmesh/core';
import { buildApp } from './http/app.js';
import { attachManagedRoutes } from './http/managed.js';
import { ProviderError } from '@mailmesh/adapter-resend';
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
