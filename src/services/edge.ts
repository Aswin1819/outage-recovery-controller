// The front door. Every request passes one admission decision made by the active policy.
import pg from 'pg';
import { FLOWS, SLO, pgUrl, type Flow } from '../lib/config.ts';
import { request, serve } from '../lib/http.ts';
import type { EdgeFlowMetrics, EdgeMetrics } from '../lib/metrics.ts';
import { makePolicy, type Policy } from './policies.ts';

const catalogPort = Number(process.env.CATALOG_PORT);
const pool = new pg.Pool({ connectionString: pgUrl(process.env.PGDB!), max: 4 });
pool.on('error', () => {});

// Workers announce finished jobs; the edge wakes the caller that is waiting for that job.
const waiting = new Map<string, () => void>();
const listener = new pg.Client({ connectionString: pgUrl(process.env.PGDB!) });
listener.on('error', (e) => { console.error(`[edge] lost the job listener: ${e.message}`); process.exit(1); });
await listener.connect();
await listener.query('LISTEN job_done');
listener.on('notification', (n) => waiting.get(n.payload!)?.());

const perFlow = <T>(make: (f: Flow) => T) => Object.fromEntries(FLOWS.map((f) => [f, make(f)])) as Record<Flow, T>;
const metrics = perFlow<EdgeFlowMetrics>(() => ({ offered: 0, shed: 0, good: 0, bad: 0, latencySumMs: 0, inflight: 0, rate: null }));
let policies: Record<Flow, Policy> = perFlow((f) => makePolicy(process.env.POLICY ?? 'none', f));
let seq = 0;

async function read(path: string): Promise<boolean> {
  const r = await request('GET', catalogPort, path, { timeoutMs: SLO.read + 100 });
  return r.status === 200;
}

async function job(mustRun: boolean): Promise<boolean> {
  const r = await pool.query(
    `INSERT INTO jobs (deadline_at) VALUES (CASE WHEN $1 THEN NULL ELSE clock_timestamp() + $2 * interval '1 ms' END) RETURNING id`,
    [mustRun, SLO.job]);
  const id = String(r.rows[0].id);
  return new Promise((resolve) => {
    const finish = (ok: boolean) => { clearTimeout(t); waiting.delete(id); resolve(ok); };
    const t = setTimeout(() => finish(false), SLO.job);
    waiting.set(id, () => finish(true));
  });
}

await serve(Number(process.env.PORT), async (req, body) => {
  const url = req.url!;
  if (url === '/metrics') {
    for (const f of FLOWS) metrics[f].rate = policies[f].rate?.() ?? null;
    const m: EdgeMetrics = { seq: ++seq, ts: Date.now(), flows: metrics };
    return { body: m };
  }
  if (url === '/policy') { // lets an operator switch policy during an incident
    const { policy } = JSON.parse(body);
    policies = perFlow((f) => makePolicy(policy, f));
    return {};
  }
  if (url === '/control') {
    const c = JSON.parse(body);
    const p = policies[c.flow as Flow];
    return { status: p?.setRate?.(c.rate, c.leaseMs, c.epoch) ? 200 : 409 };
  }

  const flow: Flow = url.startsWith('/job') ? 'job' : 'read';
  const m = metrics[flow];
  const policy = policies[flow];
  m.offered++;
  if (!policy.admit(Date.now())) { m.shed++; return { status: 503 }; }
  m.inflight++;
  const start = Date.now();
  let ok = false;
  try { ok = flow === 'job' ? await job(url === '/job/must') : await read(url); } catch { /* counted as bad */ }
  const ms = Date.now() - start;
  ok &&= ms <= SLO[flow];
  m.inflight--;
  m.latencySumMs += ms;
  if (ok) m.good++; else m.bad++;
  policy.done(ok, ms, Date.now());
  return { status: ok ? 200 : 504 };
});
