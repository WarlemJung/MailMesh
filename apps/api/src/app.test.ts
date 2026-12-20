import { describe,it,expect } from 'vitest';
import { buildApp } from './http/app.js';
describe('HTTP shell',()=>{
  it('separates liveness from managed readiness and removes obsolete routes',async()=>{
    const app=buildApp();
    try {
      expect((await app.inject('/health')).statusCode).toBe(200);
      expect((await app.inject('/ready')).statusCode).toBe(503);
      expect((await app.inject({method:'POST',url:'/emails',payload:{}})).statusCode).toBe(404);
      expect((await app.inject('/metrics')).statusCode).toBe(404);
    }finally{await app.close();}
  });
});
