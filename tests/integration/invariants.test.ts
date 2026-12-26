// Invariants that need the real controller process or the real read service.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';
import { ports } from '../../src/lib/config.ts';
import { request, serve } from '../../src/lib/http.ts';
import { startPostgres } from '../../src/harness/postgres.ts';
import { Stack } from '../../src/harness/stack.ts';

let stop: () => Promise<void>;
before(async () => { stop = await startPostgres(); });
after(async () => { await stop(); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a frozen edge gets no renewals, and no lease is longer than 2 s', { timeout: 30_000 }, async () => {
  const p = ports(8);
  let frozen = false, seq = 0;
  const flow = { offered: 0, shed: 0, good: 0, bad: 0, latencySumMs: 0, inflight: 0, rate: null as number | null };
  const sent: { leaseMs: number; rate: number | null }[] = [];
  const edge = await serve(p.edge, async (req, body) => {
    if (req.url === '/control') { const c = JSON.parse(body); if (c.flow === 'read') { sent.push(c); flow.rate = c.rate; } return {}; }
    if (!frozen) { seq++; flow.offered += 20; flow.bad += 20; flow.latencySumMs += 10_000; }
    // The clock stays right on purpose: only the repeated sequence number gives it away.
    return { body: { seq, ts: Date.now(), flows: { read: flow, job: { ...flow, offered: 0, bad: 0, latencySumMs: 0, rate: null } } } };
  });
  let late = 0, bseq = 0;
  const backends = await Promise.all([p.catalog, p.worker].map((port) => serve(port, async () => (
    { body: { seq: ++bseq, ts: Date.now(), flow: 'x', queueDepth: 9, oldestAgeMs: 3000, doneInTime: 0, doneLate: late += 5, dropped: 0 } }))));
  const child = spawn(process.execPath, ['src/controller/main.ts'], { stdio: 'inherit',
    env: { ...process.env, PORT: String(p.controller), EDGE_PORT: String(p.edge), CATALOG_PORT: String(p.catalog), WORKER_PORT: String(p.worker) } });
  try {
    for (let i = 0; i < 100 && sent.length < 3; i++) await sleep(100);
    assert.ok(sent.length >= 3, 'the controller never started limiting');
    for (const c of sent) assert.ok(c.leaseMs <= 2000, `lease of ${c.leaseMs} ms`);
    frozen = true;
    await sleep(700); // let a poll that was already on its way finish
    const before = sent.length;
    await sleep(1500);
    assert.equal(sent.length, before, 'the limit was renewed on frozen metrics');
  } finally {
    child.kill();
    for (const s of [edge, ...backends]) { s.close(); s.closeAllConnections(); }
  }
});

test('reads that can still be answered in time are not discarded', { timeout: 60_000 }, async () => {
  const s = new Stack(7);
  s.env = { POLICY: 'controller' };
  try {
    await s.createDatabase();
    s.start('catalog');
    await s.ready('catalog');
    assert.equal((await request('POST', s.p.catalog, '/control', { body: { dropExpired: true, leaseMs: 2000, epoch: 1 } })).status, 200);
    // Four rounds of ten connections: most of these wait in the queue, none past the deadline.
    const replies = await Promise.all(Array.from({ length: 40 }, (_, i) => request('GET', s.p.catalog, `/search/${i}`)));
    assert.equal(replies.filter((r) => r.status === 200).length, 40);
    assert.equal(JSON.parse((await request('GET', s.p.catalog, '/metrics')).body).dropped, 0);
  } finally { await s.stopAll(); }
});
