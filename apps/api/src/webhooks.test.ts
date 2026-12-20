import { createHmac,randomBytes } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe,it,expect,afterEach } from 'vitest';
import { buildApp } from './http/app.js';
import { attachManagedRoutes } from './http/managed.js';

const admin='test-admin-secret-more-than-thirty-two-characters';
const adminHeaders={authorization:'Bearer '+admin};
const message={from:'sender@example.org',to:['private@example.org'],subject:'private subject',text:'hello',idempotencyKey:'order/1'};
const dirs:string[]=[],apps:ReturnType<typeof buildApp>[]=[];
afterEach(async()=>{for(const app of apps.splice(0))await app.close();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
async function setup(kind:'resend'|'brevo',uncertain=false){
  const dir=mkdtempSync(join(tmpdir(),'mm-webhook-'));dirs.push(dir);
  const controlDb=join(dir,'control.sqlite'),ledgerDb=join(dir,'ledger.sqlite'),masterKey=randomBytes(32).toString('base64url');
  const start=()=>{
    const app=buildApp();apps.push(app);
    attachManagedRoutes(app,{controlDb,ledgerDb,masterKey,adminKey:admin,adapterFactory:()=>({id:'stub',send:async()=>{if(uncertain)throw Error('network uncertainty');return {accepted:true,providerMessageId:kind==='brevo'?'<upstream@example.org>':'upstream-id'};}})});
    return app;
  };
  const app=start();
  const project=async(name:string)=>{
    const id=(await app.inject({method:'POST',url:'/v1/admin/projects',headers:adminHeaders,payload:{name}})).json().id as string;
    const token=(await app.inject({method:'POST',url:'/v1/admin/projects/'+id+'/keys',headers:adminHeaders,payload:{name:'service'}})).json().token as string;
    return {id,headers:{authorization:'Bearer '+token}};
  };
  const a=await project('A'),b=await project('B');
  expect((await app.inject({method:'POST',url:'/v1/admin/projects/'+a.id+'/providers',headers:adminHeaders,payload:{kind,priority:0,token:'test-provider-token'}})).statusCode).toBe(201);
  const account=kind+':default',config='/v1/admin/provider-accounts/'+account+'/webhook';
  const secret=kind==='resend'?'whsec_'+randomBytes(32).toString('base64'):randomBytes(32).toString('base64url');
  expect((await app.inject({method:'PUT',url:config,headers:adminHeaders,payload:{kind,secret}})).statusCode).toBe(204);
  const url='/v1/webhooks/'+kind+'/'+account;
  const status=(target=app,headers=a.headers)=>target.inject({method:'POST',url:'/v1/deliveries/status',headers,payload:{idempotencyKey:message.idempotencyKey}});
  const send=()=>app.inject({method:'POST',url:'/v1/emails',headers:a.headers,payload:message});
  return {app,start,a,b,secret,url,config,status,send,controlDb,ledgerDb};
}
function signed(secret:string,raw:string,id='msg_1',timestamp=String(Math.floor(Date.now()/1000))){
  return {'content-type':'application/json','svix-id':id,'svix-timestamp':timestamp,'svix-signature':'v1,'+createHmac('sha256',Buffer.from(secret.slice(6),'base64')).update(id+'.'+timestamp+'.'+raw).digest('base64')};
}
const resendBody=(type='email.delivered',created_at='2026-01-01T00:00:00Z',to=['private@example.org'])=>JSON.stringify({type,created_at,data:{email_id:'upstream-id',to,subject:'private subject'}});
describe('provider delivery webhooks',()=>{
  it('verifies raw signatures, rejects tampering and stale timestamps, persists early events and deduplicates across restart',async()=>{
    const s=await setup('resend'),raw=resendBody(),headers=signed(s.secret,raw);
    const post=(payload:string,h=headers)=>s.app.inject({method:'POST',url:s.url,headers:h,payload});
    expect((await post(raw+' ')).statusCode).toBe(401);
    expect((await post(raw,signed(s.secret,raw,'old','1'))).statusCode).toBe(401);
    expect((await post(raw)).statusCode).toBe(200);
    expect((await post(raw)).statusCode).toBe(200);
    expect((await s.status()).statusCode).toBe(404);
    expect((await s.send()).statusCode).toBe(202);
    const result=(await s.status()).json();
    expect(result.events).toHaveLength(1);
    const adminStatus=await s.app.inject({method:'POST',url:'/v1/admin/projects/'+s.a.id+'/deliveries/inspect',headers:adminHeaders,payload:{idempotencyKey:message.idempotencyKey}});
    expect(adminStatus.json().events).toEqual(result.events);
    expect(result.events[0]).toMatchObject({type:'delivered',recipientRef:expect.stringMatching(/^[a-f0-9]{64}$/)});
    expect((await s.status(s.app,s.b.headers)).statusCode).toBe(404);
    const db=new DatabaseSync(s.ledgerDb);
    expect(JSON.stringify(db.prepare('SELECT * FROM webhook_events').all())).not.toContain('private@example.org');
    db.close();
    await s.app.close();apps.splice(apps.indexOf(s.app),1);
    expect((await s.status(s.start())).json().events).toEqual(result.events);
  });
  it('retains out-of-order events per recipient without treating a bounce as a whole-message status',async()=>{
    const s=await setup('resend');
    expect((await s.send()).statusCode).toBe(202);
    for(const [id,raw] of [['new',resendBody('email.bounced','2026-01-02T00:00:00Z')],['old',resendBody('email.delivered','2026-01-01T00:00:00Z',['other@example.org'])]] as const){
      expect((await s.app.inject({method:'POST',url:s.url,headers:signed(s.secret,raw,id),payload:raw})).statusCode).toBe(200);
    }
    const result=(await s.status()).json();
    expect(result.status).toBe('accepted');
    expect(result.events.map((e:{type:string})=>e.type)).toEqual(['bounced','delivered']);
    expect(result.events[0].recipientRef).not.toBe(result.events[1].recipientRef);
  });
  it('authenticates Brevo, normalizes angle brackets, deduplicates batches and handles distinct events with the same webhook ID',async()=>{
    const s=await setup('brevo');
    expect((await s.send()).statusCode).toBe(202);
    const delivered={id:42,event:'delivered',email:'private@example.org','message-id':'upstream@example.org',ts_event:1767225600};
    const bounce={...delivered,event:'hard_bounce',ts_event:1767225601};
    const post=(token:string,payload:unknown)=>s.app.inject({method:'POST',url:s.url,headers:{authorization:'Bearer '+token,'content-type':'application/json'},payload:JSON.stringify(payload)});
    expect((await post('wrong',delivered)).statusCode).toBe(401);
    expect((await post(s.secret,[delivered,bounce,delivered])).statusCode).toBe(200);
    expect((await post(s.secret,delivered)).statusCode).toBe(200);
    expect((await s.status()).json().events.map((e:{type:string})=>e.type)).toEqual(['bounced','delivered']);
    expect((await post(s.secret,{...delivered,ts_event:'invalid'})).statusCode).toBe(400);
  });
  it('maps invalid_email, counts unknown events without retaining the event name, and rate-limits invalid authentication',async()=>{
    const s=await setup('brevo');
    expect((await s.send()).statusCode).toBe(202);
    const event={event:'invalid_email',email:'private@example.org','message-id':'upstream@example.org',ts_event:1767225600};
    const post=(token:string,payload:unknown)=>s.app.inject({method:'POST',url:s.url,headers:{authorization:'Bearer '+token,'content-type':'application/json'},payload:JSON.stringify(payload)});
    for(let i=0;i<20;i++)expect((await post('wrong',event)).statusCode).toBe(401);
    const limited=await post('wrong',event);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await post(s.secret,[event,{...event,event:'private-unknown-type'}])).statusCode).toBe(200);
    expect((await s.status()).json().events).toMatchObject([{type:'failed'}]);
    const metrics=await s.app.inject({url:'/v1/admin/metrics',headers:adminHeaders});
    expect(metrics.json().webhooks).toEqual({unknownEvents:1,authFailures:21,authRateLimited:1});
    expect(metrics.body).not.toContain('private-unknown-type');
  });
  it('associates persisted events after manual acceptance of a uniquely identified uncertain attempt',async()=>{
    const s=await setup('resend',true);
    expect((await s.send()).statusCode).toBe(502);
    const raw=resendBody();
    expect((await s.app.inject({method:'POST',url:s.url,headers:signed(s.secret,raw),payload:raw})).statusCode).toBe(200);
    expect((await s.status()).json().events).toEqual([]);
    const reconcile=await s.app.inject({method:'POST',url:'/v1/admin/projects/'+s.a.id+'/deliveries/reconcile',headers:adminHeaders,
      payload:{idempotencyKey:message.idempotencyKey,decision:'accepted',providerMessageId:'upstream-id',confirmation:'I_HAVE_CHECKED_PROVIDER_RECORDS'}});
    expect(reconcile.statusCode).toBe(200);
    expect((await s.status()).json()).toMatchObject({status:'accepted',events:[{type:'delivered'}]});
  });
  it('protects webhook configuration, encrypts secrets and supports revocation',async()=>{
    const s=await setup('brevo');
    expect((await s.app.inject({method:'PUT',url:s.config,headers:s.a.headers,payload:{kind:'brevo',secret:s.secret}})).statusCode).toBe(401);
    const db=new DatabaseSync(s.controlDb);
    expect(JSON.stringify(db.prepare('SELECT * FROM webhook_secrets').all())).not.toContain(s.secret);
    db.close();
    expect((await s.app.inject({method:'DELETE',url:s.config,headers:adminHeaders})).statusCode).toBe(204);
    expect((await s.app.inject({method:'POST',url:s.url,headers:{authorization:'Bearer '+s.secret},payload:{event:'delivered'}})).statusCode).toBe(401);
  });
  it('does not associate a shared-account upstream ID that is ambiguous across projects',async()=>{
    const s=await setup('resend');
    expect((await s.send()).statusCode).toBe(202);
    expect((await s.app.inject({method:'POST',url:'/v1/admin/projects/'+s.b.id+'/providers',headers:adminHeaders,payload:{kind:'resend',priority:0,token:'other-token'}})).statusCode).toBe(201);
    expect((await s.app.inject({method:'POST',url:'/v1/emails',headers:s.b.headers,payload:message})).statusCode).toBe(202);
    const raw=resendBody();
    expect((await s.app.inject({method:'POST',url:s.url,headers:signed(s.secret,raw),payload:raw})).statusCode).toBe(200);
    expect((await s.status()).json().events).toEqual([]);
    expect((await s.status(s.app,s.b.headers)).json().events).toEqual([]);
  });
});

it('rejects unsupported media without consuming webhook authentication budget',async()=>{
  const s=await setup('resend');
  for(let i=0;i<65;i++)expect((await s.app.inject({method:'POST',url:s.url,headers:{'content-type':'text/plain'},payload:'invalid'})).statusCode).toBe(415);
  const raw=resendBody();
  expect((await s.app.inject({method:'POST',url:s.url,headers:signed(s.secret,raw),payload:raw})).statusCode).toBe(200);
  const metrics=(await s.app.inject({url:'/v1/admin/metrics',headers:adminHeaders})).json();
  expect(metrics.webhooks.authFailures).toBe(0);
});
