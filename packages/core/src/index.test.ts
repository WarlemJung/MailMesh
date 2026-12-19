import { describe, expect, it } from 'vitest';
import { selectProvider } from './index.js';
describe('selectProvider', () => {
  it('selects eligible provider by priority', () => {
    expect(selectProvider([
      {id:'a', enabled:true, healthy:false, remainingQuota:10, priority:1},
      {id:'b', enabled:true, healthy:true, remainingQuota:10, priority:2},
    ])?.id).toBe('b');
  });
  it('returns null if all providers are exhausted', () => {
    expect(selectProvider([{id:'a',enabled:true,healthy:true,remainingQuota:0,priority:1}])).toBeNull();
  });
});
