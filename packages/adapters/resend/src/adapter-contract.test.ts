import { expect } from 'vitest';
import { runAdapterContract, exampleMessage } from '../../../core/testing/adapter-contract.js';
import { resend } from './index.js';

runAdapterContract({
  id: 'resend',
  create: request => resend('test-token', request),
  successBody: { id: 'resend-accepted' },
  expectedUrl: 'https://api.resend.com/emails',
  expectedBody: {
    from: exampleMessage.from,
    to: exampleMessage.to,
    subject: exampleMessage.subject,
    text: exampleMessage.text,
  },
  assertHeaders(headers) {
    expect(headers.get('authorization')).toBe('Bearer test-token');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('idempotency-key')).toBe(exampleMessage.idempotencyKey);
  },
});
