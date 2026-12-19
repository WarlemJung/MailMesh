import type { EmailProviderAdapter } from '@mailmesh/core';

export class ProviderError extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null = null) {
    super('Email provider error');
  }
}

export function resend(token: string, request = fetch): EmailProviderAdapter {
  return {
    id: 'resend',
    async send({ idempotencyKey, ...message }) {
      const response = await request('https://api.resend.com/emails', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(message),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ProviderError(response.status, response.headers.get('retry-after'));
      }
      const data = await response.json() as { id?: unknown };
      if (typeof data.id !== 'string' || !data.id) throw new ProviderError(502);
      return { accepted: true, providerMessageId: data.id };
    },
  };
}
