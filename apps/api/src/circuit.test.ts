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
});
