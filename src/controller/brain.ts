/**
 * The recovery logic for one flow, as a pure state machine: metrics in, one directive out.
 * It is never told what broke. It learns whether the original fault is gone by experiment:
 * cut the load, clear work nobody is waiting for, and see whether a trickle now succeeds.
 *
 *   WATCH --(most answers late, and the backend agrees)--> DRAIN --(queue fresh)--> PROBE
 *   PROBE --(trickle succeeds)--> RAMP --(limit no longer needed)--> WATCH
 *   PROBE --(trickle fails: fault still present)--> stays in PROBE
 *   RAMP  --(collapses again)--> DRAIN
 */
import type { EdgeFlowMetrics, QueueMetrics } from '../lib/metrics.ts';

export type State = 'WATCH' | 'DRAIN' | 'PROBE' | 'RAMP';

export interface Settings {
  sloMs: number;
  tickMs: number;
  probeRate: number;       // first trickle, per second
  minRate: number;         // the trickle is halved down to this if it still fails
  badRatio: number;        // below this share in time, the flow counts as failing
  goodRatio: number;       // at or above this share, more load may be admitted
  confirmTicks: number;    // consecutive failing ticks before acting
  minSamples: number;
  growFast: number;        // multiplier while far from the last trouble
  growSlow: number;        // multiplier near it
  cut: number;             // on congestion, fall to this share of what was actually answered
  latencyShare: number;    // mean latency above this share of the deadline means congestion
  calmMs: number;          // no refusals for this long ends the intervention
  maxDrainMs: number;
  forgetMs: number;        // after this long without usable metrics, forget everything
  purge: boolean;          // false only in the ablation experiment
  ramp: boolean;           // false only in the ablation experiment
}

export const DEFAULTS: Omit<Settings, 'sloMs'> = {
  tickMs: 250, probeRate: 10, minRate: 2, badRatio: 0.5, goodRatio: 0.9, confirmTicks: 4, minSamples: 4,
  growFast: 1.6, growSlow: 1.1, cut: 0.6, latencyShare: 0.5, calmMs: 2000, maxDrainMs: 10_000, forgetMs: 2000,
  purge: true, ramp: true,
};

/** Null means that source could not be read this tick. */
export interface Observation { now: number; edge: EdgeFlowMetrics | null; queue: QueueMetrics | null }
export interface Directive { rate: number | null; dropExpired: boolean }

interface Delta { good: number; bad: number; shed: number; latencySumMs: number; inTime: number; late: number; age: number; heard: number }
const EDGE_COUNTERS = ['offered', 'shed', 'good', 'bad', 'latencySumMs'] as const;
const usable = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

export class Brain {
  state: State = 'WATCH';
  /** Why the last decision was made; for the log only. */
  reason = '';
  private rate = 0;
  private ceiling = Infinity;       // rate at which trouble last appeared
  private trial = { good: 0, bad: 0, latencySumMs: 0 };
  private slowMs = 0;               // mean latency that counts as congestion
  private since = 0;
  private prev: Observation | null = null;
  private recent: Delta[] = [];
  private failing = 0;
  private lastCut = 0;
  private lastShed = 0;
  readonly s: Settings;

  constructor(settings: Settings) { this.s = settings; }

  /** Returns null when it does not trust what it sees: nothing is renewed and the lease runs out. */
  step(o: Observation): Directive | null {
    // One lost reading is bridged by the counters. After a gap longer than a lease, every limit has
    // expired and old conclusions are worthless: start again from nothing.
    if (this.prev && o.now - this.prev.now > this.s.forgetMs) { this.prev = null; this.enter('WATCH', o.now, 'no metrics for too long'); }
    if (!this.trustworthy(o)) {
      this.reason = 'metrics missing or impossible';
      return null;
    }
    const first = this.prev === null;
    const d = this.delta(o);
    this.prev = o;
    // A restarted controller continues an intervention that is already in force.
    if (first && this.state === 'WATCH' && o.edge!.rate !== null) { this.enter('PROBE', o.now, 'taking over an active limit'); this.rate = this.s.probeRate; }
    if (first || !d) return this.directive();
    this.recent.push(d);
    if (this.recent.length > 8) this.recent.shift();

    if (this.state === 'WATCH') this.watch(o);
    else if (this.state === 'DRAIN') this.drain(o);
    else if (this.state === 'PROBE') this.probe(o);
    else this.ramp(o);
    return this.directive();
  }

  private directive(): Directive {
    return this.state === 'WATCH' ? { rate: null, dropExpired: false } : { rate: this.rate, dropExpired: this.s.purge };
  }

  private trustworthy(o: Observation): boolean {
    const e = o.edge;
    if (!e || !EDGE_COUNTERS.every((k) => usable(e[k])) || (e.rate !== null && !usable(e.rate))) return false;
    if (o.queue && ![o.queue.oldestAgeMs, o.queue.queueDepth, o.queue.doneInTime, o.queue.doneLate].every(usable)) return false;
    const p = this.prev?.edge;
    if (!p) return true;
    const sum = (m: EdgeFlowMetrics) => m.offered + m.shed + m.good + m.bad;
    // Counters may restart from zero when the edge restarts, but may not go partly backwards.
    return sum(e) === 0 || EDGE_COUNTERS.every((k) => e[k] >= p[k]) || e.offered < p.offered;
  }

  private delta(o: Observation): Delta | null {
    const e = o.edge!, p = this.prev?.edge;
    if (!p || e.offered < p.offered) return null;
    const q = o.queue, pq = this.prev?.queue;
    const same = q && pq && q.doneInTime >= pq.doneInTime && q.doneLate >= pq.doneLate;
    return {
      good: e.good - p.good, bad: e.bad - p.bad, shed: e.shed - p.shed, latencySumMs: e.latencySumMs - p.latencySumMs,
      inTime: same ? q.doneInTime - pq.doneInTime : 0, late: same ? q.doneLate - pq.doneLate : 0, age: q ? q.oldestAgeMs : 0, heard: q ? 1 : 0,
    };
  }

  private total(ticks: number) {
    const t = { good: 0, bad: 0, shed: 0, latencySumMs: 0, inTime: 0, late: 0, age: 0, heard: 0 };
    for (const d of this.recent.slice(-ticks)) for (const k of Object.keys(t) as (keyof Delta)[]) t[k] += d[k];
    const n = t.good + t.bad;
    return { ...t, minAge: Math.min(...this.recent.slice(-ticks).map((d) => d.age)), n, ratio: n ? t.good / n : NaN, meanMs: n ? t.latencySumMs / n : NaN };
  }

  private enter(state: State, now: number, reason: string) {
    this.state = state; this.since = now; this.reason = reason; this.recent = []; this.failing = 0;
  }

  /** The backend's own view must fit the edge's claim before healthy traffic is refused. */
  private backendAgrees(o: Observation): boolean {
    const t = this.total(4);
    if (t.heard < 4) return false; // silence is not agreement
    // The minimum over the window: a busy queue has old work at moments, a stuck one all the time.
    return t.minAge > this.s.sloMs * 0.4 || t.late > t.inTime;
  }

  private watch(o: Observation) {
    let t = this.total(1);
    if (t.n < this.s.minSamples) t = this.total(4); // low traffic: look at a whole second
    if (t.n >= this.s.minSamples) this.failing = t.ratio < this.s.badRatio ? this.failing + 1 : 0;
    if (this.failing < this.s.confirmTicks) return;
    if (!this.backendAgrees(o)) { this.reason = 'edge reports failure but the backend looks healthy'; return; }
    this.rate = this.s.probeRate;
    this.ceiling = Infinity;
    this.enter('DRAIN', o.now, `${Math.round(t.ratio * 100)}% in time`);
  }

  private drain(o: Observation) {
    const waited = o.now - this.since;
    const fresh = o.queue !== null && o.queue.oldestAgeMs < this.s.sloMs * 0.4;
    if (fresh || waited > this.s.maxDrainMs) this.enter('PROBE', o.now, fresh ? 'queue is fresh' : 'gave up waiting for the queue');
  }

  private probe(o: Observation) {
    // Skip two ticks, so that requests admitted before the drain do not count.
    if (o.now - this.since < this.s.tickMs * 2) { this.trial = { good: 0, bad: 0, latencySumMs: 0 }; return; }
    const d = this.recent.at(-1)!, t = this.trial;
    t.good += d.good; t.bad += d.bad; t.latencySumMs += d.latencySumMs;
    const n = t.good + t.bad;
    if (n < this.s.minSamples) return;
    this.trial = { good: 0, bad: 0, latencySumMs: 0 };
    if (t.good / n < this.s.goodRatio) {
      // Either the fault is still here, or even this trickle is too much for a very small system.
      this.rate = Math.max(this.s.minRate, this.rate / 2);
      this.reason = `still failing: probe ${t.good}/${n}`;
      return;
    }
    if (!this.s.ramp) { this.enter('WATCH', o.now, 'probe succeeded, limit removed at once'); return; }
    // The trickle also shows how fast this system is when idle.
    this.slowMs = Math.min(this.s.sloMs * 0.9, Math.max(this.s.sloMs * this.s.latencyShare, 1.3 * (t.latencySumMs / n)));
    this.lastShed = o.now;
    this.enter('RAMP', o.now, `probe succeeded ${t.good}/${n}`);
  }

  private ramp(o: Observation) {
    if (this.total(1).shed > 0) this.lastShed = o.now;
    // The shortest recent period with enough answers to judge: half a second normally, up to 2 s at low rates.
    let ticks = 2;
    while (this.total(ticks).n < this.s.minSamples && ticks < this.recent.length) ticks++;
    const t = this.total(ticks);
    if (t.n < this.s.minSamples) return;
    // After a cut, the requests already inside still come back late. Give the cut time to work.
    const settling = o.now - this.lastCut < this.s.sloMs * 2;
    if (t.ratio < this.s.badRatio && !settling) {
      if (++this.failing >= this.s.confirmTicks) { this.rate = this.s.probeRate; this.enter('DRAIN', o.now, 'collapsed again during readmission'); return; }
    } else this.failing = 0;

    const queueOld = o.queue !== null && o.queue.oldestAgeMs > this.s.sloMs * 0.3;
    if (t.ratio < this.s.goodRatio || t.meanMs > this.slowMs || queueOld) {
      // One cut, then time for the queue to empty. Repeated blind cuts would starve the system.
      if (!settling) {
        const delivered = (t.good * 1000) / (ticks * this.s.tickMs);
        this.ceiling = this.rate;
        this.rate = Math.max(this.s.minRate, this.rate * 0.25, Math.min(this.rate, delivered) * this.s.cut);
        this.lastCut = o.now;
        this.failing = 0;
        this.reason = `congested: cut to ${this.rate.toFixed(0)}/s`;
      }
      return;
    }
    if (o.now - this.lastShed >= this.s.calmMs) { this.enter('WATCH', o.now, 'all traffic admitted and healthy'); return; }
    // What was too much three seconds ago may be fine now: a cache has warmed, a fault has ended.
    if (o.now - this.lastCut > 3000) this.ceiling = Infinity;
    if (t.shed > 0) this.rate *= this.rate < this.ceiling * 0.8 ? this.s.growFast : this.s.growSlow;
  }
}
