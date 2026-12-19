import { expect } from 'vitest';
import { runAdapterContract, exampleMessage } from '../../../core/testing/adapter-contract.js';
import { brevo } from './index.js';

runAdapterContract({
  id: 'brevo',
  create: request => brevo('test-token', request),
  successBody: { messageId: 'brevo-accepted' },
  expectedUrl: 'https://api.brevo.com/v3/smtp/email',
  expectedBody: {
    sender: { email: exampleMessage.from },
    to: exampleMessage.to.map(email => ({ email })),
    subject: exampleMessage.subject,
    textContent: exampleMessage.text,
  },
  assertHeaders(headers) {
    expect(headers.get('api-key')).toBe('test-token');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('accept')).toBe('application/json');
  },
});
