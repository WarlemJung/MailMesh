import { describe,it,expect } from 'vitest';
import { AuthFailureLimiter } from './auth-failures.js';
describe('authentication-failure limiter',()=>{
  it('limits failures by client without affecting another client',()=>{
    let now=0;const limiter=new AuthFailureLimiter(2,60000,()=>now);
    expect(limiter.failure('a')).toBe(0);
    expect(limiter.failure('a')).toBe(0);
    expect(limiter.failure('a')).toBe(60);
    expect(limiter.failure('b')).toBe(0);
    now=30_000;expect(limiter.failure('a')).toBe(30);
    now=60_000;expect(limiter.failure('a')).toBe(0);
  });
  it('success clears the budget',()=>{
    const limiter=new AuthFailureLimiter(1);
    expect(limiter.failure('user')).toBe(0);
    expect(limiter.failure('user')).toBeGreaterThan(0);
    limiter.success('user');
    expect(limiter.failure('user')).toBe(0);
  });
});
