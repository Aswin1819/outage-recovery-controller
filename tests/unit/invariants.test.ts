// I7 beyond a list of forbidden words: what the controller can reach at all.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { Brain, DEFAULTS } from '../../src/controller/brain.ts';

const files = readdirSync('src/controller').map((f) => ({ f, code: readFileSync(`src/controller/${f}`, 'utf8') }));

test('the controller imports only its own files and src/lib', () => {
  for (const { f, code } of files) {
    for (const [, from] of code.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) assert.match(from!, /^(\.\/|\.\.\/lib\/)[\w-]+\.ts$/, `${f} imports ${from}`);
  }
});

test('the controller reads only ports and its own settings from the environment', () => {
  const allowed = ['PORT', 'EDGE_PORT', 'CATALOG_PORT', 'WORKER_PORT', 'CONTROLLER_EDGE_PORT', 'CONTROLLER_SETTINGS'];
  for (const { f, code } of files) {
    const uses = code.match(/process\.env/g)?.length ?? 0;
    const names = [...code.matchAll(/process\.env\.(\w+)/g)].map((m) => m[1]!);
    assert.equal(names.length, uses, `${f} uses process.env as a whole`);
    for (const n of names) assert.ok(allowed.includes(n), `${f} reads ${n}`);
  }
});

// I5. The counter order check already rejects NaN from the edge once there is an earlier reading, so
// these cover the two places where only the number check stands: the backend, and the first reading.
const edge = { offered: 0, shed: 0, good: 0, bad: 0, latencySumMs: 0, inflight: 0, rate: null };
const queue = { seq: 1, ts: 0, flow: 'read', queueDepth: 0, oldestAgeMs: 0, doneInTime: 0, doneLate: 0, dropped: 0 };
test('impossible numbers from the backend, or in the first reading, produce no directive', () => {
  for (const bad of [NaN, -1, Infinity]) {
    const later = new Brain({ ...DEFAULTS, sloMs: 500 });
    assert.ok(later.step({ now: 0, edge, queue }));
    assert.equal(later.step({ now: 250, edge, queue: { ...queue, oldestAgeMs: bad } }), null);
    assert.equal(new Brain({ ...DEFAULTS, sloMs: 500 }).step({ now: 0, edge: { ...edge, bad }, queue }), null);
  }
});

test('I3: however badly readmission goes, the rate stays at or above one request per second', () => {
  const b = new Brain({ ...DEFAULTS, sloMs: 500 });
  const e = { ...edge, rate: null as number | null }, q = { ...queue };
  let now = 0, d: ReturnType<Brain['step']> = null, ramped = false;
  const tick = (good: number, bad: number, shed: number, age: number) => {
    e.good += good; e.bad += bad; e.shed += shed; e.offered += good + bad + shed;
    e.latencySumMs += good * 50 + bad * 500; q.doneInTime += good; q.doneLate += bad; q.oldestAgeMs = age;
    d = b.step({ now: now += 250, edge: { ...e }, queue: { ...q } });
    e.rate = d?.rate ?? null;
  };
  tick(0, 0, 0, 0);
  for (let i = 0; i < 5; i++) tick(0, 40, 0, 3000);
  for (let i = 0; i < 20 && b.state !== 'RAMP'; i++) tick(3, 0, 40, 0);
  for (let i = 0; i < 200; i++) { ramped ||= b.state === 'RAMP'; tick(8, 2, 20, 0); assert.ok(d!.rate! >= 1, `${d!.rate}`); }
  assert.ok(ramped);
});
