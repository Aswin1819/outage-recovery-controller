import { SLO, type Flow } from '../lib/config.ts';
import type { LoadResult } from './loadgen.ts';

export interface Verdict {
  healthyRatio: number;        // share answered in time before the fault
  recovered: boolean;
  recoverMs: number | null;    // from the moment help was available to lasting recovery
  relapses: number;            // times it fell back below half after recovering
  lost: number;                // requests not answered in time, from fault clear (or engagement) to end
  offered: number;             // requests in that same period
  lostDuringFault: number;
  tailRatio: number;           // share answered in time over the last 5 s
  otherFlowRatio: number;      // same share for the flow that was not broken, after the fault cleared
}

export const RECOVERED = 0.95, FAILED = 0.5;

/** All from what callers saw. The controller's own opinion is never used to judge it. */
export function judge(load: LoadResult, flow: Flow, m: { faultMs: number; clearMs: number; engageMs: number; endMs: number }): Verdict {
  const bin = (ms: number) => Math.floor(ms / load.binMs);
  const f = load.flows[flow]!;
  const sum = (a: number[], from: number, to: number) => a.slice(from, to).reduce((x, y) => x + y, 0);
  const ratio = (g: { offered: number[]; good: number[] }, from: number, to: number) => {
    const o = sum(g.offered, from, to);
    return o === 0 ? 1 : sum(g.good, from, to) / o;
  };
  const end = bin(m.endMs), from = bin(Math.max(m.clearMs, m.engageMs)), second = Math.round(1000 / load.binMs);

  // Recovered = the first moment after which 3 s in a row are at least 95% good.
  const window = 3 * second;
  let at: number | null = null;
  for (let i = from; i + window <= end; i++) {
    if (ratio(f, i, i + window) >= RECOVERED && ratio(f, i, i + second) >= RECOVERED) { at = i; break; }
  }
  let relapses = 0, down = false;
  if (at !== null) {
    for (let i = at + window; i + second <= end; i++) {
      const r = ratio(f, i, i + second);
      if (!down && r < FAILED) { relapses++; down = true; } else if (r >= RECOVERED) down = false;
    }
  }
  const tail = ratio(f, end - 5 * second, end);
  const other = Object.entries(load.flows).find(([k]) => k !== flow)?.[1];
  const offered = sum(f.offered, from, end);
  return {
    // Requests that arrive just before the fault are still in progress when it hits, so leave them out.
    healthyRatio: ratio(f, second, bin(m.faultMs - SLO[flow])),
    recovered: at !== null && tail >= RECOVERED,
    recoverMs: at !== null && tail >= RECOVERED ? (at - from) * load.binMs : null,
    relapses, offered, lost: offered - sum(f.good, from, end),
    lostDuringFault: sum(f.offered, bin(m.faultMs), bin(m.clearMs)) - sum(f.good, bin(m.faultMs), bin(m.clearMs)),
    tailRatio: tail, otherFlowRatio: other ? ratio(other, from, end) : 1,
  };
}
