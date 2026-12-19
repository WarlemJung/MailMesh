import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { EmailMessage, EmailProviderAdapter } from '@mailmesh/core';
import { createHash, timingSafeEqual } from 'node:crypto';
import { openControl, type ProviderKind } from './control.js';
import { openLedger } from './ledger.js';
import { resend, ProviderError } from './resend.js';
import { brevo } from './brevo.js';
import { CircuitBreaker } from './circuit.js';

const nameSchema = { type: 'string', minLength: 1, maxLength: 100 };
const uuidSchema = { type: 'string', format: 'uuid' };
const paramsProject = { type: 'object', required: ['projectId'], properties: { projectId: uuidSchema } };
const paramsEntity = { type: 'object', required: ['projectId', 'id'],
  properties: { projectId: uuidSchema, id: uuidSchema } };
const object = (properties: Record<string, unknown>, required: string[]) =>
  ({ type: 'object', required, additionalProperties: false, properties });
const email = { type: 'string', format: 'email', maxLength: 254 };
const emailSchema = object({
  from: email, to: { type: 'array', items: email, minItems: 1, maxItems: 50, uniqueItems: true },
  subject: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[^\\r\\n]+$' },
  text: { type: 'string', minLength: 1, maxLength: 100000 },
  idempotencyKey: { type: 'string', pattern: '^[a-zA-Z0-9._/-]{1,128}$' },
}, ['from','to','subject','text','idempotencyKey']);
const digest = (v: string) => createHash('sha256').update(v).digest();
const bearer = (header: string | undefined, key: string) =>
  timingSafeEqual(digest(header ?? ''), digest('Bearer ' + key));
export type ManagedOptions = {
  controlDb: string;
  ledgerDb: string;
  masterKey: string; // base64url-encoded 32-byte key
  adminKey: string;
  perMinute?: number;
  daily?: number;
  adapterFactory?: (kind: ProviderKind, token: string) => EmailProviderAdapter;
};

/** Opt-in control plane for single-host self-hosted installations. */
export function attachManagedRoutes(app: FastifyInstance, options: ManagedOptions) {
  if (options.adminKey.length < 32) throw new Error('MAILMESH_ADMIN_KEY must contain at least 32 characters');
  const masterKey = Buffer.from(options.masterKey, 'base64url');
  if (masterKey.length !== 32) throw new Error('MAILMESH_MASTER_KEY must be a 32-byte base64url secret');
  const perMinute = options.perMinute ?? 60, daily = options.daily ?? 1000;
  if (![perMinute,daily].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid quotas');
  const store = openControl(options.controlDb, masterKey);
  const ledger = openLedger(options.ledgerDb);
  const breaker = new CircuitBreaker();
  app.addHook('onClose', async () => { store.close(); ledger.close(); });
  const factory = options.adapterFactory ?? ((kind: ProviderKind, token: string) => kind === 'resend' ? resend(token) : brevo(token));
  const onlyAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!bearer(req.headers.authorization, options.adminKey)) return reply.code(401).send({error:'unauthorized'});
  };
  app.post<{Body:{name:string}}>('/v1/admin/projects', {
    schema: {body:object({name:nameSchema},['name'])}, onRequest:onlyAdmin,
  }, async (req, reply) => reply.code(201).send(store.addProject(req.body.name)));
  app.get('/v1/admin/projects', {onRequest:onlyAdmin}, async () => ({projects:store.projects()}));
  app.get('/v1/admin/circuits', {onRequest:onlyAdmin}, async () => ({circuits:breaker.snapshot()}));
  app.post<{Params:{projectId:string};Body:{name:string}}>('/v1/admin/projects/:projectId/keys', {
    schema: {params:paramsProject,body:object({name:nameSchema},['name'])}, onRequest:onlyAdmin,
  }, async (req,reply) => {
    const result = store.issueKey(req.params.projectId,req.body.name);
    return result ? reply.code(201).send(result) : reply.code(404).send({error:'not_found'});
  });
  app.get<{Params:{projectId:string}}>('/v1/admin/projects/:projectId/keys', {
    schema: {params:paramsProject}, onRequest:onlyAdmin,
  }, async req => ({keys:store.keys(req.params.projectId)}));
  app.delete<{Params:{projectId:string;id:string}}>('/v1/admin/projects/:projectId/keys/:id', {
    schema: {params:paramsEntity},onRequest:onlyAdmin,
  }, async (req,reply) => store.revokeKey(req.params.projectId,req.params.id)
    ? reply.code(204).send() : reply.code(404).send({error:'not_found'}));
  app.post<{Params:{projectId:string};Body:{kind:ProviderKind;priority:number;token:string}}>('/v1/admin/projects/:projectId/providers', {
    schema: {params:paramsProject, body:object({
      kind:{type:'string',enum:['resend','brevo']},
      priority:{type:'integer',minimum:0,maximum:10000},
      token:{type:'string',minLength:8,maxLength:2000},
    },['kind','priority','token'])}, onRequest:onlyAdmin,
  }, async (req,reply) => {
    const {kind,priority,token}=req.body;
    const result=store.addProvider(req.params.projectId,kind,priority,token);
    return result ? reply.code(201).send(result) : reply.code(404).send({error:'not_found'});
  });
  app.get<{Params:{projectId:string}}>('/v1/admin/projects/:projectId/providers', {
    schema:{params:paramsProject}, onRequest:onlyAdmin,
  }, async req=>({providers:store.providers(req.params.projectId)}));
  app.delete<{Params:{projectId:string;id:string}}>('/v1/admin/projects/:projectId/providers/:id', {
    schema:{params:paramsEntity},onRequest:onlyAdmin,
  }, async (req,reply) => store.disableProvider(req.params.projectId,req.params.id)
    ? reply.code(204).send() : reply.code(404).send({error:'not_found'}));
  app.post<{Body:EmailMessage}>('/v1/emails', {schema:{body:emailSchema}},async (req,reply)=>{
    const header=req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return reply.code(401).send({error:'unauthorized'});
    const project=store.resolveKey(header.slice(7));
    if (!project) return reply.code(401).send({error:'unauthorized'});
    let providers;
    try { providers=store.activeProviders(project.id); }
    catch { return reply.code(503).send({error:'storage_unavailable'}); }
    if (!providers.length) return reply.code(503).send({error:'no_provider'});
    providers = providers.filter(p => breaker.isAvailable(p.id));
    if (!providers.length) return reply.code(503).send({error:'all_provider_circuits_open'});
    const key = createHash('sha256').update(project.id).update('\0').update(req.body.idempotencyKey).digest('hex');
    let claim;
    try { claim=ledger.claim({...req.body,idempotencyKey:key},perMinute,daily); }
    catch { return reply.code(503).send({error:'storage_unavailable'}); }
    if (claim.state==='limited') return reply.header('Retry-After',claim.retry).code(429).send({error:claim.reason});
    if (claim.state==='accepted') return reply.code(202).send({accepted:true,providerMessageId:claim.id,replayed:true});
    if (claim.state!=='new') return reply.code(409).send({error:'idempotency_'+claim.state});
    let safeError='provider_unavailable', retryAfter=60;
    for(const provider of providers){
      try {
        const result=await factory(provider.kind,provider.token).send({...req.body,idempotencyKey:key});
        if (!result.accepted) return reply.code(502).send({error:'delivery_uncertain'});
        try { claim.accept(result.providerMessageId); }
        catch { return reply.code(503).send({error:'delivery_state_unconfirmed'}); }
        breaker.success(provider.id);
        return reply.code(202).send({...result,provider:provider.kind});
      } catch(err){
        if (err instanceof ProviderError && [400,422].includes(err.status)){
          try {claim.reject();} catch {return reply.code(503).send({error:'storage_unavailable'});}
          return reply.code(422).send({error:'provider_validation'});
        }
        if (err instanceof ProviderError && [401,403,429].includes(err.status)){
          breaker.failure(provider.id);
          safeError=err.status===429?'provider_rate_limit':'provider_configuration';
          if (err.status===429 && err.retryAfter && /^\d{1,9}$/.test(err.retryAfter))
            retryAfter=Number(err.retryAfter);
          continue; // A definitive rejection permits trying the next provider.
        }
        breaker.failure(provider.id);
        // Timeouts, 409 and 5xx may have sent the message; do NOT fall back.
        if (err instanceof Error && err.name==='TimeoutError')
          return reply.code(504).send({error:'provider_timeout'});
        return reply.code(502).send({error:'delivery_uncertain'});
      }
    }
    try {claim.reject();} catch {return reply.code(503).send({error:'storage_unavailable'});}
    if (safeError==='provider_rate_limit') reply.header('Retry-After',retryAfter);
    return reply.code(safeError==='provider_rate_limit'?429:502).send({error:safeError});
  });
}
