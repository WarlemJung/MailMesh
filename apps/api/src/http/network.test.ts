import {describe,it,expect} from 'vitest';
import {parseTrustedProxies,parseBacklog} from './network.js';
import {buildApp} from './app.js';
describe('network configuration',()=>{
  it('rejects unrestricted or invalid settings',()=>{
    expect(parseTrustedProxies()).toBe(false);
    for(const value of ['*','true','0.0.0.0/0','::/0','proxy.local','127.0.0.1/33','127.0.0.1,'])expect(()=>parseTrustedProxies(value)).toThrow();
    expect(parseTrustedProxies('127.0.0.1, ::1, 10.0.1.0/24')).toHaveLength(3);
    expect(parseBacklog()).toBe(1024);
    for(const value of ['0','4097','NaN','128.5'])expect(()=>parseBacklog(value)).toThrow();
  });
  it('only trusts forwarded addresses from explicitly trusted peers',async()=>{
    const app=buildApp({trustProxy:parseTrustedProxies('127.0.0.1,::1')});
    app.get('/peer',async req=>({ip:req.ip}));
    try{
      const headers={'x-forwarded-for':'203.0.113.3'};
      expect((await app.inject({url:'/peer',remoteAddress:'198.51.100.2',headers})).json().ip).toBe('198.51.100.2');
      expect((await app.inject({url:'/peer',remoteAddress:'127.0.0.1',headers})).json().ip).toBe('203.0.113.3');
      expect((await app.inject({url:'/peer',remoteAddress:'::1',headers})).json().ip).toBe('203.0.113.3');
    }finally{await app.close();}
  });
});
