export class ProviderError extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null = null) {
    super('Email provider error');
    this.name='ProviderError';
  }
}
