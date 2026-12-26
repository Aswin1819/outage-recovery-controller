import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { judge } from '../../src/harness/judge.ts';
import { Leased } from '../../src/lib/lease.ts';
import { Breaker, makePolicy, TokenBucket } from '../../src/services/policies.ts';

test('a lease that is not renewed falls back to its idle value', () => {
  const l = new Leased<number | null>(null);
  assert.ok(l.set(10, 2000, 1, 0));
  assert.equal(l.get(1999), 10);
  assert.equal(l.get(2000), null);
});

test('an older controller cannot overrule a newer one', () => {
  const l = new Leased<number | null>(null);
  l.set(10, 2000, 5, 0);
  assert.equal(l.set(99, 2000, 4, 1), false);
  assert.equal(l.get(2), 10);
});

test('leases must be finite and short', () => {
  const l = new Leased<number | null>(null);
  for (const ms of [NaN, Infinity, 0, -1, 60_000]) assert.equal(l.set(1, ms, 1, 0), false);
});

test('the edge refuses a rate that would stop all traffic', () => {
  const p = makePolicy('controller', 'read');
  for (const r of [0, 0.5, -1, NaN, Infinity]) assert.equal(p.setRate!(r, 1000, 1), false);
  assert.equal(p.setRate!(10, 1000, 1), true);
});

test('token bucket admits close to its rate', () => {
  const b = new TokenBucket();
  let n = 0;
  for (let t = 1; t <= 10_000; t++) if (b.take(50, t)) n++;
  assert.ok(n >= 495 && n <= 510, `${n}`);
});

test('breaker opens on errors, tries again, and closes on success', () => {
  const b = new Breaker(1000, 3);
  for (let i = 0; i < 20; i++) { assert.ok(b.admit(i)); b.done(false, 1, i); }
  assert.equal(b.admit(500), false);
  for (let i = 0; i < 3; i++) assert.ok(b.admit(1100));
  assert.equal(b.admit(1100), false);
  for (let i = 0; i < 3; i++) b.done(true, 1, 1110);
  assert.ok(b.admit(1120));
});

const load = (good: number[]) => ({ binMs: 250, socketErrors: 0, flows: { read: { offered: good.map(() => 10), good, attempts: [] } } });
const fill = (n: number, v: number) => Array<number>(n).fill(v);
const marks = { faultMs: 5000, clearMs: 10_000, engageMs: 0, endMs: 30_000 };

test('judge: never recovering is reported as such', () => {
  const v = judge(load([...fill(20, 10), ...fill(100, 0)]), 'read', marks);
  assert.equal(v.recovered, false);
  assert.equal(v.recoverMs, null);
  assert.equal(v.lost, 1000);
});
test('judge: recovery time counts from the end of the fault', () => {
  const v = judge(load([...fill(20, 10), ...fill(28, 0), ...fill(72, 10)]), 'read', marks);
  assert.equal(v.recoverMs, 2000);
  assert.equal(v.relapses, 0);
});
test('judge: falling back counts as a relapse', () => {
  const v = judge(load([...fill(40, 10), ...fill(20, 10), ...fill(8, 0), ...fill(52, 10)]), 'read', marks);
  assert.equal(v.relapses, 1);
});

test('the controller is not told the cause', () => {
  const names = ['retry-storm', 'cold-cache', 'stale-queue', 'scenario', 'trigger', 'seed'];
  for (const f of readdirSync('src/controller')) {
    const code = readFileSync(`src/controller/${f}`, 'utf8');
    for (const n of names) assert.ok(!code.includes(n), `${f} mentions ${n}`);
    assert.ok(!code.includes('harness/'), `${f} imports the harness`);
  }
});
