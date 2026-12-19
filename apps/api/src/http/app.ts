import { openLedger } from '../storage/ledger.js';
import Fastify from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { EmailMessage, EmailProviderAdapter } from '@mailmesh/core';
import { ProviderError } from '@mailmesh/core';

const email = { type: 'string', format: 'email', maxLength: 254 };
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['from', 'to', 'subject', 'text', 'idempotencyKey'],
  properties: {
    from: email,
    to: { type: 'array', items: email, minItems: 1, maxItems: 50, uniqueItems: true },
    subject: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[^\\r\\n]+$' },
    text: { type: 'string', minLength: 1, maxLength: 100000 },
    idempotencyKey: { type: 'string', pattern: '^[a-zA-Z0-9._/-]{1,128}$' },
  },
};

const digest = (value: string) => createHash('sha256').update(value).digest();

export function buildApp(key?: string, provider?: EmailProviderAdapter, dbPath = ':memory:',
  { perMinute = 60, daily = 1000, logging = false } = {}) {
  if (![perMinute, daily].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('Delivery limits must be positive integers');
  }
  const app = Fastify({ logger: logging, logController: new Fastify.LogController({ disableRequestLogging: true }), requestIdHeader: false, ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  app.addHook('onRequest', async (_request,reply) => {
    reply.header('X-Content-Type-Options','nosniff');
    reply.header('Referrer-Policy','no-referrer');
  });
  const ledger = openLedger(dbPath);
  app.addHook('onClose', async () => ledger.close());
  const configured = Boolean(key && key !== 'replace-with-long-random-secret' && provider);
  const authorized = (value?: string) =>
    Boolean(key) && key !== 'replace-with-long-random-secret' &&
    timingSafeEqual(digest(value ?? ''), digest('Bearer ' + key));
  const counts: Record<number, number> = {};
  app.addHook('onResponse', async (req, reply) => {
    if (req.routeOptions.url !== '/emails') return;
    const status = reply.statusCode;
    counts[status] = (counts[status] ?? 0) + 1;
    req.log.info({ status, elapsedMs: reply.elapsedTime }, 'email request');
  });
  app.get('/ready', async (_, reply) => {
    const managedReady = app.hasDecorator('managedReadiness') && app.getDecorator<() => boolean>('managedReadiness')();
    const ready = ledger.ready() && (configured || managedReady);
    return reply.code(ready ? 200 : 503).send({ ready });
  });
  app.get('/metrics', async (req, reply) => {
    if (!authorized(req.headers.authorization)) return reply.code(401).send({ error: 'unauthorized' });
    return { emailRequestsByStatus: counts };
  });
  app.get('/health', async () => ({ status: 'ok', service: 'mailmesh-api' }));
  app.post<{ Body: EmailMessage }>('/emails', {
    schema: { body: schema },
    async onRequest(req, reply) {
      if (!authorized(req.headers.authorization)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      if (!configured) {
        return reply.code(503).send({ error: 'delivery_unavailable' });
      }
    },
  }, async (req, reply) => {
    let claim;
    try {
      claim = ledger.claim(req.body, perMinute, daily);
    } catch {
      return reply.code(503).send({ error: 'storage_unavailable' });
    }
    if (claim.state === 'limited') {
      return reply.header('Retry-After', claim.retry).code(429).send({ error: claim.reason });
    }
    if (claim.state === 'accepted') {
      return reply.code(202).send({ accepted: true, providerMessageId: claim.id });
    }
    if (claim.state !== 'new') {
      return reply.code(409).send({ error: 'idempotency_' + claim.state });
    }
    try {
      const result = await provider!.send(req.body);
      if (result.accepted) {
        try { claim.accept(result.providerMessageId); }
        catch { return reply.code(503).send({ error: 'delivery_state_unconfirmed' }); }
        return reply.code(202).send(result);
      }
    } catch (error) {
      if (error instanceof ProviderError) {
        const { status, retryAfter } = error;
        req.log.warn({ providerStatus: status }, 'provider failure');
        if ([400, 401, 403, 422, 429].includes(status)) {
          try {
            claim.reject();
          } catch {
            return reply.code(503).send({ error: 'storage_unavailable' });
          }
          if (status === 401 || status === 403) {
            return reply.code(502).send({ error: 'provider_configuration' });
          }
          if (status === 429) {
            const delay = retryAfter && /^\d{1,9}$/.test(retryAfter) ? Number(retryAfter) : 60;
            return reply.header('Retry-After', delay).code(429).send({ error: 'provider_rate_limit' });
          }
          return reply.code(422).send({ error: 'provider_validation' });
        }
        if (status === 409) return reply.code(409).send({ error: 'provider_conflict' });
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        return reply.code(504).send({ error: 'provider_timeout' });
      }
    }
    return reply.code(502).send({ error: 'delivery_uncertain' });
  });
  return app;
}
