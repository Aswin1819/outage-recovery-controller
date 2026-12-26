import pg from 'pg';
import { laneDb, pgUrl, type Flow } from '../lib/config.ts';
import { HELDOUT } from './heldout.ts';
import type { Stream } from './loadgen.ts';
import type { Stack } from './stack.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Scenario {
  /** The flow whose recovery is judged. The other flow shows collateral damage. */
  flow: Flow;
  streams: Stream[];
  /** Injects a real fault and resolves once it is fully gone. Null: nothing breaks. */
  trigger: ((s: Stack, ms: number) => Promise<void>) | null;
  surge?: number;
}

async function lockTable(s: Stack, ms: number) {
  const c = new pg.Client({ connectionString: pgUrl(laneDb(s.lane)) });
  await c.connect();
  await c.query('BEGIN; LOCK TABLE items IN ACCESS EXCLUSIVE MODE');
  await sleep(ms);
  await c.query('COMMIT');
  await c.end();
}

export const SCENARIOS: Record<string, Scenario> = {
  // A schema change holds an exclusive table lock. Callers retry; after the lock is released the
  // retries alone exceed what the database can serve.
  'retry-storm': {
    flow: 'read',
    streams: [{ flow: 'read', path: 'search', rps: 150, attempts: 4 }, { flow: 'job', path: 'job', rps: 20, attempts: 2 }],
    trigger: lockTable,
  },
  // The cache process dies and comes back empty. Queries take longer than callers wait, late
  // results are thrown away, so the cache never refills.
  'cold-cache': {
    flow: 'read',
    streams: [{ flow: 'read', path: 'item', rps: 450, attempts: 1, keys: 1500 }, { flow: 'job', path: 'job', rps: 20, attempts: 2 }],
    trigger: async (s, ms) => {
      await s.kill('cache');
      await sleep(ms);
      s.start('cache');
      await s.ready('cache');
    },
  },
  // The worker is down for a while. When it returns, the oldest jobs are already too late, and
  // callers resubmit, so it only ever works on jobs nobody is waiting for.
  'stale-queue': {
    flow: 'job',
    streams: [{ flow: 'job', path: 'job', rps: 60, attempts: 4, mustRun: 0.05 }, { flow: 'read', path: 'item', rps: 80, attempts: 2, keys: 500 }],
    trigger: async (s, ms) => {
      await s.kill('worker');
      await sleep(ms);
      s.start('worker');
      await s.ready('worker');
    },
  },
  // Control: the same lock, but callers never retry. If this one also stayed down, retries would not
  // be the cause of the first failure.
  'lock-no-retries': {
    flow: 'read',
    streams: [{ flow: 'read', path: 'search', rps: 150, attempts: 1 }, { flow: 'job', path: 'job', rps: 20, attempts: 1 }],
    trigger: lockTable,
  },
  // Controls: nothing is broken, so the right action is none.
  'busy': {
    flow: 'read',
    streams: [{ flow: 'read', path: 'search', rps: 185, attempts: 4 }, { flow: 'job', path: 'job', rps: 80, attempts: 4, mustRun: 0.05 }],
    trigger: null,
  },
  'short-surge': {
    flow: 'read', surge: 1.8,
    streams: [{ flow: 'read', path: 'search', rps: 130, attempts: 4 }, { flow: 'job', path: 'job', rps: 20, attempts: 2 }],
    trigger: null,
  },
  ...HELDOUT,
};
