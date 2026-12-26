// Job worker: takes the oldest job from a durable PostgreSQL queue. It never looks at whether
// anyone still wants the result unless told to drop expired work.
import pg from 'pg';
import { DB, pgUrl } from '../lib/config.ts';
import { serve } from '../lib/http.ts';
import { Leased } from '../lib/lease.ts';
import type { QueueMetrics } from '../lib/metrics.ts';

const pool = new pg.Pool({ connectionString: pgUrl(process.env.PGDB!), max: DB.jobConcurrency + 2 });
pool.on('error', () => {});
let seq = 0;
const counts = { doneInTime: 0, doneLate: 0, dropped: 0 };
const dropExpired = new Leased(false);
let alwaysDrop = process.env.DROP_EXPIRED === '1';

// A job claimed by a worker that died is put back. Only one worker process runs per lane.
await pool.query(`UPDATE jobs SET state = 'queued' WHERE state = 'running'`);

const CLAIM = `UPDATE jobs SET state = 'running' WHERE id = (
  SELECT id FROM jobs WHERE state = 'queued' ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
  RETURNING id, deadline_at`;
// Expired jobs are marked, not deleted, and jobs without a deadline are never touched.
export const EXPIRE = `UPDATE jobs SET state = 'expired', finished_at = clock_timestamp()
  WHERE state = 'queued' AND deadline_at IS NOT NULL AND deadline_at < clock_timestamp()`;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sweep() {
  for (;;) {
    if (alwaysDrop || dropExpired.get()) {
      counts.dropped += (await pool.query(EXPIRE).catch(() => ({ rowCount: 0 }))).rowCount ?? 0;
    }
    await pause(100);
  }
}

async function loop() {
  for (;;) {
    try {
      const job = (await pool.query({ name: 'claim', text: CLAIM })).rows[0];
      if (!job) { await pause(15); continue; }
      await pool.query('SELECT pg_sleep($1)', [DB.jobCostMs / 1000]);
      await pool.query(`WITH d AS (UPDATE jobs SET state = 'done', finished_at = clock_timestamp() WHERE id = $1)
        SELECT pg_notify('job_done', $1::text)`, [job.id]);
      if (!job.deadline_at || Date.now() <= job.deadline_at.getTime()) counts.doneInTime++; else counts.doneLate++;
    } catch { await pause(100); }
  }
}
for (let i = 0; i < DB.jobConcurrency; i++) void loop();
void sweep();

await serve(Number(process.env.PORT), async (req, body) => {
  if (req.url === '/control') {
    const c = JSON.parse(body);
    if (c.always !== undefined) { alwaysDrop = Boolean(c.always); return {}; }
    return { status: dropExpired.set(Boolean(c.dropExpired), c.leaseMs, c.epoch) ? 200 : 409 };
  }
  const q = (await pool.query(`SELECT count(*)::int AS depth,
    coalesce(extract(epoch FROM clock_timestamp() - min(created_at)) * 1000, 0)::float AS age
    FROM jobs WHERE state = 'queued'`)).rows[0];
  const m: QueueMetrics = {
    seq: ++seq, ts: Date.now(), flow: 'job', queueDepth: q.depth, oldestAgeMs: Math.max(0, q.age), ...counts,
  };
  return { body: m };
});
