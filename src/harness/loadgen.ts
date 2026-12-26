// Open-loop load: arrivals follow a seeded Poisson schedule and never slow down when the system does.
// One "request" is what a user wanted; it may take several attempts. Useful work = requests that
// got an answer in time on any attempt.
import { writeFileSync } from 'node:fs';
import { SLO, type Flow } from '../lib/config.ts';
import { agent, request } from '../lib/http.ts';
import { rng } from '../lib/rng.ts';

export interface Stream { flow: Flow; path: 'search' | 'item' | 'job'; rps: number; attempts: number; keys?: number; mustRun?: number }
export interface LoadSpec {
  port: number; seed: number; durationMs: number; streams: Stream[]; out: string;
  /** From this moment, retries may be at most `ratio` of requests (null = unlimited retries). */
  retryBudget: { fromMs: number; ratio: number } | null;
  surge?: { fromMs: number; toMs: number; factor: number };
}
/** Counts per 250 ms of arrival time, per flow. */
export interface LoadResult { binMs: number; /** Sockets this machine could not provide. Any at all makes the run invalid. */ socketErrors: number; flows: Partial<Record<Flow, { offered: number[]; good: number[]; attempts: number[] }>> }

const BIN = 250;
const spec: LoadSpec = JSON.parse(process.env.LOAD_SPEC!);
const result: LoadResult = { binMs: BIN, socketErrors: 0, flows: {} };
const bins = Math.ceil(spec.durationMs / BIN);
for (const s of spec.streams) {
  result.flows[s.flow] = { offered: Array(bins).fill(0), good: Array(bins).fill(0), attempts: Array(bins + 40).fill(0) };
}
const start = Date.now();
console.log(start); // the harness times the fault from this moment
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const budget = new Map<Flow, number>();
function mayRetry(flow: Flow): boolean {
  if (!spec.retryBudget || Date.now() - start < spec.retryBudget.fromMs) return true;
  const have = budget.get(flow) ?? 0;
  if (have < 1) return false;
  budget.set(flow, have - 1);
  return true;
}

async function user(s: Stream, bin: number, key: number, must: boolean) {
  const f = result.flows[s.flow]!;
  f.offered[bin]!++;
  if (spec.retryBudget) budget.set(s.flow, Math.min(10, (budget.get(s.flow) ?? 0) + spec.retryBudget.ratio));
  const path = s.path === 'job' ? (must ? '/job/must' : '/job/normal') : `/${s.path}/${key}`;
  for (let attempt = 1; ; attempt++) {
    const sent = Date.now();
    const b = Math.floor((sent - start) / BIN);
    if (b < f.attempts.length) f.attempts[b]!++;
    const r = await request(s.path === 'job' ? 'POST' : 'GET', spec.port, path, { timeoutMs: SLO[s.flow] + 250 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOBUFS' || e.code === 'EADDRINUSE') result.socketErrors++;
      return null;
    });
    if (r?.status === 200) { f.good[bin]!++; return; }
    if (attempt >= s.attempts || !mayRetry(s.flow)) return;
    await sleep(50 * 2 ** (attempt - 1) * (0.5 + Math.random()));
  }
}

const inflight = new Set<Promise<void>>();
async function run(s: Stream, index: number) {
  // One generator per stream, otherwise timing decides which stream gets which number.
  const random = rng(spec.seed * 1000 + index);
  let at = 0;
  for (;;) {
    const surging = spec.surge && at >= spec.surge.fromMs && at < spec.surge.toMs;
    // Ease in over 1.5 s: a cold start at full rate can tip the system over before the fault does.
    const rps = s.rps * (surging ? spec.surge!.factor : 1) * Math.min(1, 0.2 + at / 1500);
    at += (-Math.log(1 - random()) / rps) * 1000;
    if (at >= spec.durationMs) return;
    const key = Math.floor(random() * (s.keys ?? 2000));
    const must = random() < (s.mustRun ?? 0);
    const wait = start + at - Date.now();
    if (wait > 1) await sleep(wait);
    const p = user(s, Math.floor(at / BIN), key, must).finally(() => inflight.delete(p));
    inflight.add(p);
  }
}
await Promise.all(spec.streams.map(run));
await Promise.race([Promise.all(inflight), sleep(8000)]);
writeFileSync(spec.out, JSON.stringify(result));
// Node on Windows can abort if it exits while many sockets are closing, so close them first.
agent.destroy();
setTimeout(() => process.exit(0), 200);
