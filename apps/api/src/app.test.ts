import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it, expect, vi, afterEach } from 'vitest';
import { buildApp } from './http/app.js';
import { resend } from '@mailmesh/adapter-resend';

const payload = {
  from: 'sender@example.org', to: ['receiver@example.org'],
  subject: 'Hello', text: 'Hello world', idempotencyKey: 'receipt/123',
};
const headers = { authorization: 'Bearer local' };
const request = { method: 'POST', url: '/emails', headers, payload } as const;

describe('delivery', () => {
  const transport = vi.fn<typeof fetch>();
  let app: ReturnType<typeof buildApp>;
  beforeEach(() => { app = buildApp('local', resend('private', transport)); });
  afterEach(async () => {
    await app.close();
    transport.mockReset();
  });

  it('keeps health available without credentials and disables delivery', async () => {
    const empty = buildApp();
    expect((await empty.inject('/health')).statusCode).toBe(200);
    expect((await empty.inject(request)).statusCode).toBe(401);
    expect((await empty.inject({...request,headers:{}})).statusCode).toBe(401);
    await empty.close();
  });

  it('authenticates before checking provider availability', async () => {
    const noProvider=buildApp('valid-key');
    expect((await noProvider.inject({...request,headers:{authorization:'Bearer wrong'},payload:{}})).statusCode).toBe(401);
    expect((await noProvider.inject({...request,headers:{authorization:'Bearer valid-key'}})).statusCode).toBe(503);
    await noProvider.close();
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

describe('persistent delivery records', () => {
  const transport = vi.fn<typeof fetch>();
  let dir: string;
  const instances: ReturnType<typeof buildApp>[] = [];
  function start(options = {}) {
    const instance = buildApp('local', resend('private', transport), join(dir, 'test.sqlite'), options);
    instances.push(instance);
    return instance;
  }
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mailmesh-')); });
  afterEach(async () => {
    for (const instance of instances.splice(0)) await instance.close();
    rmSync(dir, { recursive: true });
    transport.mockReset();
  });

  it('reserves before dispatch across connections and replays after restart', async () => {
    const first = start();
    const second = start();
    let resolve!: (value: Response) => void;
    transport.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
    const sending = first.inject(request).then(response => response.statusCode);
    await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
    expect((await second.inject(request)).statusCode).toBe(409);
    resolve(Response.json({ id: 'original' }));
    expect(await sending).toBe(202);
    for (const instance of instances.splice(0)) await instance.close();
    const restarted = start();
    expect((await restarted.inject(request)).json().providerMessageId).toBe('original');
    const changed = { ...request, payload: { ...payload, subject: 'changed' } };
    expect((await restarted.inject(changed)).json().error).toBe('idempotency_conflict');
    expect(transport).toHaveBeenCalledOnce();
  });

  it('blocks retries after an ambiguous timeout', async () => {
    transport.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
    expect((await start().inject(request)).statusCode).toBe(504);
    expect((await start().inject(request)).json().error).toBe('idempotency_pending');
    expect(transport).toHaveBeenCalledOnce();
  });

  it('allows retry after a rate limit rejection', async () => {
    transport.mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ id: 'retry' }));
    const app = start();
    expect((await app.inject(request)).statusCode).toBe(429);
    expect((await app.inject(request)).statusCode).toBe(202);
  });

  it.each([
    [{ perMinute: 1 }, 'rate_limit'],
    [{ daily: 1 }, 'daily_quota'],
  ] as const)('shares limits across connections and allows replays %o', async (limits, reason) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T23:59:45Z'));
      const one = start(limits);
      const two = start(limits);
      transport.mockImplementation(async () => Response.json({ id: 'ok' }));
      expect((await one.inject(request)).statusCode).toBe(202);
      expect((await two.inject(request)).statusCode).toBe(202);
      const next = { ...request, payload: { ...payload, idempotencyKey: 'next' } };
      const blocked = await two.inject(next);
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error).toBe(reason);
      expect(blocked.headers['retry-after']).toBe('15');
      expect(transport).toHaveBeenCalledOnce();
      vi.setSystemTime(new Date('2026-01-02T00:00:00Z'));
      expect((await two.inject(next)).statusCode).toBe(202);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts all recipients before dispatch', async () => {
    const app = start({ daily: 1 });
    const payload2 = { ...payload, to: ['a@example.org', 'b@example.org'] };
    expect((await app.inject({ ...request, payload: payload2 })).statusCode).toBe(429);
    expect(transport).not.toHaveBeenCalled();
  });

  it('protects metrics and reports readiness independently of liveness', async () => {
    const empty = buildApp();
    expect((await empty.inject('/ready')).statusCode).toBe(503);
    await empty.close();
    const app = start();
    expect((await app.inject('/ready')).statusCode).toBe(200);
    expect((await app.inject('/metrics')).statusCode).toBe(401);
    transport.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '37' } }));
    expect((await app.inject(request)).headers['retry-after']).toBe('37');
    const stats = await app.inject({ url: '/metrics', headers });
    expect(stats.json()).toEqual({ emailRequestsByStatus: { 429: 1 } });
  });

  it('allows retry after provider credentials are corrected', async () => {
    const app = start();
    transport.mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ id: 'ok' }));
    expect((await app.inject(request)).json().error).toBe('provider_configuration');
    expect((await app.inject(request)).statusCode).toBe(202);
  });
});
