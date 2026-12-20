import {describe,expect,it} from 'vitest';
import {CircuitBreaker,AccountCooldown} from './circuit.js';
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
  it('fences late results across a disable and reattach',()=>{
    const cb=new CircuitBreaker(),old=cb.generation('link');
    cb.forget('link');
    const current=cb.generation('link');
    cb.failure('link',1000,old);
    expect(cb.snapshot()).toEqual([]);
    cb.failure('link',1000,current);
    cb.success('link',old);
    expect(cb.snapshot()).toHaveLength(1);
  });
  it('does not shorten an account cooldown and evicts expired entries',()=>{
    let now=0;const cooldown=new AccountCooldown(()=>now);
    cooldown.failure('account',5000);cooldown.failure('account',1000);
    expect(cooldown.retryAfter('account')).toBe(5);
    now=5001;
    expect(cooldown.snapshot()).toEqual([]);
    expect(cooldown.isAvailable('account')).toBe(true);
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
it('preserves failures after definitive validation or rate-limit results and fences old probes',()=>{
  let now=0;const cb=new CircuitBreaker(3,1000,()=>now);
  const old=cb.generation('a');
  cb.failure('a',1000,old);cb.failure('a',1000,old);
  cb.releaseProbe('a',old);cb.releaseProbe('a',old);
  expect(cb.snapshot()[0]?.failures).toBe(2);
  cb.failure('a',1000,old);expect(cb.isAvailable('a')).toBe(false);
  now=1001;expect(cb.tryAcquire('a')).toBe(true);
  const probe=cb.generation('a');
  cb.releaseProbe('a',old);expect(cb.isAvailable('a')).toBe(false);
  cb.releaseProbe('a',probe);expect(cb.isAvailable('a')).toBe(true);
  expect(cb.tryAcquire('a')).toBe(true);cb.success('a',cb.generation('a'));
  expect(cb.snapshot()).toEqual([]);
});
