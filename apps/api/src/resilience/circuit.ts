/** Per-process breaker with a single half-open probe. No ambiguous retries. */
export class CircuitBreaker {
  private readonly states = new Map<string, { failures: number; until: number; probing:boolean }>();
  constructor(private readonly threshold = 3, private readonly cooldownMs = 60_000,
    private readonly now: () => number = Date.now) {}
  isAvailable(id: string): boolean {
    const state=this.states.get(id);
    return !state || (!state.probing && state.until <= this.now());
  }
  retryAfter(id:string):number {
    return Math.max(0,Math.ceil(((this.states.get(id)?.until??0)-this.now())/1000));
  }
  tryAcquire(id:string):boolean {
    if (!this.isAvailable(id)) return false;
    const state=this.states.get(id);
    if(state && state.failures>=this.threshold) state.probing=true;
    return true;
  }
  success(id: string): void {
    const state=this.states.get(id);
    // A request that was already in flight must not clear a new cooldown.
    if(state && state.until>this.now()) return;
    this.states.delete(id);
  }
  forget(id: string): void { this.states.delete(id); }
  failure(id: string, cooldownMs=this.cooldownMs): void {
    const previous=this.states.get(id);
    const failures=(previous?.failures ?? 0)+1;
    this.states.set(id,{failures,until:Math.max(previous?.until??0,failures>=this.threshold ? this.now()+cooldownMs : 0),probing:false});
  }
  snapshot() {
    return [...this.states].map(([id,value])=>({id,failures:value.failures,open:value.until>this.now()||value.probing}));
  }
}

/** Retry-After may contain seconds or an HTTP date. Bound untrusted values. */
export function parseRetryAfter(value:string|null, now=Date.now()):number {
  let seconds=60;
  if(value && /^\d{1,9}$/.test(value)) seconds=Number(value);
  else if(value) {
    const date=Date.parse(value);
    if(Number.isFinite(date)) seconds=Math.ceil((date-now)/1000);
  }
  return Math.min(86400,Math.max(1,seconds));
}
