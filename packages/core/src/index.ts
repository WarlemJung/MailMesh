export interface EmailMessage {
  readonly from: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly text?: string;
    readonly html?: string;
    readonly replyTo?: string;
    readonly cc?: readonly string[];
    readonly bcc?: readonly string[];
  readonly idempotencyKey: string;
}
export interface DeliveryResult {
  readonly providerMessageId: string;
  readonly accepted: boolean;
}
export interface EmailProviderAdapter {
  readonly id: string;
  send(message: EmailMessage): Promise<DeliveryResult>;
}
export interface ProviderStatus {
  readonly id: string;
  readonly enabled: boolean;
  readonly healthy: boolean;
  readonly remainingQuota: number;
  readonly priority: number;
}
/** Selects the lowest priority eligible provider; ties broken by ID. */
export function selectProvider(providers: readonly ProviderStatus[]): ProviderStatus | null {
  return [...providers]
    .filter(p => p.enabled && p.healthy && p.remainingQuota > 0)
    .sort((a,b) => a.priority - b.priority || a.id.localeCompare(b.id))[0] ?? null;
}

export { MailMeshClient, MailMeshApiError } from './client.js';
export type { MailMeshClientOptions, AcceptedMessage } from './client.js';

export { ProviderError } from './provider-error.js';
