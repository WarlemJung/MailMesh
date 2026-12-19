import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildApp } from './app.js';
import { resend } from './resend.js';

const payload = {
  from: 'sender@example.org', to: ['receiver@example.org'],
  subject: 'Hello', text: 'Hello world', idempotencyKey: 'receipt/123',
};
const headers = { authorization: 'Bearer local' };
const request = { method: 'POST', url: '/emails', headers, payload } as const;

describe('delivery', () => {
  const transport = vi.fn<typeof fetch>();
  const app = buildApp('local', resend('private', transport));
  afterEach(() => { transport.mockReset(); });

  it('keeps health available without credentials and disables delivery', async () => {
    const empty = buildApp();
    expect((await empty.inject('/health')).statusCode).toBe(200);
    expect((await empty.inject(request)).statusCode).toBe(503);
    await empty.close();
  });

  it('blocks bad credentials and invalid messages before sending', async () => {
    expect((await app.inject({ ...request, headers: {} })).statusCode).toBe(401);
    for (const change of [{to: []}, {from: 'invalid'}, {subject: 'a\nb'}, {idempotencyKey: ''}, {extra: true}]) {
      expect((await app.inject({ ...request, payload: {...payload, ...change} })).statusCode).toBe(400);
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it('passes the key separately to Resend', async () => {
    transport.mockResolvedValueOnce(Response.json({ id: 'email-id' }));
    const response = await app.inject(request);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ accepted: true, providerMessageId: 'email-id' });
    const { idempotencyKey, ...message } = payload;
    expect(transport).toHaveBeenCalledWith('https://api.resend.com/emails', expect.objectContaining({
      method: 'POST', body: JSON.stringify(message),
      headers: expect.objectContaining({ 'Idempotency-Key': idempotencyKey, Authorization: 'Bearer private' }),
    }));
  });

  it.each([[401,502],[429,429],[409,409],[422,422],[500,502]])('maps HTTP %i safely', async (status, expected) => {
    transport.mockResolvedValueOnce(new Response('private', { status }));
    const response = await app.inject(request);
    expect(response.statusCode).toBe(expected);
    expect(response.body).not.toContain('private');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('reports timeouts', async () => {
    transport.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
    expect((await app.inject(request)).statusCode).toBe(504);
  });
});
