// node experiments/analyse.ts : reads results/raw, writes results/tuned.json and results/summary.json
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunResult } from '../src/harness/run.ts';
import { FAILURES, SWEEP } from './plans.ts';

const load = (stage: string): RunResult[] => {
  const dir = join('results', 'raw', stage);
  return existsSync(dir) ? readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))) : [];
};
export const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b), i = (s.length - 1) * q, lo = Math.floor(i);
  return s.length ? s[lo]! + (s[Math.ceil(i)]! - s[lo]!) * (i - lo) : NaN;
};

export function summarise(runs: RunResult[]) {
  const v = runs.map((r) => r.verdict);
  const times = v.filter((x) => x.recovered).map((x) => x.recoverMs! / 1000);
  const lost = v.map((x) => (100 * x.lost) / x.offered);
  const spread = (xs: number[]) => xs.length ? { median: quantile(xs, 0.5), min: Math.min(...xs), max: Math.max(...xs) } : null;
  return {
    runs: v.length, recovered: times.length, recoverSeconds: spread(times), lostPercent: spread(lost), lostRequests: spread(v.map((x) => x.lost)),
    lostInclFault: spread(v.map((x) => x.lost + x.lostDuringFault)), relapses: v.reduce((n, x) => n + x.relapses, 0),
    otherFlowPercent: spread(v.map((x) => 100 * x.otherFlowRatio)), restarts: runs.reduce((n, r) => n + r.restarts, 0),
    interventions: runs.reduce((n, r) => n + r.controllerLog.filter((e) => (e as { from: string; to: string }).from === 'WATCH' && (e as { to: string }).to === 'DRAIN').length, 0),
    wronglyDroppedJobs: runs.reduce((n, r) => n + r.lostMustRunJobs, 0),
    tailPercent: spread(v.map((x) => 100 * x.tailRatio)),
  };
}

function group(runs: RunResult[]) {
  const by = new Map<string, RunResult[]>();
  for (const r of runs) {
    const k = `${r.spec.scenario}|${r.spec.mode}|${r.spec.policy}`;
    by.set(k, [...(by.get(k) ?? []), r]);
  }
  return Object.fromEntries([...by].sort().map(([k, rs]) => [k, summarise(rs)]));
}

if (import.meta.main) {
  const tuning = load('tune');
  if (tuning.length) {
    // Best value = most recoveries over all scenarios, then least work lost.
    const table = Object.entries(SWEEP).flatMap(([p, values]) => values.map((x) => {
      const rs = tuning.filter((r) => r.spec.policy === `${p}:${x}` && FAILURES.includes(r.spec.scenario));
      return { policy: p, value: x, runs: rs.length, recovered: rs.filter((r) => r.verdict.recovered).length,
        meanLostPercent: rs.reduce((n, r) => n + (100 * r.verdict.lost) / r.verdict.offered, 0) / rs.length };
    }));
    const chosen = Object.keys(SWEEP).map((p) => {
      const best = table.filter((t) => t.policy === p).sort((a, b) => b.recovered - a.recovered || a.meanLostPercent - b.meanLostPercent)[0]!;
      return `${p}:${best.value}`;
    });
    writeFileSync('results/tuned.json', JSON.stringify({ chosen, table, detail: group(tuning) }, null, 1));
    console.table(table); console.log('chosen', chosen);
  }
  const cmp = load('compare');
  if (cmp.length) {
    const s = group(cmp);
    writeFileSync('results/summary.json', JSON.stringify(s, null, 1));
    console.table(Object.entries(s).map(([k, x]) => ({ k, ok: `${x.recovered}/${x.runs}`, sec: x.recoverSeconds?.median.toFixed(2), worst: x.recoverSeconds?.max.toFixed(2),
      'lost%': x.lostPercent?.median.toFixed(1), relapse: x.relapses, acted: x.interventions, wrong: x.wronglyDroppedJobs })));
  }
}
