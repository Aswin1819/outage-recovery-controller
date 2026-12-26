// Real processes and a real database. Shortened timings, so this is a check that the parts work
// together and that the invariants hold; the published measurements come from experiments/.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startPostgres } from '../../src/harness/postgres.ts';
import { runValid, type RunResult, type RunSpec } from '../../src/harness/run.ts';
import { Stack } from '../../src/harness/stack.ts';
import { request } from '../../src/lib/http.ts';

let stop: () => Promise<void>;
before(async () => { stop = await startPostgres(); });
after(async () => { await stop(); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const get = async (port: number) => JSON.parse((await request('GET', port, '/metrics')).body);

test('failures persist without help and end with the controller', { timeout: 300_000 }, async () => {
  const scale = { warmMs: 4000, faultMs: 5000, stuckMs: 3000, observeMs: 13_000 };
  const cases: Omit<RunSpec, 'lane'>[] = ['retry-storm', 'stale-queue'].flatMap((scenario) => ['none', 'controller'].map((policy) => ({ scenario, policy, mode: 'rescue' as const, seed: 7, scale })));
  const results: RunResult[] = await Promise.all(cases.map((c, lane) => runValid({ ...c, lane })));
  for (const r of results) {
    const label = `${r.spec.scenario}/${r.spec.policy}: ${JSON.stringify(r.verdict)}`;
    assert.equal(r.verdict.recovered, r.spec.policy === 'controller', label);
    assert.ok(r.verdict.healthyRatio > 0.95, label);
    assert.equal(r.lostMustRunJobs, 0, label);
  }
});

test('limits disappear when nobody renews them, and stale controllers are refused', { timeout: 60_000 }, async () => {
  const s = new Stack(5);
  s.env = { POLICY: 'controller' };
  try {
    await s.createDatabase();
    await s.startAll();
    const set = (rate: number, epoch: number) => request('POST', s.p.edge, '/control', { body: { flow: 'read', rate, leaseMs: 800, epoch } });
    assert.equal((await set(5, 10)).status, 200);
    assert.equal((await get(s.p.edge)).flows.read.rate, 5);
    assert.equal((await set(500, 9)).status, 409);
    assert.equal((await set(0, 11)).status, 409);
    await sleep(900);
    assert.equal((await get(s.p.edge)).flows.read.rate, null);
  } finally { await s.stopAll(); }
});

test('only expired jobs are discarded', { timeout: 60_000 }, async () => {
  const s = new Stack(6);
  s.env = { POLICY: 'controller' };
  try {
    await s.createDatabase();
    await s.db.query(`INSERT INTO jobs (created_at, deadline_at) SELECT clock_timestamp() - interval '1 min',
      CASE g % 3 WHEN 0 THEN NULL WHEN 1 THEN clock_timestamp() - interval '1 s' ELSE clock_timestamp() + interval '1 h' END
      FROM generate_series(1, 900) g`);
    s.env.JOB_COST_MS = '5';
    s.start('worker');
    await s.ready('worker');
    await request('POST', s.p.worker, '/control', { body: { dropExpired: true, leaseMs: 2000, epoch: 1 } });
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      await request('POST', s.p.worker, '/control', { body: { dropExpired: true, leaseMs: 2000, epoch: 1 } });
      if ((await get(s.p.worker)).queueDepth === 0) break;
    }
    await sleep(200);
    const rows = (await s.db.query(`SELECT state, deadline_at IS NULL AS must, deadline_at > created_at + interval '30 min' AS live, count(*)::int n
      FROM jobs GROUP BY 1, 2, 3`)).rows;
    const expired = rows.filter((r) => r.state === 'expired');
    assert.ok(expired.length === 1 && !expired[0].must && !expired[0].live && expired[0].n > 200, JSON.stringify(rows));
    assert.equal(rows.filter((r) => r.state === 'done' && (r.must || r.live)).reduce((n, r) => n + r.n, 0), 600);
  } finally { await s.stopAll(); }
});
