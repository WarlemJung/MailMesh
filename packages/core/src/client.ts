import type { EmailMessage, DeliveryResult } from './index.js';

export type MailMeshClientOptions = {
  baseUrl: string;
  apiKey: string;
  transport?: typeof fetch;
};
export type AcceptedMessage = DeliveryResult & { provider?: string; replayed?: boolean };
export class MailMeshApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfter: number | null) {
    super('MailMesh request failed: ' + code);
    this.name = 'MailMeshApiError';
  }
}
/**
 * Server-side SDK. Never ship an API key in frontend/browser bundles.
 * Callers are responsible for stable idempotency keys and handling uncertain outcomes.
 */
export class MailMeshClient {
  private readonly endpoint: URL;
  private readonly apiKey: string;
  private readonly transport: typeof fetch;
  constructor({ baseUrl, apiKey, transport = fetch }: MailMeshClientOptions) {
    if (!apiKey || !baseUrl) throw new Error('MailMesh baseUrl and apiKey are required');
    this.endpoint = new URL('/v1/emails', baseUrl);
    if (!['http:','https:'].includes(this.endpoint.protocol)) throw new Error('Invalid MailMesh URL');
    if (this.endpoint.protocol !== 'https:' && !['localhost','127.0.0.1','::1'].includes(this.endpoint.hostname))
      throw new Error('Use HTTPS for remote MailMesh servers');
    this.apiKey = apiKey;
    this.transport = transport;
  }
  async send(message: EmailMessage, signal?: AbortSignal): Promise<AcceptedMessage> {
    const response = await this.transport(this.endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + this.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(message),
      ...signal ? { signal } : {},
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const code = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
        ? body.error : 'http_' + response.status;
      const wait = response.headers.get('Retry-After');
      const retryAfter = wait && /^\d{1,9}$/.test(wait) ? Number(wait) : null;
      throw new MailMeshApiError(response.status, code, retryAfter);
    }
    if (!body || typeof body !== 'object' || !('accepted' in body) || body.accepted !== true ||
      !('providerMessageId' in body) || typeof body.providerMessageId !== 'string')
      throw new Error('Unexpected MailMesh API response');
    return body as AcceptedMessage;
  }
}
