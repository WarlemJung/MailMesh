import { describe, expect, it, vi } from 'vitest';
import type { EmailMessage, EmailProviderAdapter } from '../src/index.js';
import { ProviderError } from '../src/provider-error.js';

/**
 * Shared black-box contract for synchronous provider-acceptance adapters.
 * No live network, credentials or upstream delivery claims.
 */
export const exampleMessage: EmailMessage = Object.freeze({
  from: 'sender@example.com',
  to: Object.freeze(['first@example.com', 'second@example.com']),
  subject: 'MailMesh adapter contract',
  text: 'Plain text message',
  idempotencyKey: 'contract-key-123',
});

export interface AdapterContractFixture {
  readonly id: string;
  create(request: typeof fetch): EmailProviderAdapter;
  successBody: unknown;
  expectedUrl: string;
  expectedBody: unknown;
  assertHeaders(headers: Headers): void;
}

function response(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...Object.fromEntries(new Headers(headers)) },
  });
}

export function runAdapterContract(fixture: AdapterContractFixture): void {
  describe(`provider adapter contract: ${fixture.id}`, () => {
    it('exposes a stable provider id and returns acceptance with upstream message ID', async () => {
      const request = vi.fn<typeof fetch>().mockResolvedValue(response(fixture.successBody));
      const adapter = fixture.create(request);
      expect(adapter.id).toBe(fixture.id);
      const result = await adapter.send(exampleMessage);
      expect(result).toEqual({
        accepted: true,
        providerMessageId: fixture.id === 'resend' ? 'resend-accepted' : 'brevo-accepted',
      });
      expect(request).toHaveBeenCalledTimes(1);
      const [url, init] = request.mock.calls[0]!;
      expect(url).toBe(fixture.expectedUrl);
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('error');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(String(init?.body))).toEqual(fixture.expectedBody);
      fixture.assertHeaders(new Headers(init?.headers));
    });

    it.each([400, 401, 403, 422, 429, 500, 503])('preserves HTTP rejection %i and retry-after', async status => {
      const request = vi.fn<typeof fetch>().mockResolvedValue(response({ error: 'rejected' }, status, { 'retry-after': '30' }));
      const adapter = fixture.create(request);
      await expect(adapter.send(exampleMessage)).rejects.toMatchObject({
        status,
        retryAfter: '30',
      } satisfies Partial<ProviderError>);
      expect(request).toHaveBeenCalledTimes(1);
    });

    it('treats a successful HTTP response with missing upstream ID as ambiguous failure', async () => {
      const request = vi.fn<typeof fetch>().mockResolvedValue(response({}));
      await expect(fixture.create(request).send(exampleMessage)).rejects.toMatchObject({ status: 502 });
    });

    it('propagates network uncertainty without automatic retry', async () => {
      const networkError = new TypeError('connection reset');
      const request = vi.fn<typeof fetch>().mockRejectedValue(networkError);
      await expect(fixture.create(request).send(exampleMessage)).rejects.toBe(networkError);
      expect(request).toHaveBeenCalledTimes(1);
    });
  });
}
