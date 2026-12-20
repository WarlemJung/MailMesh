import { createHash,createHmac,timingSafeEqual } from 'node:crypto';
import type { FastifyInstance,FastifyRequest } from 'fastify';
import type { openControl,ProviderKind } from '../control/store.js';
import type { DeliveryEvent,DeliveryEventType,openWebhookEvents } from '../storage/webhooks.js';
import { AuthFailureLimiter } from '../resilience/auth-failures.js';
import { normalizeMessageId } from '../storage/webhooks.js';

const digest=(s:string)=>createHash('sha256').update(s).digest();
const equal=(a:string,b:string)=>timingSafeEqual(digest(a),digest(b));
const str=(v:unknown,max=512):string|null=>typeof v==='string'&&v.length>0&&v.length<=max?v:null;
const obj=(v:unknown):Record<string,unknown>|null=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:null;
const header=(req:FastifyRequest,name:string)=>str(req.headers[name],4096);
const resendTypes:Record<string,DeliveryEventType>={
  'email.sent':'sent','email.delivered':'delivered','email.delivery_delayed':'delayed',
  'email.bounced':'bounced','email.complained':'complained','email.failed':'failed','email.suppressed':'suppressed',
};
const brevoTypes:Record<string,DeliveryEventType>={
  request:'sent',sent:'sent',delivered:'delivered',deferred:'delayed',soft_bounce:'delayed',
  hard_bounce:'bounced',spam:'complained',blocked:'failed',invalid:'failed',invalid_email:'failed',error:'failed',
};
export function validWebhookSecret(kind:ProviderKind,secret:string){
  if(kind==='brevo')return /^[A-Za-z0-9._~-]{32,256}$/.test(secret);
  if(!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret))return false;
  const encoded=secret.slice(6),key=Buffer.from(encoded,'base64');
  return key.length>=16&&key.length<=128&&key.toString('base64').replace(/=+$/,'')===encoded.replace(/=+$/,'');
}
export function verifyResend(raw:Buffer,id:string|null,timestamp:string|null,signature:string|null,secret:string,now=Math.floor(Date.now()/1000)){
  if(!id||!timestamp||!signature||!/^\d{1,12}$/.test(timestamp)||Math.abs(now-Number(timestamp))>300||!validWebhookSecret('resend',secret))return false;
  const expected=createHmac('sha256',Buffer.from(secret.slice(6),'base64')).update(id+'.'+timestamp+'.').update(raw).digest('base64');
  return signature.split(/\s+/).some(part=>part.startsWith('v1,')&&equal(part.slice(3),expected));
}
function parseResend(body:unknown,id:string,onUnknown:()=>void):DeliveryEvent[]|null{
  const root=obj(body),data=obj(root?.data),name=str(root?.type);
  if(!root||!name)return null;
  if(!Object.hasOwn(resendTypes,name)){onUnknown();return [];}
  const messageId=str(data?.email_id),time=str(root.created_at);
  const occurredAt=time?Math.floor(Date.parse(time)/1000):NaN;
  if(!messageId||!Number.isSafeInteger(occurredAt)||occurredAt<=0)return null;
  // Current Resend events identify a single recipient. Older aggregate events
  // are retained as message-level observations, not assigned to every recipient.
  const to=data?.to;
  const recipient=Array.isArray(to)&&to.length===1?str(to[0],320):null;
  return [{eventId:id,messageId,recipient,type:resendTypes[name]!,occurredAt}];
}
function parseBrevo(body:unknown,onUnknown:()=>void):DeliveryEvent[]|null{
  const batch=Array.isArray(body)?body:[body];
  if(batch.length===0||batch.length>100)return null;
  const events:DeliveryEvent[]=[];
  for(const value of batch){
    const root=obj(value),name=str(root?.event);
    if(!root||!name)return null;
    if(!Object.hasOwn(brevoTypes,name)){onUnknown();continue;}
    const messageId=str(root['message-id']),recipient=str(root.email,320),occurredAt=root.ts_event;
    if(!messageId||!normalizeMessageId(messageId)||!recipient||typeof occurredAt!=='number'||!Number.isSafeInteger(occurredAt)||occurredAt<=0)return null;
    // Brevo's id identifies a webhook configuration, not a unique event.
    const eventId=JSON.stringify([normalizeMessageId(messageId),recipient,name,occurredAt]);
    events.push({eventId,messageId,recipient,type:brevoTypes[name]!,occurredAt});
  }
  return events;
}
export function registerWebhookRoutes(app:FastifyInstance,store:ReturnType<typeof openControl>,events:ReturnType<typeof openWebhookEvents>){
  const failures=new AuthFailureLimiter(),sourceFailures=new AuthFailureLimiter(60);
  const metrics={unknownEvents:0,authFailures:0,authRateLimited:0};
  // Encapsulated raw parser: regular JSON routes keep their normal parser.
  void app.register(async scope=>{
    scope.removeContentTypeParser(['application/json','text/plain']);
    scope.addContentTypeParser('application/json',{parseAs:'buffer'},(_req,body,done)=>done(null,body));
    scope.post<{Params:{kind:string;accountId:string};Body:Buffer}>('/v1/webhooks/:kind/:accountId',{
      bodyLimit:256*1024,
      onRequest:async(req,reply)=>{if(req.headers['content-type']?.split(';')[0]?.trim().toLowerCase()!=='application/json')return reply.code(415).send({error:'unsupported_media_type'});},
      schema:{params:{type:'object',required:['kind','accountId'],properties:{kind:{type:'string',enum:['resend','brevo']},accountId:{type:'string',minLength:1,maxLength:100}}}},
    },async(req,reply)=>{
      const {accountId}=req.params,kind=req.params.kind as ProviderKind;
      try{
        const failureKey=JSON.stringify([req.ip,kind,accountId]);
        const reject=()=>{
          metrics.authFailures++;
          const retry=Math.max(failures.failure(failureKey),sourceFailures.failure(req.ip));
          if(retry){metrics.authRateLimited++;return reply.header('Retry-After',retry).code(429).send({error:'auth_rate_limited'});}
          return reply.code(401).send({error:'invalid_webhook'});
        };
        const secret=store.webhookSecret(accountId,kind);
        if(!secret||!Buffer.isBuffer(req.body))return reject();
        const id=header(req,'svix-id');
        const authorized=kind==='resend'
          ?verifyResend(req.body,id,header(req,'svix-timestamp'),header(req,'svix-signature'),secret)
          :equal(header(req,'authorization')??'','Bearer '+secret);
        if(!authorized)return reject();
        failures.success(failureKey);
        let body:unknown;
        try{body=JSON.parse(req.body.toString('utf8'));}catch{return reply.code(400).send({error:'invalid_event'});}
        let unknown=0;
        const onUnknown=()=>{unknown++;};
        const parsed=kind==='resend'?parseResend(body,id!,onUnknown):parseBrevo(body,onUnknown);
        if(parsed===null)return reply.code(400).send({error:'invalid_event'});
        events.record(accountId,kind,parsed);
        metrics.unknownEvents+=unknown;
        return reply.code(200).send({received:true});
      }catch{return reply.code(503).send({error:'storage_unavailable'});}
    });
  });
  return metrics;
}
