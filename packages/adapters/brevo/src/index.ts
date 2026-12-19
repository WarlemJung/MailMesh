import type { EmailProviderAdapter } from '@mailmesh/core';
import { ProviderError } from '@mailmesh/core';

/** Brevo transactional SMTP REST adapter. The caller handles retries and idempotency. */
export function brevo(token: string, request: typeof fetch = fetch): EmailProviderAdapter {
  return {
    id: 'brevo',
    async send(message) {
      const response = await request('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { 'api-key': token, 'Content-Type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sender: { email: message.from },
          to: message.to.map(email => ({ email })),
          subject: message.subject,
          textContent: message.text,
          htmlContent: message.html,
          ...(message.replyTo ? {replyTo: {email:message.replyTo}} : {}),
          cc: message.cc?.map(email => ({email})),
          bcc: message.bcc?.map(email => ({email})),
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ProviderError(response.status, response.headers.get('retry-after'));
      }
      const data = await response.json() as { messageId?: unknown };
      if (typeof data.messageId !== 'string' || !data.messageId) throw new ProviderError(502);
      return { accepted: true, providerMessageId: data.messageId };
    },
  };
}
