import { expect } from 'vitest';
import { runAdapterContract, exampleMessage } from '../../../core/testing/adapter-contract.js';
import { brevo } from './index.js';

runAdapterContract({
  id: 'brevo',
  create: request => brevo('test-token', request),
  expectedMessageId: 'brevo-accepted',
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

import { it } from 'vitest';
it('maps HTML, reply-to, CC, and BCC',async()=>{
  const adapter=brevo('test-token',async (_url,init)=>{
    expect(JSON.parse(String(init?.body))).toMatchObject({htmlContent:'<p>Hi</p>',replyTo:{email:'reply@example.com'},cc:[{email:'cc@example.com'}],bcc:[{email:'bcc@example.com'}]});
    return Response.json({messageId:'ok'});
  });
  await adapter.send({...exampleMessage,html:'<p>Hi</p>',replyTo:'reply@example.com',cc:['cc@example.com'],bcc:['bcc@example.com']});
});
