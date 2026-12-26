import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Brain, DEFAULTS, type Observation, type Settings } from '../../src/controller/brain.ts';

/** Drives a Brain with synthetic ticks. Counters accumulate the way the real endpoints do. */
function rig(over: Partial<Settings> = {}) {
  const brain = new Brain({ ...DEFAULTS, sloMs: 500, ...over });
  const edge = { offered: 0, shed: 0, good: 0, bad: 0, latencySumMs: 0, inflight: 0, rate: null as number | null };
  const queue = { seq: 0, ts: 0, flow: 'read', queueDepth: 0, oldestAgeMs: 0, doneInTime: 0, doneLate: 0, dropped: 0 };
  let now = 1000;
  return {
    brain, edge, queue,
    tick(d: { good?: number; bad?: number; shed?: number; ms?: number; age?: number; inTime?: number; late?: number } = {}, patch?: (o: Observation) => Observation) {
      now += brain.s.tickMs;
      const good = d.good ?? 0, bad = d.bad ?? 0, shed = d.shed ?? 0;
      edge.good += good; edge.bad += bad; edge.shed += shed; edge.offered += good + bad + shed;
      edge.latencySumMs += (good + bad) * (d.ms ?? 50);
      queue.oldestAgeMs = d.age ?? 0; queue.doneInTime += d.inTime ?? good; queue.doneLate += d.late ?? 0;
      const o: Observation = { now, edge: { ...edge }, queue: { ...queue } };
      const out = brain.step(patch ? patch(o) : o);
      edge.rate = out?.rate ?? null;
      return out;
    },
  };
}
const stuck = { bad: 40, age: 3000, late: 40, inTime: 0, ms: 500 };

function toRamp(r: ReturnType<typeof rig>) {
  r.tick();
  for (let i = 0; i < 4; i++) r.tick(stuck);
  assert.equal(r.brain.state, 'DRAIN');
  r.tick({ age: 0, shed: 40 });
  assert.equal(r.brain.state, 'PROBE');
  for (let i = 0; i < 6 && r.brain.state === 'PROBE'; i++) r.tick({ good: 3, shed: 40 });
  assert.equal(r.brain.state, 'RAMP');
}

test('a busy but working system is left alone', () => {
  const r = rig();
  for (let i = 0; i < 200; i++) assert.deepEqual(r.tick({ good: 25, bad: 15, ms: 420, age: 300 }), { rate: null, dropExpired: false });
});

test('a short burst of failures is not enough to act', () => {
  const r = rig();
  r.tick();
  for (let i = 0; i < 3; i++) r.tick(stuck);
  r.tick({ good: 40 });
  for (let i = 0; i < 3; i++) r.tick(stuck);
  assert.equal(r.brain.state, 'WATCH');
});

test('stuck system: drain, probe, ramp, then let go', () => {
  const r = rig();
  toRamp(r);
  const rates: number[] = [];
  for (let i = 0; i < 10; i++) rates.push(r.tick({ good: 10, shed: 20 })!.rate!);
  assert.ok(rates.every((x, i) => i === 0 || x > rates[i - 1]!), 'rate grows while healthy and still refusing');
  for (let i = 0; i < 9; i++) r.tick({ good: 40 });
  assert.equal(r.brain.state, 'WATCH');
  assert.deepEqual(r.tick({ good: 40 }), { rate: null, dropExpired: false });
});

test('while the fault is still present the trickle only shrinks, down to its minimum', () => {
  const r = rig();
  r.tick();
  for (let i = 0; i < 4; i++) r.tick(stuck);
  r.tick({ age: 0 });
  let last = DEFAULTS.probeRate;
  for (let i = 0; i < 100; i++) { const now = r.tick({ bad: 3, shed: 40, age: 100 })!.rate!; assert.ok(now <= last && now >= DEFAULTS.minRate); last = now; }
  assert.equal(last, DEFAULTS.minRate);
  assert.equal(r.brain.state, 'PROBE');
});

test('congestion during the ramp cuts the rate, at most once per deadline', () => {
  const r = rig();
  toRamp(r);
  for (let i = 0; i < 8; i++) r.tick({ good: 10, shed: 20 });
  const before = r.tick({ good: 10, shed: 20 })!.rate!;
  const cut = r.tick({ good: 40, shed: 20, ms: 400 })!.rate!;
  assert.ok(cut < before);
  assert.equal(r.tick({ good: 40, shed: 20, ms: 400 })!.rate, cut);
});

test('the rate never falls below its minimum', () => {
  const r = rig();
  toRamp(r);
  for (let i = 0; i < 60; i++) { const d = r.tick({ good: 8, bad: 2, shed: 20, ms: 450 }); assert.ok(d!.rate! >= DEFAULTS.minRate); }
});

for (const [name, bad] of Object.entries({ NaN: NaN, negative: -5, infinite: Infinity, text: 'x' as never })) {
  test(`impossible metric (${name}) produces no directive`, () => {
    const r = rig();
    r.tick();
    assert.equal(r.tick({}, (o) => ({ ...o, edge: { ...o.edge!, good: bad } })), null);
    assert.equal(r.brain.state, 'WATCH');
  });
}

test('counters that go partly backwards are rejected', () => {
  const r = rig();
  r.tick(); r.tick({ good: 40 });
  assert.equal(r.tick({}, (o) => ({ ...o, edge: { ...o.edge!, good: 1 } })), null);
});

test('missing metrics during an intervention: nothing is renewed', () => {
  const r = rig();
  toRamp(r);
  assert.equal(r.tick({}, (o) => ({ ...o, edge: null })), null);
});

test('after a gap longer than a lease the controller starts again from nothing', () => {
  const r = rig();
  toRamp(r);
  for (let i = 0; i < 10; i++) assert.equal(r.tick({ good: 5 }, (o) => ({ ...o, edge: null })), null);
  assert.deepEqual(r.tick({ good: 5, shed: 35 }), { rate: null, dropExpired: false });
  assert.equal(r.brain.state, 'WATCH');
});

test('an edge that restarted during a long gap does not block the controller for ever', () => {
  const r = rig();
  r.tick(); r.tick({ good: 5, bad: 500, ms: 500 });
  for (let i = 0; i < 10; i++) r.tick({}, (o) => ({ ...o, edge: null }));
  r.edge.offered = 900; r.edge.good = 890; r.edge.bad = 10; // more requests than before, fewer failures
  assert.notEqual(r.tick({ good: 40 }), null);
});

test('a backend that keeps going silent is not taken as agreement', () => {
  const r = rig();
  r.tick();
  for (let i = 0; i < 60; i++) assert.equal(r.tick(stuck, (o) => (i % 3 === 2 ? { ...o, queue: null } : o))!.rate, null);
});

test('edge claims failure but the backend is healthy: no action', () => {
  const r = rig();
  r.tick();
  for (let i = 0; i < 40; i++) assert.equal(r.tick({ bad: 40, inTime: 40, late: 0, age: 5 })!.rate, null);
});

test('a restarted controller takes over an active limit instead of opening it', () => {
  const r = rig();
  r.edge.rate = 80;
  assert.equal(r.tick()!.rate, DEFAULTS.probeRate);
  assert.equal(r.brain.state, 'PROBE');
});

test('edge claims failure and the backend saw no work at all: no action', () => {
  const r = rig();
  r.tick();
  for (let i = 0; i < 40; i++) assert.equal(r.tick({ bad: 40, inTime: 0, late: 0, age: 0 })!.rate, null);
});

test('a slow system is judged against its own idle speed, not a fixed share of the deadline', () => {
  const r = rig();
  r.tick();
  for (let i = 0; i < 4; i++) r.tick(stuck);
  r.tick({ age: 0 });
  for (let i = 0; i < 12 && r.brain.state === 'PROBE'; i++) r.tick({ good: 1, shed: 3, ms: 320 });
  assert.equal(r.brain.state, 'RAMP');
  const before = r.tick({ good: 2, shed: 3, ms: 330 })!.rate!;
  for (let i = 0; i < 8; i++) r.tick({ good: 2, shed: 3, ms: 330 });
  assert.ok(r.tick({ good: 2, shed: 3, ms: 330 })!.rate! > before);
});
