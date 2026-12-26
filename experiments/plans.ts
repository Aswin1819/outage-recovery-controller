// Every experiment as data. Run order is shuffled with a fixed seed, so slow drift in the machine
// cannot favour one policy.
import { rng } from '../src/lib/rng.ts';
import { HELDOUT } from '../src/harness/heldout.ts';
import type { RunSpec } from '../src/harness/run.ts';

type Plan = Omit<RunSpec, 'lane'>[];
export const FAILURES = ['retry-storm', 'cold-cache', 'stale-queue'];

/** Values tried for each tunable policy, on seeds that the final comparison never uses. */
export const SWEEP: Record<string, string[]> = {
  'retry-budget': ['0.05', '0.1', '0.2'],
  'static-concurrency': ['30', '60', '100'],
  'static-rate': ['50', '100', '200'],
  breaker: ['1000', '3000', '6000'],
  'overload-control': ['0.3', '0.5', '0.7'],
  controller: ['1.2', '1.35', '1.6'], // growth per step while readmitting
};
/** Not tunable. */
export const FIXED = ['none', 'restart', 'restart-services', 'drop-expired'];
/** The controller with one part removed, to show what each part is worth. */
export const ABLATIONS = ['controller-no-purge', 'controller-no-ramp'];

function cross(scenarios: string[], policies: string[], modes: RunSpec['mode'][], seeds: number[]): Plan {
  return scenarios.flatMap((scenario) => policies.flatMap((policy) => modes.flatMap((mode) => seeds.map((seed) => ({ scenario, policy, mode, seed })))));
}

export function shuffled(plan: Plan): Plan {
  const r = rng(2026), out = [...plan];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
}

export const tuning = () => shuffled(cross(FAILURES,
  Object.entries(SWEEP).flatMap(([p, vs]) => vs.map((v) => `${p}:${v}`)), ['rescue'], [901, 902]));

export function comparison(tuned: string[]): Plan {
  const seeds = [1, 2, 3, 4, 5], fewer = seeds.slice(0, 3);
  const all = [...FIXED, ...tuned];
  return shuffled([
    ...cross(FAILURES, [...all, ...ABLATIONS], ['rescue'], seeds),
    ...cross(FAILURES, all, ['prevent'], fewer),
    ...cross(['busy', 'short-surge'], all, ['prevent'], fewer),
    ...cross(['lock-no-retries'], ['none'], ['prevent'], seeds),
  ]);
}

/** Failures written by someone else after the controller was fixed. */
export const heldout = (tuned: string[]) => shuffled(cross(Object.keys(HELDOUT), [...FIXED, ...tuned], ['rescue'], [1, 2, 3]));

/** "Not recovered" within 20 s could mean "slow". Watch the ones that failed for 90 s. */
export const long = (tuned: string[]) => shuffled(cross(FAILURES,
  ['none', ...tuned.filter((t) => !/^(controller|overload-control)/.test(t))], ['rescue'], [1])).map((s) => ({ ...s, scale: { observeMs: 90_000 } }));
