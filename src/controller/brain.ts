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
  probeRate: number;
  badRatio: number;        // below this share in time, the flow counts as failing
  goodRatio: number;       // at or above this share, more load may be admitted
  confirmTicks: number;    // consecutive failing ticks before acting
  minSamples: number;
  growFast: number;        // multiplier while far from the last trouble
  growSlow: number;        // multiplier near it
  cut: number;             // multiplier on congestion
  latencyShare: number;    // mean latency above this share of the deadline means congestion
  calmMs: number;          // no refusals for this long ends the intervention
  maxDrainMs: number;
  purge: boolean;          // false only in the ablation experiment
  ramp: boolean;           // false only in the ablation experiment
}

export const DEFAULTS: Omit<Settings, 'sloMs'> = {
  tickMs: 250, probeRate: 10, badRatio: 0.5, goodRatio: 0.9, confirmTicks: 4, minSamples: 4,
  growFast: 1.35, growSlow: 1.05, cut: 0.75, latencyShare: 0.5, calmMs: 2000, maxDrainMs: 10_000,
  purge: true, ramp: true,
};

/** Null means that source could not be read this tick. */
export interface Observation { now: number; edge: EdgeFlowMetrics | null; queue: QueueMetrics | null }
export interface Directive { rate: number | null; dropExpired: boolean }

interface Delta { good: number; bad: number; shed: number; latencySumMs: number; inTime: number; late: number; age: number }
const EDGE_COUNTERS = ['offered', 'shed', 'good', 'bad', 'latencySumMs'] as const;
const usable = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

export class Brain {
  state: State = 'WATCH';
  /** Why the last decision was made; for the log only. */
  reason = '';
  private rate = 0;
  private ceiling = Infinity;       // rate at which trouble last appeared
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
    if (!this.trustworthy(o)) { this.reason = 'metrics missing or impossible'; this.prev = null; this.recent = []; this.failing = 0; return null; }
    const first = this.prev === null;
    const d = this.delta(o);
    this.prev = o;
    // A restarted controller continues an intervention that is already in force.
    if (first && this.state === 'WATCH' && o.edge!.rate !== null) { this.enter('PROBE', o.now, 'taking over an active limit'); this.rate = this.s.probeRate; }
    if (first || !d) return this.directive();
    this.recent.push(d);
    if (this.recent.length > 4) this.recent.shift();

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
      inTime: same ? q.doneInTime - pq.doneInTime : 0, late: same ? q.doneLate - pq.doneLate : 0, age: q ? q.oldestAgeMs : Infinity,
    };
  }

  private total(ticks: number) {
    const t = { good: 0, bad: 0, shed: 0, latencySumMs: 0, inTime: 0, late: 0, age: 0 };
    for (const d of this.recent.slice(-ticks)) for (const k of Object.keys(t) as (keyof Delta)[]) t[k] += d[k];
    const n = t.good + t.bad;
    return { ...t, minAge: Math.min(...this.recent.slice(-ticks).map((d) => d.age)), n, ratio: n ? t.good / n : NaN, meanMs: n ? t.latencySumMs / n : NaN };
  }

  private enter(state: State, now: number, reason: string) {
    this.state = state; this.since = now; this.reason = reason; this.recent = []; this.failing = 0;
  }

  /** The backend's own view must fit the edge's claim before healthy traffic is refused. */
  private backendAgrees(o: Observation): boolean {
    if (!o.queue) return true; // the backend cannot even answer
    const t = this.total(4);
    // The minimum over the window: a busy queue has old work at moments, a stuck one all the time.
    return t.minAge > this.s.sloMs * 0.4 || t.late > t.inTime || t.inTime + t.late === 0;
  }

  private watch(o: Observation) {
    const t = this.total(1);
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
    // Judge only requests admitted after the drain: skip one deadline, then use the last second.
    if (o.now - this.since < this.s.tickMs * 2) { this.recent = []; return; }
    const t = this.total(4);
    if (t.n < this.s.minSamples) return;
    if (t.ratio >= this.s.goodRatio) {
      if (!this.s.ramp) { this.enter('WATCH', o.now, 'probe succeeded, limit removed at once'); return; }
      this.lastShed = o.now;
      this.enter('RAMP', o.now, `probe succeeded ${t.good}/${t.n}`);
    } else this.reason = `fault still present: probe ${t.good}/${t.n}`;
  }

  private ramp(o: Observation) {
    const t = this.total(2);
    if (t.shed > 0) this.lastShed = o.now;
    if (t.n < this.s.minSamples) return;
    if (t.ratio < this.s.badRatio) {
      if (++this.failing >= this.s.confirmTicks) { this.rate = this.s.probeRate; this.enter('DRAIN', o.now, 'collapsed again during readmission'); return; }
    } else this.failing = 0;

    const queueOld = o.queue !== null && o.queue.oldestAgeMs > this.s.sloMs * 0.3;
    if (t.ratio < this.s.goodRatio || t.meanMs > this.s.sloMs * this.s.latencyShare || queueOld) {
      if (o.now - this.lastCut >= this.s.sloMs) {
        this.ceiling = this.rate;
        this.rate = Math.max(this.s.probeRate, this.rate * this.s.cut);
        this.lastCut = o.now;
        this.reason = `congested: cut to ${this.rate.toFixed(0)}/s`;
      }
      return;
    }
    if (o.now - this.lastShed >= this.s.calmMs) { this.enter('WATCH', o.now, 'all traffic admitted and healthy'); return; }
    if (t.shed > 0) this.rate *= this.rate < this.ceiling * 0.8 ? this.s.growFast : this.s.growSlow;
  }
}
