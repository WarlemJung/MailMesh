/** Per-process circuit breaker: never retries unknown delivery outcomes. */
export class CircuitBreaker {
  private readonly states = new Map<string, { failures: number; until: number }>();
  constructor(private readonly threshold = 3, private readonly cooldownMs = 60_000,
    private readonly now: () => number = Date.now) {}
  isAvailable(id: string): boolean {
    const state=this.states.get(id);
    return !state || state.until <= this.now();
  }
  success(id: string): void { this.states.delete(id); }
  /** Forget a provider removed from routing; unlike success, no delivery is implied. */
  forget(id: string): void { this.states.delete(id); }
  failure(id: string): void {
    const previous=this.states.get(id);
    const failures=(previous?.failures ?? 0)+1;
    this.states.set(id,{failures,until:failures>=this.threshold ? this.now()+this.cooldownMs : 0});
  }
  snapshot() {
    return [...this.states].map(([id,value])=>({id,failures:value.failures,open:value.until>this.now()}));
  }
}
