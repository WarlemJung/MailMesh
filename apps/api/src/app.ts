import { openLedger } from './ledger.js';
import Fastify from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { EmailMessage, EmailProviderAdapter } from '@mailmesh/core';
import { ProviderError } from './resend.js';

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

export function buildApp(key?: string, provider?: EmailProviderAdapter, dbPath = ':memory:') {
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  const ledger = openLedger(dbPath);
  app.addHook('onClose', async () => ledger.close());
  app.get('/health', async () => ({ status: 'ok', service: 'mailmesh-api' }));
  app.post<{ Body: EmailMessage }>('/emails', {
    schema: { body: schema },
    async onRequest(req, reply) {
      if (!key || key === 'replace-with-long-random-secret' || !provider) {
        return reply.code(503).send({ error: 'delivery_unavailable' });
      }
      if (!timingSafeEqual(digest(req.headers.authorization ?? ''), digest('Bearer ' + key))) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
    },
  }, async (req, reply) => {
    let claim;
    try {
      claim = ledger.claim(req.body);
    } catch {
      return reply.code(503).send({ error: 'storage_unavailable' });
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
        claim.accept(result.providerMessageId);
        return reply.code(202).send(result);
      }
    } catch (error) {
      if (error instanceof ProviderError && [409, 422, 429].includes(error.status)) {
        if (error.status !== 409) claim.reject();
        return reply.code(error.status).send({ error: 'provider_rejected_request' });
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        return reply.code(504).send({ error: 'provider_timeout' });
      }
    }
    return reply.code(502).send({ error: 'delivery_failed' });
  });
  return app;
}
