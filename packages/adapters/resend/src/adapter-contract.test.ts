import { expect } from 'vitest';
import { runAdapterContract, exampleMessage } from '../../../core/testing/adapter-contract.js';
import { resend } from './index.js';

runAdapterContract({
  id: 'resend',
  create: request => resend('test-token', request),
  expectedMessageId: 'resend-accepted',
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

import { it } from 'vitest';
it('maps HTML, reply-to, CC, and BCC',async()=>{
  const adapter=resend('test-token',async (_url,init)=>{
    const body=JSON.parse(String(init?.body));
    expect(body).toMatchObject({html:'<p>Hi</p>',reply_to:'reply@example.com',cc:['cc@example.com'],bcc:['bcc@example.com']});
    expect(body).not.toHaveProperty('replyTo');
    return Response.json({id:'ok'});
  });
  await adapter.send({...exampleMessage,html:'<p>Hi</p>',replyTo:'reply@example.com',cc:['cc@example.com'],bcc:['bcc@example.com']});
});
