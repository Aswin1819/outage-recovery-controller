// Admission policies. All run in the same place with the same information, so they compare fairly.
import { DB, SLO, type Flow } from '../lib/config.ts';
import { Leased } from '../lib/lease.ts';

export interface Policy {
  admit(now: number): boolean;
  done(ok: boolean, ms: number, now: number): void;
  rate?(): number | null;
  setRate?(rate: number | null, leaseMs: number, epoch: number): boolean;
}

export class TokenBucket {
  private tokens: number;
  private last = 0;
  private readonly burst: (rate: number) => number;
  constructor(burst: (rate: number) => number = (r) => Math.max(1, r * 0.1)) { this.burst = burst; this.tokens = 0; }
  take(rate: number, now: number): boolean {
    if (this.last === 0) { this.last = now; this.tokens = this.burst(rate); }
    this.tokens = Math.min(this.burst(rate), this.tokens + ((now - this.last) * rate) / 1000);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** Fixed number of requests in flight. The usual production form of static load shedding. */
class StaticConcurrency implements Policy {
  private inflight = 0;
  private readonly limit: number;
  constructor(limit: number) { this.limit = limit; }
  admit() { if (this.inflight >= this.limit) return false; this.inflight++; return true; }
  done() { this.inflight--; }
}

/** Fixed requests per second. */
class StaticRate implements Policy {
  private bucket = new TokenBucket();
  private readonly perSecond: number;
  constructor(perSecond: number) { this.perSecond = perSecond; }
  admit(now: number) { return this.bucket.take(this.perSecond, now); }
  done() {}
}

/** Error-rate breaker: closed, open for a pause, then a few trial requests. */
export class Breaker implements Policy {
  private window: { t: number; ok: boolean }[] = [];
  private state: 'closed' | 'open' | 'half' = 'closed';
  private openedAt = 0;
  private halfOpenAt = 0;
  private trials = 0;
  private wins = 0;
  private readonly openMs: number;
  private readonly trialCount: number;
  constructor(openMs: number, trialCount = 10) { this.openMs = openMs; this.trialCount = trialCount; }
  admit(now: number) {
    if (this.state === 'open') {
      if (now - this.openedAt < this.openMs) return false;
      this.state = 'half'; this.halfOpenAt = now; this.trials = 0; this.wins = 0;
    }
    if (this.state === 'half') return this.trials < this.trialCount && ++this.trials > 0;
    return true;
  }
  done(ok: boolean, ms: number, now: number) {
    if (this.state === 'half') {
      if (now - ms < this.halfOpenAt) return; // admitted before the pause: not a trial
      if (!ok) return this.trip(now);
      if (++this.wins >= this.trialCount) { this.state = 'closed'; this.window = []; }
      return;
    }
    if (this.state === 'open') return;
    this.window.push({ t: now, ok });
    while (this.window.length && this.window[0]!.t < now - 2000) this.window.shift();
    const bad = this.window.reduce((n, w) => n + (w.ok ? 0 : 1), 0);
    if (this.window.length >= 20 && bad / this.window.length >= 0.5) this.trip(now);
  }
  private trip(now: number) { this.state = 'open'; this.openedAt = now; this.window = []; }
}

/** Additive increase, multiplicative decrease on the number in flight, driven by latency. */
export class AdaptiveConcurrency implements Policy {
  private inflight = 0;
  private limit = 20;
  private lastCut = 0;
  private readonly target: number;
  constructor(targetMs: number) { this.target = targetMs; }
  admit() { if (this.inflight >= this.limit) return false; this.inflight++; return true; }
  done(ok: boolean, ms: number, now: number) {
    if (!ok || ms > this.target) {
      // At most one cut per target interval, otherwise one bad moment collapses the limit.
      if (now - this.lastCut > this.target) { this.limit = Math.max(2, this.limit * 0.7); this.lastCut = now; }
    } else if (this.inflight >= this.limit * 0.8) this.limit = Math.min(1000, this.limit + 1 / this.limit);
    this.inflight--;
  }
}

/** Does nothing until the external controller sets a rate, and opens again if it stops renewing it. */
class Controlled implements Policy {
  private limit = new Leased<number | null>(null);
  private bucket = new TokenBucket();
  admit(now: number) { const r = this.limit.get(); return r === null || this.bucket.take(r, now); }
  done() {}
  rate() { return this.limit.get(); }
  setRate(rate: number | null, leaseMs: number, epoch: number) {
    if (rate !== null && !(Number.isFinite(rate) && rate >= 1)) return false; // never a full stop
    return this.limit.set(rate, leaseMs, epoch);
  }
}

class Open implements Policy { admit() { return true; } done() {} }

const SLOTS: Record<Flow, number> = { read: DB.readConcurrency, job: DB.jobConcurrency };
const COST_MS: Record<Flow, number> = { read: DB.readCostMs, job: DB.jobCostMs };

/**
 * `name` or `name:value`. Static limits are sized per flow, from what the database can do for it:
 * `static-concurrency:2` allows twice the database slots, `static-rate:0.8` allows 80% of capacity.
 */
export function makePolicy(spec: string, flow: Flow): Policy {
  const [name, arg] = spec.split(':');
  const v = Number(arg);
  switch (name) {
    case 'static-concurrency': return new StaticConcurrency(Math.round(v * SLOTS[flow]));
    case 'static-rate': return new StaticRate((v * SLOTS[flow] * 1000) / COST_MS[flow]);
    case 'breaker': return new Breaker(v);
    case 'adaptive': return new AdaptiveConcurrency(SLO[flow] * v);
    case 'controller': return new Controlled();
    default: return new Open();
  }
}
