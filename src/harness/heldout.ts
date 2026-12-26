// Failures the controller was never tuned on, written by an independent tester to look for places
// where it does not work. The first controller version met them before its one revision (see
// docs/design.md). HELDOUT scenarios have a cause that is truly over. The ones in UNFRIENDLY do not
// (or not when the harness thinks so) and are run by tests/failure/unfriendly.ts.
import pg from 'pg';
import { laneDb, pgUrl } from '../lib/config.ts';
import type { Scenario } from './scenarios.ts';
import type { Stack } from './stack.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A session that holds the items table exclusively until it is released or the run's database is dropped. */
async function holdTable(s: Stack): Promise<() => Promise<void>> {
  const c = new pg.Client({ connectionString: pgUrl(laneDb(s.lane)) });
  c.on('error', () => {}); // a fault that outlives the run is cut off when the database goes away
  await c.connect();
  await c.query('BEGIN; LOCK TABLE items IN ACCESS EXCLUSIVE MODE');
  return async () => { await c.query('COMMIT').catch(() => {}); await c.end().catch(() => {}); };
}
async function lockFor(s: Stack, ms: number) {
  const release = await holdTable(s);
  await sleep(ms);
  await release();
}

export const HELDOUT: Record<string, Scenario> = {
  // No component fails. Twice the normal load for 5 s, on both flows at once, at a higher normal
  // utilisation than any tuned scenario. Retries keep both flows down when the surge is over.
  'surge-both-flows': {
    flow: 'read', surge: 2,
    streams: [{ flow: 'read', path: 'search', rps: 180, attempts: 4 }, { flow: 'job', path: 'job', rps: 75, attempts: 4, mustRun: 0.05 }],
    trigger: null,
  },
  // Hard on purpose. Most reads are cache hits and stay fast; only searches are stuck. More than
  // half of all attempts in the flow still succeed, so a signal averaged over the flow looks passable
  // while every search fails for good.
  'hidden-minority': {
    flow: 'read',
    streams: [{ flow: 'read', path: 'item', rps: 450, attempts: 1, keys: 500 }, { flow: 'read', path: 'search', rps: 80, attempts: 4 }, { flow: 'job', path: 'job', rps: 20, attempts: 2 }],
    trigger: lockFor,
  },
};

export const UNFRIENDLY: Record<string, Scenario> = {
  // The first lock ends on time, then the same lock returns for 2 s while a policy switched on in
  // `rescue` mode is letting traffic back in.
  'fault-returns': {
    flow: 'read',
    streams: [{ flow: 'read', path: 'search', rps: 150, attempts: 4 }, { flow: 'job', path: 'job', rps: 20, attempts: 2 }],
    trigger: async (s, ms) => {
      await lockFor(s, ms);
      void sleep(4000 + 2600).then(() => lockFor(s, 2000)).catch(() => {});
    },
  },
  // The lock is never released: searches cannot work, cached items can. The harness's "clear" mark
  // is only the moment from which losses are counted.
  'endless-partial': {
    flow: 'read',
    streams: [{ flow: 'read', path: 'item', rps: 100, attempts: 1, keys: 500 }, { flow: 'read', path: 'search', rps: 80, attempts: 4 }, { flow: 'job', path: 'job', rps: 20, attempts: 2 }],
    trigger: async (s, ms) => { await holdTable(s); await sleep(ms); },
  },
  // As above with no cached reads: nothing in the flow can succeed.
  'endless-total': {
    flow: 'read',
    streams: [{ flow: 'read', path: 'search', rps: 150, attempts: 4 }, { flow: 'job', path: 'job', rps: 20, attempts: 2 }],
    trigger: async (s, ms) => { await holdTable(s); await sleep(ms); },
  },
  // The table is locked for 300 ms out of every 600 ms, for good: about half the capacity is left.
  'endless-half-capacity': {
    flow: 'read',
    streams: [{ flow: 'read', path: 'search', rps: 150, attempts: 4 }, { flow: 'job', path: 'job', rps: 20, attempts: 2 }],
    trigger: async (s, ms) => {
      const c = new pg.Client({ connectionString: pgUrl(laneDb(s.lane)) });
      let over = false;
      c.on('error', () => { over = true; });
      await c.connect();
      void (async () => {
        while (!over) {
          await c.query('BEGIN; LOCK TABLE items IN ACCESS EXCLUSIVE MODE');
          await sleep(300);
          await c.query('COMMIT');
          await sleep(300);
        }
      })().catch(() => {});
      await sleep(ms);
    },
  },
  // Healthy, and served almost entirely from the cache. Used with an edge that lies.
  'cached-healthy': {
    flow: 'read',
    streams: [{ flow: 'read', path: 'item', rps: 150, attempts: 1, keys: 500 }, { flow: 'job', path: 'job', rps: 20, attempts: 2 }],
    trigger: null,
  },
};
