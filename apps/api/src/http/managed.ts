import {createBackupManager,assertRestoreReviewed,type BackupConfig} from '../storage/backup.js';
import { emailSchema,emailBodyLimit } from './email-schema.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { EmailMessage, EmailProviderAdapter } from '@mailmesh/core';
import { createHash, timingSafeEqual } from 'node:crypto';
import { openControl, type ProviderKind, type ProviderConfig } from '../control/store.js';
import { openLedger } from '../storage/ledger.js';
import { attemptCount, openQueue } from '../storage/queue.js';
import { openWebhookEvents } from '../storage/webhooks.js';
import { registerWebhookRoutes,validWebhookSecret } from './webhooks.js';
import { ProviderError } from '@mailmesh/core';
import { createAdapter, providerKinds } from '../control/registry.js';
import { CircuitBreaker, AccountCooldown, parseRetryAfter } from '../resilience/circuit.js';
import { AuthFailureLimiter } from '../resilience/auth-failures.js';

const nameSchema = { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' };
const uuidSchema = { type: 'string', format: 'uuid' };
const paramsProject = { type: 'object', required: ['projectId'], properties: { projectId: uuidSchema } };
const paramsEntity = { type: 'object', required: ['projectId', 'id'],
  properties: { projectId: uuidSchema, id: uuidSchema } };
const object = (properties: Record<string, unknown>, required: string[]) =>
  ({ type: 'object', required, additionalProperties: false, properties });
const digest = (v: string) => createHash('sha256').update(v).digest();
const bearer = (header: string | undefined, key: string) =>
  timingSafeEqual(digest(header ?? ''), digest('Bearer ' + key));
export type ManagedOptions = {
  controlDb: string;
  ledgerDb: string;
  masterKey: string; // base64url-encoded 32-byte key
  adminKey: string;
  upgradeProjectKey?: string;
  perMinute?: number;
  daily?: number;
  backup?: BackupConfig;
  adapterFactory?: (kind: ProviderKind, token: string) => EmailProviderAdapter;
};

/** Control plane for single-host self-hosted installations. */
export function attachManagedRoutes(app: FastifyInstance, options: ManagedOptions) {
  if (options.adminKey.length < 32) throw new Error('MAILMESH_ADMIN_KEY must contain at least 32 characters');
  const masterKey = Buffer.from(options.masterKey, 'base64url');
  if (masterKey.length !== 32) throw new Error('MAILMESH_MASTER_KEY must be a 32-byte base64url secret');
  const perMinute = options.perMinute ?? 60, daily = options.daily ?? 1000;
  if (![perMinute,daily].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid quotas');
  assertRestoreReviewed(options);
  const store = openControl(options.controlDb, masterKey);
  const ledger = openLedger(options.ledgerDb,masterKey);
  const queue = openQueue(options.ledgerDb,masterKey);
  try {
    const controlVerified=store.masterCheck.verified();
    const ledgerVerified=queue.masterCheck.verified();
    const queueVerified=ledgerVerified || queue.verifyLegacyPayloads();
    if(!controlVerified) store.verifyLegacySecrets(queueVerified,options.upgradeProjectKey);
    store.masterCheck.pin();
    queue.masterCheck.pin();
  } catch(error) {
    queue.close();ledger.close();store.close();
    if(error instanceof Error && error.message.includes('MAILMESH_')) throw error;
    throw Error('Failed to verify MAILMESH_MASTER_KEY and existing encrypted data');
  }
  const events=openWebhookEvents(options.ledgerDb,masterKey);
  let backup:ReturnType<typeof createBackupManager>|undefined;
  try{if(options.backup)backup=createBackupManager(options.backup,options);}catch(error){events.close();queue.close();store.close();ledger.close();throw error;}
  const webhookMetrics=registerWebhookRoutes(app,store,events);
  const breaker = new CircuitBreaker();
  const adminFailures = new AuthFailureLimiter();
  const projectFailures = new AuthFailureLimiter();
  app.decorate('managedReadiness', () => {
    try { return !closing && ledger.ready() && queue.ready() && Array.isArray(store.projects()); }
    catch { return false; }
  });

  const factory = options.adapterFactory ?? createAdapter;
  const accountCooldown = new AccountCooldown();
  const routingMetrics = {accepted:0,replayed:0,uncertain:0,failovers:0,quotaExhausted:0};
  const recipientCount = (m:EmailMessage)=>m.to.length+(m.cc?.length??0)+(m.bcc?.length??0);
  const failedAuthentication=(req:FastifyRequest,reply:FastifyReply,limiter:AuthFailureLimiter)=>{
    const retry=limiter.failure(req.ip);
    return retry ? reply.header('Retry-After',retry).code(429).send({error:'auth_rate_limited'})
      : reply.code(401).send({error:'unauthorized'});
  };
  const onlyAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control','no-store');
    if (!bearer(req.headers.authorization, options.adminKey))
      return failedAuthentication(req,reply,adminFailures);
    adminFailures.success(req.ip);
  };
  const scopedKey=(projectId:string,key:string)=>createHash('sha256').update(projectId).update('\0').update(key).digest('hex');
  app.post<{Body:{name:string}}>('/v1/admin/projects', {
    schema: {body:object({name:nameSchema},['name'])}, onRequest:onlyAdmin,
  }, async (req, reply) => reply.code(201).send(store.addProject(req.body.name.trim())));
  app.get('/v1/admin/projects', {onRequest:onlyAdmin}, async () => ({projects:store.projects()}));
  app.patch<{Params:{projectId:string};Body:{name:string}}>('/v1/admin/projects/:projectId',{
    schema:{params:paramsProject,body:object({name:nameSchema},['name'])},onRequest:onlyAdmin,
  },async(req,reply)=>{
    const changed=store.renameProject(req.params.projectId,req.body.name.trim());
    return changed ? reply.send(changed) : reply.code(404).send({error:'not_found'});
  });
  app.delete<{Params:{projectId:string}}>('/v1/admin/projects/:projectId',{
    schema:{params:paramsProject},onRequest:onlyAdmin,
  },async(req,reply)=>{
    // Drop circuit state only after the project was actually deactivated.
    const providers=store.providers(req.params.projectId);
    if (!store.deactivateProject(req.params.projectId))
      return reply.code(404).send({error:'not_found'});
    queue.cancelProject(req.params.projectId);
    for (const provider of providers) breaker.forget(String(provider.id));
    return reply.code(204).send();
  });
  app.get('/v1/admin/backups',{onRequest:onlyAdmin},async(_req,reply)=>{try{return backup?backup.status():{enabled:false,snapshots:[]};}catch{return reply.code(503).send({error:'backup_failed'});}});
  app.post('/v1/admin/backups',{onRequest:onlyAdmin},async(_req,reply)=>{
    if(!backup)return reply.code(409).send({error:'backup_disabled'});
    try{return reply.code(201).send(backup.create());}
    catch{app.log.error('database backup failed');return reply.code(503).send({error:'backup_failed'});}
  });
  app.get('/v1/admin/circuits', {onRequest:onlyAdmin}, async () => ({circuits:breaker.snapshot()}));
  app.post<{Params:{projectId:string};Body:{name:string}}>('/v1/admin/projects/:projectId/keys', {
    schema: {params:paramsProject,body:object({name:nameSchema},['name'])}, onRequest:onlyAdmin,
  }, async (req,reply) => {
    const result = store.issueKey(req.params.projectId,req.body.name.trim());
    return result ? reply.code(201).send(result) : reply.code(404).send({error:'not_found'});
  });
  app.get<{Params:{projectId:string}}>('/v1/admin/projects/:projectId/keys', {
    schema: {params:paramsProject}, onRequest:onlyAdmin,
  }, async (req,reply) => store.projectExists(req.params.projectId)
    ? reply.send({keys:store.keys(req.params.projectId)}) : reply.code(404).send({error:'not_found'}));
  app.delete<{Params:{projectId:string;id:string}}>('/v1/admin/projects/:projectId/keys/:id', {
    schema: {params:paramsEntity},onRequest:onlyAdmin,
  }, async (req,reply) => store.revokeKey(req.params.projectId,req.params.id)
    ? reply.code(204).send() : reply.code(404).send({error:'not_found'}));
  const accountLimits={perMinute:{type:'integer',minimum:1,maximum:1000000},daily:{type:'integer',minimum:1,maximum:1000000000},monthly:{anyOf:[{type:'integer',minimum:1,maximum:1000000000},{type:'null'}]}};
  const kindSchema={type:'string',enum:providerKinds};
  const accountParams=object({accountId:{type:'string',minLength:1,maxLength:100}},['accountId']);
  app.put<{Params:{accountId:string};Body:{kind:ProviderKind;secret:string}}>('/v1/admin/provider-accounts/:accountId/webhook',{
    onRequest:onlyAdmin,schema:{params:accountParams,body:object({kind:kindSchema,secret:{type:'string',minLength:16,maxLength:256}},['kind','secret'])},
  },async(req,reply)=>{
    const {kind,secret}=req.body,{accountId}=req.params;
    if(!store.accountMatches(accountId,kind))return reply.code(404).send({error:'not_found'});
    if(!validWebhookSecret(kind,secret))return reply.code(400).send({error:'invalid_webhook_secret'});
    try{store.setWebhookSecret(accountId,secret);return reply.code(204).send();}
    catch{return reply.code(503).send({error:'storage_unavailable'});}
  });
  app.delete<{Params:{accountId:string}}>('/v1/admin/provider-accounts/:accountId/webhook',{
    onRequest:onlyAdmin,schema:{params:accountParams},
  },async(req,reply)=>{
    try{return store.deleteWebhookSecret(req.params.accountId)?reply.code(204).send():reply.code(404).send({error:'not_found'});}
    catch{return reply.code(503).send({error:'storage_unavailable'});}
  });
  app.get('/v1/admin/provider-kinds',{onRequest:onlyAdmin},async()=>({kinds:providerKinds}));
  app.get('/v1/admin/provider-accounts',{onRequest:onlyAdmin},async()=>({accounts:store.accounts(),usage:ledger.accountUsage()}));
  app.post<{Body:{kind:ProviderKind;name:string;perMinute:number;daily:number;monthly?:number|null}}>('/v1/admin/provider-accounts',{
    onRequest:onlyAdmin,schema:{body:object({kind:kindSchema,name:nameSchema,...accountLimits},['kind','name','perMinute','daily'])},
  },async(req,reply)=>reply.code(201).send(store.addAccount(req.body.kind,req.body.name.trim(),req.body.perMinute,req.body.daily,req.body.monthly)));
  app.patch<{Params:{id:string};Body:{perMinute:number;daily:number;monthly?:number|null;name?:string}}>('/v1/admin/provider-accounts/:id',{
    onRequest:onlyAdmin,schema:{params:object({id:{type:'string',minLength:1,maxLength:100}},['id']),body:object({...accountLimits,name:nameSchema},['perMinute','daily'])},
  },async(req,reply)=>{
    const updated=store.updateAccount(req.params.id,req.body.perMinute,req.body.daily,req.body.monthly,req.body.name?.trim());
    return updated?reply.send(updated):reply.code(404).send({error:'not_found'});
  });
  app.delete<{Params:{id:string}}>('/v1/admin/provider-accounts/:id',{
    onRequest:onlyAdmin,schema:{params:object({id:{type:'string',minLength:1,maxLength:100}},['id'])},
  },async(req,reply)=>{
    const result=ledger.accountHasHistory(req.params.id)?'in_use':store.deleteUnusedAccount(req.params.id);
    return result==='deleted'?reply.code(204).send():reply.code(result==='missing'?404:409).send({error:result==='missing'?'not_found':'account_in_use'});
  });
  app.get('/v1/admin/provider-credentials',{onRequest:onlyAdmin},async()=>({credentials:store.credentials()}));
  app.post<{Body:{accountId:string;token:string}}>('/v1/admin/provider-credentials',{
    onRequest:onlyAdmin,schema:{body:object({accountId:{type:'string',minLength:1,maxLength:100},token:{type:'string',minLength:8,maxLength:2000}},['accountId','token'])},
  },async(req,reply)=>{
    const credential=store.addCredential(req.body.accountId,req.body.token);
    return credential?reply.code(201).send(credential):reply.code(404).send({error:'not_found'});
  });
  app.delete<{Params:{id:string}}>('/v1/admin/provider-credentials/:id',{
    onRequest:onlyAdmin,schema:{params:object({id:uuidSchema},['id'])},
  },async(req,reply)=>{
    if(!store.disableCredential(req.params.id))return reply.code(404).send({error:'not_found'});
    for(const id of store.credentialBindings(req.params.id))breaker.forget(id);
    return reply.code(204).send();
  });
  app.post<{Params:{projectId:string};Body:{credentialId:string;priority:number;weight?:number}}>('/v1/admin/projects/:projectId/provider-links',{
    onRequest:onlyAdmin,schema:{params:paramsProject,body:object({credentialId:uuidSchema,priority:{type:'integer',minimum:0,maximum:10000},weight:{type:'integer',minimum:1,maximum:100}},['credentialId','priority'])},
  },async(req,reply)=>{
    const binding=store.attachCredential(req.params.projectId,req.body.credentialId,req.body.priority,req.body.weight);
    return binding?reply.code(201).send(binding):reply.code(409).send({error:'credential_link_unavailable'});
  });
  app.get('/v1/admin/metrics',{onRequest:onlyAdmin},async()=>({backup:backup?.metrics()??{enabled:false},routing:routingMetrics,webhooks:webhookMetrics,accounts:ledger.accountUsage(),circuits:breaker.snapshot(),accountCircuits:accountCooldown.snapshot()}));
  app.post<{Params:{projectId:string};Body:{kind:ProviderKind;priority:number;token:string;accountId?:string;weight?:number}}>('/v1/admin/projects/:projectId/providers', {
    schema: {params:paramsProject, body:object({
      kind:kindSchema,
      accountId:{type:'string',minLength:1,maxLength:100},weight:{type:'integer',minimum:1,maximum:100},
      priority:{type:'integer',minimum:0,maximum:10000},
      token:{type:'string',minLength:8,maxLength:2000},
    },['kind','priority','token'])}, onRequest:onlyAdmin,
  }, async (req,reply) => {
    const {kind,priority,token,accountId=kind+':default',weight=1}=req.body;
    if(!store.accountMatches(accountId,kind)) return reply.code(400).send({error:'invalid_provider_account'});
    const result=store.addProvider(req.params.projectId,kind,priority,token,accountId,weight);
    return result ? reply.code(201).send(result) : reply.code(404).send({error:'not_found'});
  });
  app.get<{Params:{projectId:string}}>('/v1/admin/projects/:projectId/providers', {
    schema:{params:paramsProject}, onRequest:onlyAdmin,
  }, async (req,reply)=>store.projectExists(req.params.projectId)
    ? reply.send({providers:store.providers(req.params.projectId)}) : reply.code(404).send({error:'not_found'}));
  app.patch<{Params:{projectId:string;id:string};Body:{priority:number;weight?:number}}>('/v1/admin/projects/:projectId/providers/:id', {
    schema:{params:paramsEntity,body:object({priority:{type:'integer',minimum:0,maximum:10000},weight:{type:'integer',minimum:1,maximum:100}},['priority'])},
    onRequest:onlyAdmin,
  },async(req,reply)=>{
    const updated=store.updateProviderPriority(req.params.projectId,req.params.id,req.body.priority,req.body.weight);
    return updated ? reply.send(updated) : reply.code(404).send({error:'not_found'});
  });
  app.delete<{Params:{projectId:string;id:string}}>('/v1/admin/projects/:projectId/providers/:id', {
    schema:{params:paramsEntity},onRequest:onlyAdmin,
  },async(req,reply)=>{
    if (!store.disableProvider(req.params.projectId,req.params.id))
      return reply.code(404).send({error:'not_found'});
    breaker.forget(req.params.id);
    return reply.code(204).send();
  });
  const inspectionSchema=object({idempotencyKey:{"type":"string","pattern":"^[a-zA-Z0-9._/-]{1,128}$"}},['idempotencyKey']);
  const reconciliationSchema=object({
    idempotencyKey:{"type":"string","pattern":"^[a-zA-Z0-9._/-]{1,128}$"},
    decision:{type:'string',enum:['accepted','not_accepted']},
    providerMessageId:{type:'string',minLength:1,maxLength:512},
    confirmation:{type:'string',const:'I_HAVE_CHECKED_PROVIDER_RECORDS'},
  },['idempotencyKey','decision','confirmation']);
  app.post<{Params:{projectId:string};Body:{idempotencyKey:string}}>('/v1/admin/projects/:projectId/deliveries/inspect',{
    schema:{params:paramsProject,body:inspectionSchema},onRequest:onlyAdmin,
  },async(req,reply)=>{
    if(!store.projectExists(req.params.projectId)) return reply.code(404).send({error:'not_found'});
    try {
      const key=scopedKey(req.params.projectId,req.body.idempotencyKey);
      const status=ledger.inspect(key);
      const claim=status?ledger.acceptedClaimId(key):null;
      return status?reply.send({...status,events:claim?events.eventsForAttempt(req.params.projectId,claim):[]}):reply.code(404).send({error:'not_found'});
    } catch {return reply.code(503).send({error:'storage_unavailable'});}
  });
  app.post<{Params:{projectId:string};Body:{idempotencyKey:string;decision:'accepted'|'not_accepted';providerMessageId?:string;confirmation:string}}>('/v1/admin/projects/:projectId/deliveries/reconcile',{
    schema:{params:paramsProject,body:reconciliationSchema},onRequest:onlyAdmin,
  },async(req,reply)=>{
    if(!store.projectExists(req.params.projectId)) return reply.code(404).send({error:'not_found'});
    const {decision,providerMessageId,idempotencyKey}=req.body;
    if(decision==='accepted'&&!providerMessageId) return reply.code(400).send({error:'provider_message_id_required'});
    try {
      const changed=ledger.reconcilePending(req.params.projectId,scopedKey(req.params.projectId,idempotencyKey),decision,providerMessageId);
      return changed?reply.send({reconciled:true,decision}):reply.code(409).send({error:'not_pending'});
    } catch {return reply.code(503).send({error:'storage_unavailable'});}
  });
  app.get<{Params:{projectId:string}}>('/v1/admin/projects/:projectId/deliveries/reconciliations',{
    schema:{params:paramsProject},onRequest:onlyAdmin,
  },async(req,reply)=>{
    if(!store.projectExists(req.params.projectId)) return reply.code(404).send({error:'not_found'});
    try {return {reconciliations:ledger.reconciliations(req.params.projectId)};}
    catch {return reply.code(503).send({error:'storage_unavailable'});}
  });
  app.get<{Params:{projectId:string}}>('/v1/admin/projects/:projectId/deliveries/attempts',{
    schema:{params:paramsProject},onRequest:onlyAdmin,
  },async(req,reply)=>{
    if(!store.projectExists(req.params.projectId))return reply.code(404).send({error:'not_found'});
    try {return {attempts:ledger.attempts(req.params.projectId)};}
    catch {return reply.code(503).send({error:'storage_unavailable'});}
  });
  // One delivery engine for synchronous HTTP and the durable worker.
  async function dispatch(projectId:string,message:EmailMessage,log:FastifyRequest['log'],jobId?:string) {
    let status=200, dispatched=false;
    const headers:Record<string,string>={};
    const reply={
      code(value:number){status=value;return reply;},
      header(name:string,value:string|number){headers[name]=String(value);return reply;},
      send(payload:unknown){return {status,headers,payload,dispatched};},
    };
    // Replay must not depend on circuit health or current provider configuration.
    // This read-only lookup cannot create pending claims or consume quota.
    let previous;
    try { previous=ledger.lookup(message,projectId,jobId); }
    catch { return reply.code(503).send({error:'storage_unavailable'}); }
    if (previous.state==='accepted') {
      routingMetrics.replayed++;
      return reply.code(202).send({accepted:true,providerMessageId:previous.id,replayed:true});
    }
    if (previous.state!=='missing')
      return reply.code(409).send({error:'idempotency_'+previous.state});
    let providers:ProviderConfig[];
    try { providers=store.activeProviders(projectId); }
    catch { return reply.code(503).send({error:'storage_unavailable'}); }
    if (!providers.length) return reply.header('Retry-After',60).code(503).send({error:'no_provider'});
    const retrySeconds=(candidates:ProviderConfig[])=>{
      const waits=candidates.map(p=>Math.max(accountCooldown.retryAfter(p.accountId),breaker.retryAfter(p.id),ledger.accountRetry(p,recipientCount(message))));
      // A cooldown may have expired while awaiting another upstream response.
      // A now-eligible account should not inherit the slower account's wait.
      return waits.length?Math.max(1,Math.min(...waits)):60;
    };
    const allProviders=providers;
    providers = providers.filter(p => breaker.isAvailable(p.id) && accountCooldown.isAvailable(p.accountId));
    if (!providers.length) {
      const cooldowns=allProviders.map(p=>accountCooldown.retryAfter(p.accountId)).filter(n=>n>0);
      if(cooldowns.length) return reply.header('Retry-After',retrySeconds(allProviders)).code(429).send({error:'provider_rate_limit'});
      return reply.header('Retry-After',retrySeconds(allProviders)).code(503).send({error:'all_provider_circuits_open'});
    }
    let claim;
    try { claim=ledger.claim(message,perMinute,daily,projectId,jobId); }
    catch { return reply.code(503).send({error:'storage_unavailable'}); }
    if (claim.state==='limited') return reply.header('Retry-After',claim.retry).code(429).send({error:claim.reason});
    if (claim.state==='accepted') {routingMetrics.replayed++; return reply.code(202).send({accepted:true,providerMessageId:claim.id,replayed:true});}
    if (claim.state!=='new') return reply.code(409).send({error:'idempotency_'+claim.state});
    let safeError='provider_unavailable', sawRateLimit=false;
    const tried=new Set<string>(),configurationRejected=new Set<string>();
    while (true) {
      // Drain an in-flight call, but never start another fallback on shutdown.
      if(closing) {
        safeError='provider_unavailable';
        break;
      }
      let reservation;
      try {
        // Reload after every definitive rejection so administrative disable/priority
        // updates are respected before starting the next network request.
        const candidates=store.activeProviders(projectId).filter(p=>!tried.has(p.id) &&
          breaker.isAvailable(p.id) && accountCooldown.isAvailable(p.accountId));
        if (!candidates.length) break;
        reservation=ledger.reserveProvider(candidates,recipientCount(message),claim.attemptId,projectId);
      } catch {
        try {claim.reject();} catch {return reply.code(503).send({error:'delivery_state_unconfirmed'});}
        return reply.code(503).send({error:'storage_unavailable'});
      }
      if (!reservation.provider) {
        routingMetrics.quotaExhausted++;
        sawRateLimit=true;
        break;
      }
      const provider=reservation.provider;
      if(tried.size) routingMetrics.failovers++;
      tried.add(provider.id);
      // Availability was checked and reserved synchronously (no awaits in between).
      if(!breaker.tryAcquire(provider.id)) {
        // Proven that no network request started. Keep conservative quota accounting,
        // record a definitive skipped attempt, and consider other eligible providers.
        try {claim.rejectedAttempt(reservation.dispatchId);} catch {return reply.code(503).send({error:'delivery_state_unconfirmed'});}
        continue;
      }
      const generation=breaker.generation(provider.id);
      try {
        dispatched=true;
        const result=await factory(provider.kind,provider.token).send(message);
        if (!result.accepted) {
          breaker.failure(provider.id,undefined,generation);
          routingMetrics.uncertain++;
          log.warn({provider:provider.kind,providerId:provider.id}, 'provider did not confirm acceptance');
          try {claim.uncertain(reservation.dispatchId);} catch {return reply.code(503).send({error:'delivery_state_unconfirmed'});}
          return reply.code(502).send({error:'delivery_uncertain'});
        }
        breaker.success(provider.id,generation);
        try { claim.accept(result.providerMessageId,reservation.dispatchId); }
        catch { return reply.code(503).send({error:'delivery_state_unconfirmed'}); }
        routingMetrics.accepted++;
        log.info({provider:provider.kind,providerId:provider.id}, 'provider accepted email');
        return reply.code(202).send({...result,provider:provider.kind});
      } catch(err){
        if (err instanceof ProviderError && [400,422].includes(err.status)){
          log.warn({provider:provider.kind,providerId:provider.id,upstreamStatus:err.status}, 'provider rejected invalid email');
          breaker.releaseProbe(provider.id,generation);
          try {claim.rejectedAttempt(reservation.dispatchId,err.status);claim.reject();} catch {return reply.code(503).send({error:'storage_unavailable'});}
          return reply.code(422).send({error:'provider_validation'});
        }
        if (err instanceof ProviderError && [401,403,429].includes(err.status)){
          log.warn({provider:provider.kind,providerId:provider.id,upstreamStatus:err.status}, 'provider rejected email');
          if(err.status===429)breaker.releaseProbe(provider.id,generation);
          else breaker.failure(provider.id,undefined,generation);
          try {claim.rejectedAttempt(reservation.dispatchId,err.status);} catch {return reply.code(503).send({error:'delivery_state_unconfirmed'});}
          if (err.status===429) {
            sawRateLimit=true;
            const seconds=parseRetryAfter(err.retryAfter);
            // All keys on the same upstream account share the cooldown.
            accountCooldown.failure(provider.accountId,seconds*1000);
          } else {
            configurationRejected.add(provider.id);
            if(!sawRateLimit)safeError='provider_configuration';
          }
          continue; // A definitive rejection permits trying the next provider.
        }
        log.warn({provider:provider.kind,providerId:provider.id,
          upstreamStatus:err instanceof ProviderError ? err.status : undefined,
          failureType:err instanceof Error ? err.name : 'unknown'}, 'provider outcome uncertain');
        breaker.failure(provider.id,undefined,generation);
        routingMetrics.uncertain++;
        try {claim.uncertain(reservation.dispatchId,err instanceof ProviderError?err.status:undefined);} catch {return reply.code(503).send({error:'delivery_state_unconfirmed'});}
        // Timeouts, 409 and 5xx may have sent the message; do NOT fall back.
        if (err instanceof Error && err.name==='TimeoutError')
          return reply.code(504).send({error:'provider_timeout'});
        return reply.code(502).send({error:'delivery_uncertain'});
      }
    }
    try {claim.reject();} catch {return reply.code(503).send({error:'storage_unavailable'});}
    if (sawRateLimit){
      try {reply.header('Retry-After',retrySeconds(store.activeProviders(projectId).filter(p=>!configurationRejected.has(p.id))));}
      catch {return reply.code(503).send({error:'storage_unavailable'});}
    }
    return reply.code(sawRateLimit?429:502).send({error:sawRateLimit?'provider_rate_limit':safeError});
  }
  const authenticatedProjects = new WeakMap<FastifyRequest,string>();
  const authenticateProject=async(req:FastifyRequest,reply:FastifyReply)=>{
    const header=req.headers.authorization;
    if(!header?.startsWith('Bearer ')) return failedAuthentication(req,reply,projectFailures);
    let project;
    try {project=store.resolveKey(header.slice(7));}
    catch {return reply.code(503).send({error:'storage_unavailable'});}
    if(!project) return failedAuthentication(req,reply,projectFailures);
    projectFailures.success(req.ip);
    authenticatedProjects.set(req,project.id);
  };
  app.post<{Body:EmailMessage}>('/v1/emails',{
    schema:{body:emailSchema},bodyLimit:emailBodyLimit,onRequest:authenticateProject,
  },async(req,reply)=>{
    const projectId=authenticatedProjects.get(req);
    if(!projectId) return reply.code(401).send({error:'unauthorized'});
    const result=await dispatch(projectId,{...req.body,idempotencyKey:scopedKey(projectId,req.body.idempotencyKey)},req.log);
    for(const [name,value] of Object.entries(result.headers)) reply.header(name,value);
    return reply.code(result.status).send(result.payload);
  });
  app.post<{Body:{idempotencyKey:string}}>('/v1/deliveries/status',{
    schema:{body:object({idempotencyKey:{type:'string',pattern:'^[a-zA-Z0-9._/-]{1,128}$'}},['idempotencyKey'])},onRequest:authenticateProject,
  },async(req,reply)=>{
    const projectId=authenticatedProjects.get(req);
    if(!projectId)return reply.code(401).send({error:'unauthorized'});
    try{
      const key=scopedKey(projectId,req.body.idempotencyKey),delivery=ledger.inspect(key);
      if(!delivery)return reply.code(404).send({error:'not_found'});
      const claim=ledger.acceptedClaimId(key);
      return {...delivery,events:claim?events.eventsForAttempt(projectId,claim):[]};
    }catch{return reply.code(503).send({error:'storage_unavailable'});}
  });
  app.post<{Body:EmailMessage}>('/v1/email-jobs',{
    schema:{body:emailSchema},bodyLimit:emailBodyLimit,onRequest:authenticateProject,
  },async(req,reply)=>{
    const projectId=authenticatedProjects.get(req);
    if(!projectId) return reply.code(401).send({error:'unauthorized'});
    try {
      const result=queue.enqueue(projectId,{...req.body,idempotencyKey:scopedKey(projectId,req.body.idempotencyKey)});
      if(result.kind==='conflict') return reply.code(409).send({error:'idempotency_conflict'});
      if(result.kind==='pending') return reply.code(409).send({error:'idempotency_pending'});
      if(result.kind==='full') return reply.header('Retry-After',60).code(429).send({error:'queue_full'});
      return reply.code(202).send({...result.job,replayed:result.replayed});
    } catch {return reply.code(503).send({error:'storage_unavailable'});}
  });
  app.get<{Params:{id:string}}>('/v1/email-jobs/:id',{
    schema:{params:object({id:uuidSchema},['id'])},onRequest:authenticateProject,
  },async(req,reply)=>{
    const projectId=authenticatedProjects.get(req);
    if(!projectId) return reply.code(401).send({error:'unauthorized'});
    try {const job=queue.status(projectId,req.params.id);return job?reply.send(job):reply.code(404).send({error:'not_found'});}
    catch {return reply.code(503).send({error:'storage_unavailable'});}
  });
  app.get<{Params:{projectId:string}}>('/v1/admin/projects/:projectId/email-jobs',{
    schema:{params:paramsProject},onRequest:onlyAdmin,
  },async(req,reply)=>{
    if(!store.projectExists(req.params.projectId)) return reply.code(404).send({error:'not_found'});
    try {return {jobs:queue.list(req.params.projectId)};}
    catch {return reply.code(503).send({error:'storage_unavailable'});}
  });
  let active:Promise<void>|undefined;
  let timer:ReturnType<typeof setInterval>|undefined;
  let closing=false;
  async function processJob(){
    const job=queue.take();
    if(!job) return;
    let message:EmailMessage;
    try {message=queue.decrypt(job);}
    catch {
      app.log.error({jobId:String(job.id)},'queue payload unreadable; offline review required');
      queue.quarantineUnreadable(job);
      return;
    }
    try {
      const projectId=String(job.project_id);
      if(!store.projects().some(p=>p.id===projectId&&Number(p.active)===1)){
        queue.finish(job,'dead','project_deactivated');return;
      }
      const result=await dispatch(projectId,message,app.log,String(job.id));
      const payload=result.payload as {error?:string;providerMessageId?:string};
      if(result.status===202&&typeof payload.providerMessageId==='string'){
        queue.finish(job,'accepted',null,payload.providerMessageId);return;
      }
      const error=payload.error??'delivery_state_unconfirmed';
      // Only outcomes explicitly known not to have dispatched may be retried.
      const retryable=(result.status===429&&error!=='auth_rate_limited')||
        ['no_provider','all_provider_circuits_open','provider_unavailable'].includes(error);
      const retryAfter=Number(result.headers['Retry-After']??0);
      if(retryable && !result.dispatched) {
        queue.defer(job,error,Math.max(1,Math.ceil(retryAfter)));
        return;
      }
      if(retryable&&attemptCount(job)<5){
        const delay=Math.max(2**attemptCount(job),Number.isFinite(retryAfter)?Math.ceil(retryAfter):0);
        queue.finish(job,'queued',error,null,delay);return;
      }
      const definitive=retryable||['provider_validation','provider_configuration','idempotency_conflict'].includes(error);
      queue.finish(job,definitive?'dead':'uncertain',error);
    } catch {
      // Never requeue a job after an unexpected exception.
      queue.finish(job,'uncertain','delivery_state_unconfirmed');
    }
  }
  const tick=()=>{
    if(closing||active) return;
    active=processJob().catch(()=>{app.log.error('email queue processing failed');}).finally(()=>{active=undefined;});
  };
  let backupTimer:ReturnType<typeof setInterval>|undefined;
  const backupTick=()=>{
    if(closing||!backup)return;
    try {
      if(backup.due()) backup.create();
    } catch {
      app.log.error(backup.metrics(),'scheduled database backup failed');
    }
  };
  app.addHook('onReady',async()=>{
    if(backup){backupTick();backupTimer=setInterval(backupTick,Math.min(options.backup!.intervalSeconds,60)*1000);backupTimer.unref();}
    timer=setInterval(tick,250);
    timer.unref();
  });
  app.addHook('preClose',async()=>{
    closing=true;
    if(timer) clearInterval(timer);
    if(backupTimer)clearInterval(backupTimer);
  });
  app.addHook('onClose',async()=>{
    await active;
    events.close();queue.close();store.close();ledger.close();
  });
}
