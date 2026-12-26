// node src/harness/cli.ts demo
// node src/harness/cli.ts <scenario> <policy> <rescue|prevent> [seed]   (commas for several)
import { startPostgres } from './postgres.ts';
import { runValid, save, type RunResult, type RunSpec } from './run.ts';
import { SCENARIOS } from './scenarios.ts';

const [a = 'demo', b, c = 'rescue', d = '1'] = process.argv.slice(2);
const demo = a === 'demo';
let plan: Omit<RunSpec, 'lane'>[];
if (demo) {
  const scale = { warmMs: 4000, faultMs: 5000, stuckMs: 4000, observeMs: 15_000 };
  plan = ['retry-storm', 'cold-cache', 'stale-queue'].flatMap((scenario) =>
    ['none', 'controller'].map((policy) => ({ scenario, policy, mode: 'rescue' as const, seed: 1, scale })));
  console.log('Three failures, each with and without the controller. About two minutes.');
  console.log('One character per half second = share of requests answered in time. F: fault present. ^: controller switched on.');
} else {
  plan = a.split(',').flatMap((scenario) => b!.split(',').flatMap((policy) => d.split(',').map((seed) => ({ scenario, policy, mode: c as 'rescue', seed: Number(seed) }))));
}

const percent = (x: number) => `${(x * 100).toFixed(0)}%`;

function describe(r: RunResult): string {
  const v = r.verdict;
  return `${r.spec.scenario} | ${r.spec.mode} | ${r.spec.policy} | seed ${r.spec.seed}: healthy ${percent(v.healthyRatio)}, ` +
    `${v.recovered ? `recovered in ${(v.recoverMs! / 1000).toFixed(2)} s` : 'NOT recovered'}, lost ${v.lost}/${v.offered}, ` +
    `last 5 s ${percent(v.tailRatio)}, relapses ${v.relapses}, other flow ${percent(v.otherFlowRatio)}` +
    `${r.restarts ? `, restarts ${r.restarts}` : ''}${r.lostMustRunJobs ? `, WRONGLY DROPPED ${r.lostMustRunJobs}` : ''}`;
}

function timeline(r: RunResult): string {
  const f = r.load.flows[SCENARIOS[r.spec.scenario]!.flow]!, step = 500 / r.load.binMs;
  let bars = '', notes = '';
  for (let i = 0; i + step <= f.offered.length; i += step) {
    const sum = (x: number[]) => x.slice(i, i + step).reduce((p, q) => p + q, 0), t = i * r.load.binMs;
    bars += '▁▂▃▄▅▆▇█'[Math.min(7, Math.floor((sum(f.good) / Math.max(1, sum(f.offered))) * 7.99))];
    const engaged = r.spec.policy !== 'none' && t <= r.marks.engageMs && t + 500 > r.marks.engageMs;
    notes += t >= r.marks.faultMs && t < r.marks.clearMs ? 'F' : engaged ? '^' : ' ';
  }
  return `${bars}\n${notes.trimEnd()}`;
}

const stop = await startPostgres();
const lanes = Math.min(Number(process.env.LANES ?? 3), plan.length);
let next = 0, failed = 0;
await Promise.all(Array.from({ length: lanes }, async (_, lane) => {
  for (let spec = plan[next++]; spec; spec = plan[next++]) {
    try {
      const r = await runValid({ ...spec, lane }, (why) => console.error(`repeating an invalid run of ${spec!.scenario}: ${why}`));
      save('.data/one', r);
      console.log(`\n${describe(r)}\n${timeline(r)}`);
    } catch (e) { failed++; console.error(`${spec.scenario}/${spec.policy}: ${(e as Error).stack}`); }
  }
}));
await stop();
process.exit(failed ? 1 : 0);
