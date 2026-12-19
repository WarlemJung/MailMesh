import { describe, expect, it, vi } from 'vitest';
import { MailMeshClient, MailMeshApiError } from './client.js';
const message = {from:'sender@example.org',to:['receiver@example.org'],subject:'Hello',text:'Hello world',idempotencyKey:'order-1'};
describe('MailMeshClient',()=>{
  it('sends safely to the managed endpoint',async()=>{
    const transport=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({accepted:true,providerMessageId:'abc',provider:'resend'}, {status:202}));
    const client=new MailMeshClient({baseUrl:'http://localhost:3000',apiKey:'secret',transport});
    const result=await client.send(message);
    expect(result.providerMessageId).toBe('abc');
    const [url,config]=transport.mock.calls[0]!;
    expect(String(url)).toBe('http://localhost:3000/v1/emails');
    expect((config?.headers as Record<string,string>).authorization).toBe('Bearer secret');
    expect(config?.body).toBe(JSON.stringify(message));
  });
  it('exposes retry-after as structured error',async()=>{
    const transport=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({error:'provider_rate_limit'},{status:429,headers:{'Retry-After':'30'}}));
    const client=new MailMeshClient({baseUrl:'https://mail.example.org',apiKey:'secret',transport});
    await expect(client.send(message)).rejects.toMatchObject({status:429,code:'provider_rate_limit',retryAfter:30});
  });
  it('requires TLS for remote endpoints',()=>{
    expect(()=>new MailMeshClient({baseUrl:'http://mail.example.org',apiKey:'secret'})).toThrow('HTTPS');
  });
});
