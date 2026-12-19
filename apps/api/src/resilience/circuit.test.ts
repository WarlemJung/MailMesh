import {describe,expect,it} from 'vitest';
import {CircuitBreaker} from './circuit.js';
describe('CircuitBreaker',()=>{
  it('opens after three failures and recovers after cooldown',()=>{
    let now=0;const cb=new CircuitBreaker(3,1000,()=>now);
    cb.failure('a');cb.failure('a');
    expect(cb.isAvailable('a')).toBe(true);
    cb.failure('a');expect(cb.isAvailable('a')).toBe(false);
    now=1001;expect(cb.isAvailable('a')).toBe(true);
    cb.success('a');expect(cb.snapshot()).toEqual([]);
  });
  it('limits half-open state to a single probe and honors explicit cooldowns',()=>{
    let now=0;const cb=new CircuitBreaker(1,1000,()=>now);
    cb.failure('a',5000);expect(cb.retryAfter('a')).toBe(5);
    cb.success('a');expect(cb.isAvailable('a')).toBe(false);
    now=5001;expect(cb.tryAcquire('a')).toBe(true);
    expect(cb.tryAcquire('a')).toBe(false);
    cb.success('a');expect(cb.isAvailable('a')).toBe(true);
  });
  it('forgets a disabled provider without altering unrelated circuits',()=>{
    const cb=new CircuitBreaker();
    cb.failure('resend-id');cb.failure('brevo-id');
    cb.forget('resend-id');
    expect(cb.snapshot()).toEqual([{id:'brevo-id',failures:1,open:false}]);
    cb.forget('resend-id'); // Idempotent on repeated administrative removal.
    cb.forget('brevo-id');
    expect(cb.snapshot()).toEqual([]);
  });
});
