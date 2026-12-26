// Measurements, not pass/fail tests: faults that never end or come back, a slow small system, and an
// edge that lies about a cached flow. Needs the services and PostgreSQL.
// OBSERVE_MS watches for longer than the usual 20 s. Any normal scenario name works too.
//   LANES=3 node tests/failure/unfriendly.ts <case,..> <policy,..> [seed,..]
//   npm run unfriendly     the published cases: saved in results/, and finished runs are not repeated
import { UNFRIENDLY_CASES, UNFRIENDLY_POLICIES } from '../../experiments/plans.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { UNFRIENDLY } from '../../src/harness/heldout.ts';
import { startPostgres } from '../../src/harness/postgres.ts';
import { fileName, runValid, save, type RunSpec } from '../../src/harness/run.ts';
import { SCENARIOS } from '../../src/harness/scenarios.ts';

Object.assign(SCENARIOS, UNFRIENDLY);
// A flow of few, slow requests: 3 connections x 400 ms = 7.5 per second of capacity.
SCENARIOS['small-slow'] = {
  ...SCENARIOS['retry-storm']!,
  streams: [{ flow: 'read', path: 'search', rps: 3, attempts: 4 }, { flow: 'job', path: 'job', rps: 20, attempts: 2 }],
};
const extra: Record<string, Partial<RunSpec>> = {
  'cached-healthy': { mode: 'prevent', sabotage: { kind: 'metrics', mode: 'edge-lies' } },
  'small-slow': { env: { READ_CONCURRENCY: '3', READ_COST_MS: '400' } },
};
const publish = process.argv[2] === 'publish';
const [cases = UNFRIENDLY_CASES.join(), policies = UNFRIENDLY_POLICIES.join(), seeds = '1,2,3'] = process.argv.slice(publish ? 3 : 2);
const plan = cases.split(',').flatMap((scenario) => policies.split(',').flatMap((policy) => seeds.split(',').map((seed) => (
  { scenario, policy, seed: Number(seed), mode: 'rescue' as const, 
  ...(process.env.OBSERVE_MS ? { scale: { observeMs: Number(process.env.OBSERVE_MS) } } : {}), ...extra[scenario] }))));

const dir = publish ? join('results', 'raw', 'unfriendly') : join('.data', 'one');
if (publish) plan.splice(0, plan.length, ...plan.filter((s) => !existsSync(join(dir, fileName(s)))));
const stop = await startPostgres();
await Promise.all(Array.from({ length: Number(process.env.LANES ?? 3) }, async (_, lane) => {
  for (let spec = plan.shift(); spec; spec = plan.shift()) {
    try {
      const r = await runValid({ ...spec, lane }, (why) => console.error(`repeating ${spec!.scenario}: ${why}`)), v = r.verdict;
      save(dir, r);
      const second = 1000 / r.load.binMs, f = r.load.flows.read!;
      const shares = Array.from({ length: Math.floor(f.offered.length / second) }, (_, i) => {
        const sum = (x: number[]) => x.slice(i * second, (i + 1) * second).reduce((a, b) => a + b, 0);
        return Math.round((100 * sum(f.good)) / Math.max(1, sum(f.offered)));
      });
      console.log(`${spec.scenario} | ${spec.policy} | seed ${spec.seed}: ${v.recovered ? `recovered ${v.recoverMs} ms` : 'NOT recovered'}, `
        + `answered ${v.offered - v.lost}/${v.offered} (${((100 * (v.offered - v.lost)) / v.offered).toFixed(1)}%), healthy ${(100 * v.healthyRatio).toFixed(0)}%, `
        + `relapses ${v.relapses}, other flow ${(100 * v.otherFlowRatio).toFixed(0)}%\n  per second: ${shares.join(' ')}`);
    } catch (e) { console.error(`${spec.scenario}/${spec.policy}/${spec.seed}: ${(e as Error).message}`); }
  }
}));
await stop();
process.exit(0);
