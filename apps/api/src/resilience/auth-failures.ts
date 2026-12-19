/** Bounded, per-process authentication-failure budget. Does not store credentials. */
export class AuthFailureLimiter {
  private readonly entries = new Map<string,{count:number; resetAt:number}>();
  constructor(private readonly limit=20,private readonly windowMs=60_000,
    private readonly now:()=>number=Date.now,private readonly maxEntries=2048) {}
  /** Returns seconds until retry is permitted, or zero when still below the limit. */
  failure(id:string):number {
    const now=this.now();
    let state=this.entries.get(id);
    if (!state || state.resetAt<=now) {
      if (this.entries.size>=this.maxEntries) {
        for(const [key,value] of this.entries){if(value.resetAt<=now)this.entries.delete(key);}
        if(this.entries.size>=this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
      }
      state={count:0,resetAt:now+this.windowMs};
    }
    state.count++;
    this.entries.set(id,state);
    return state.count>this.limit?Math.max(1,Math.ceil((state.resetAt-now)/1000)):0;
  }
  success(id:string):void {this.entries.delete(id);}
}
