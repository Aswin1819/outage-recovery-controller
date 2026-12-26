// Read service: optional cache in front of PostgreSQL, with a first-in-first-out queue for a fixed
// number of database connections. When a caller's deadline passes, the service answers 504, but the
// queued query still runs and its result is thrown away. That is common in real services and is
// what lets overload feed itself.
import pg from 'pg';
import { DB, SLO, pgUrl } from '../lib/config.ts';
import { request, serve } from '../lib/http.ts';
import { Leased } from '../lib/lease.ts';
import type { QueueMetrics } from '../lib/metrics.ts';

const cachePort = Number(process.env.CACHE_PORT);
const pool = new pg.Pool({ connectionString: pgUrl(process.env.PGDB!), max: DB.readConcurrency });
pool.on('error', () => {});
// Open every connection before serving, so capacity is constant from the first request.
await Promise.all((await Promise.all(Array.from({ length: DB.readConcurrency }, () => pool.connect()))).map((c) => c.release()));

interface Work { key: number; enqueued: number; deadline: number; resolve: (v: string | null) => void }
const queue: Work[] = [];
let running = 0;
let seq = 0;
const counts = { doneInTime: 0, doneLate: 0, dropped: 0 };
const dropExpired = new Leased(process.env.DROP_EXPIRED === '1');
let alwaysDrop = process.env.DROP_EXPIRED === '1';

function pump() {
  while (running < DB.readConcurrency && queue.length > 0) {
    const work = queue.shift()!;
    // Only work whose caller has already given up may be discarded.
    if ((alwaysDrop || dropExpired.get()) && Date.now() > work.deadline) {
      counts.dropped++;
      work.resolve(null);
      continue;
    }
    running++;
    pool.query('SELECT body FROM items, pg_sleep($2) WHERE id = $1', [work.key, DB.readCostMs / 1000])
      .then((r) => work.resolve(r.rows[0]?.body ?? ''), () => work.resolve(null))
      .finally(() => {
        running--;
        if (Date.now() <= work.deadline) counts.doneInTime++; else counts.doneLate++;
        pump();
      });
  }
}

const fromDatabase = (key: number, deadline: number) => new Promise<string | null>((resolve) => {
  queue.push({ key, enqueued: Date.now(), deadline, resolve });
  pump();
});

const TIMED_OUT = Symbol('timeout');

await serve(Number(process.env.PORT), async (req, body) => {
  const url = req.url!;
  if (url === '/metrics') {
    const m: QueueMetrics = {
      seq: ++seq, ts: Date.now(), flow: 'read', queueDepth: queue.length,
      oldestAgeMs: queue.length ? Date.now() - queue[0]!.enqueued : 0, ...counts,
    };
    return { body: m };
  }
  if (url === '/control') {
    const c = JSON.parse(body);
    if (c.always !== undefined) { alwaysDrop = Boolean(c.always); return {}; }
    const ok = dropExpired.set(Boolean(c.dropExpired), c.leaseMs, c.epoch);
    if (ok) pump();
    return { status: ok ? 200 : 409 };
  }

  const [, kind, id] = url.split('/');
  const key = Number(id);
  const deadline = Date.now() + SLO.read;
  let timer: NodeJS.Timeout;
  const timeout = new Promise<typeof TIMED_OUT>((r) => { timer = setTimeout(() => r(TIMED_OUT), SLO.read); });
  const work = (async () => {
    if (kind === 'item') {
      const hit = await request('GET', cachePort, `/${key}`, { timeoutMs: 100 }).catch(() => null);
      if (hit?.status === 200) return hit.body;
    }
    return fromDatabase(key, deadline);
  })();
  const result = await Promise.race([work, timeout]);
  clearTimeout(timer!);
  if (result === TIMED_OUT || result === null) return { status: 504 };
  if (kind === 'item' && !result.startsWith('{')) {
    request('PUT', cachePort, `/${key}`, { body: result, timeoutMs: 200 }).catch(() => {});
  }
  return { body: { value: result } };
});
