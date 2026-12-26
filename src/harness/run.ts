// Runs one experiment on one lane and writes one JSON file.
import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
import { freemem } from 'node:os';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EdgeMetrics } from '../lib/metrics.ts';
import { request } from '../lib/http.ts';
import type { LoadResult, LoadSpec } from './loadgen.ts';
import { SCENARIOS } from './scenarios.ts';
import { Stack } from './stack.ts';
import { judge, type Verdict } from './judge.ts';
import { lyingProxy, type LieMode } from './liar.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RunSpec {
  scenario: string;
  /** For example `none`, `retry-budget:0.1`, `static-concurrency:40`, `restart`, `controller`. */
  policy: string;
  /** `prevent`: active from the start. `rescue`: switched on only once the system is stuck. */
  mode: 'prevent' | 'rescue';
  seed: number;
  lane: number;
  scale?: { warmMs?: number; faultMs?: number; stuckMs?: number; observeMs?: number };
  env?: Record<string, string>;
  /** Breaks the controller itself, or what it is allowed to see. */
  sabotage?: { kind: 'kill'; afterMs: number; restartAfterMs?: number } | { kind: 'metrics'; mode: LieMode };
}
export interface RunResult {
  spec: RunSpec; startedAt: string;
  marks: { faultMs: number; clearMs: number; engageMs: number; endMs: number };
  verdict: Verdict; load: LoadResult; controllerLog: unknown[]; restarts: number; controllerDied: boolean;
  jobs: Record<string, number>; lostMustRunJobs: number;
  /** After the controller was killed: how long until the edge had no limit left. */
  limitGoneMs: number | null;
  /** State of the laptop during the run: lowest free memory, and the longest the harness itself was held up. */
  machine: { minFreeMB: number; maxStallMs: number };
}
const MAX_STALL_MS = 250; // half of the shortest deadline

export class UnhealthyStart extends Error {}

export async function runOne(spec: RunSpec): Promise<RunResult> {
  const sc = SCENARIOS[spec.scenario];
  if (!sc) throw new Error(`unknown scenario ${spec.scenario}`);
  const { warmMs = 6000, faultMs = 5000, stuckMs = 4000, observeMs = 20_000 } = spec.scale ?? {};
  const [name, arg] = spec.policy.split(':');
  // `overload-control` is the strongest standard answer: adaptive concurrency at the edge and
  // expired work dropped at every queue, both decided locally with no central controller.
  const drops = name === 'drop-expired' || name === 'overload-control';
  const edgePolicy = ['none', 'retry-budget', 'restart', 'restart-services', 'drop-expired'].includes(name!) ? 'none'
    : name!.startsWith('controller') ? 'controller' : name === 'overload-control' ? `adaptive:${arg}` : spec.policy;
  const rescue = spec.mode === 'rescue';
  const stack = new Stack(spec.lane);
  const controllerLog: unknown[] = [];
  let restarts = 0, stop = false, limitGoneMs: number | null = null;
  const liars: Server[] = [];
  stack.onOutput = (part, text) => {
    if (part !== 'controller') return;
    for (const line of text.split('\n')) if (line.startsWith('{')) try { controllerLog.push(JSON.parse(line)); } catch { /* split line */ }
  };
  stack.env = { ...spec.env, POLICY: rescue && edgePolicy !== 'controller' ? 'none' : edgePolicy, DROP_EXPIRED: drops && !rescue ? '1' : '0' };
  if (name === 'controller' && arg) stack.env.CONTROLLER_SETTINGS = JSON.stringify({ growFast: Number(arg) });
  if (name === 'controller-no-purge') stack.env.CONTROLLER_SETTINGS = JSON.stringify({ purge: false });
  if (name === 'controller-no-ramp') stack.env.CONTROLLER_SETTINGS = JSON.stringify({ ramp: false });
  const machine = { minFreeMB: Infinity, maxStallMs: 0 };
  let lastBeat = performance.now();
  const beat = setInterval(() => {
    const now = performance.now();
    machine.maxStallMs = Math.max(machine.maxStallMs, Math.round(now - lastBeat - 100));
    machine.minFreeMB = Math.min(machine.minFreeMB, Math.round(freemem() / 2 ** 20));
    lastBeat = now;
  }, 100);
  const out = join('.data', `load-${spec.lane}.json`);
  mkdirSync('.data', { recursive: true });
  rmSync(out, { force: true });
  try {
    await stack.createDatabase();
    await stack.startAll();
    // Fill the cache before traffic starts, so every run begins healthy.
    for (const s of sc.streams.filter((x) => x.path === 'item')) {
      const keys = Array.from({ length: s.keys! }, (_, i) => i);
      while (keys.length) await Promise.all(keys.splice(0, 100).map((k) => request('PUT', stack.p.cache, `/${k}`, { body: `item ${k}` })));
    }

    const clear = warmMs + faultMs, engageAt = rescue ? clear + stuckMs : 0, end = clear + stuckMs + observeMs;
    const load: LoadSpec = {
      port: stack.p.edge, seed: spec.seed, durationMs: end, streams: sc.streams, out,
      retryBudget: name === 'retry-budget' ? { fromMs: engageAt, ratio: Number(arg) } : null,
      ...(sc.surge ? { surge: { fromMs: warmMs, toMs: clear, factor: sc.surge } } : {}),
    };
    const gen = spawn(process.execPath, ['--max-old-space-size=384', join(dirname(fileURLToPath(import.meta.url)), 'loadgen.ts')],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LOAD_SPEC: JSON.stringify(load) } });
    let complaint = '';
    gen.stderr!.on('data', (d) => { complaint += d; });
    const genDone = new Promise<void>((res, rej) => gen.once('exit', (c, sig) => (c === 0 ? res() : rej(new Error(`load generator failed (${sig ?? c}): ${complaint.split('\n').find((l) => /Error/.test(l)) ?? ''}`)))));
    genDone.catch(() => {}); // reported where it is awaited
    const t0 = await Promise.race([
      new Promise<number>((r) => gen.stdout!.once('data', (d) => r(Number(String(d))))),
      genDone.then(() => 0),
    ]);
    const until = (ms: number) => sleep(Math.max(0, t0 + ms - Date.now()));

    const invalid = (e: Error) => { if (!stop) stack.crashes.push(e.message); };
    const engage = async () => {
      if (name!.startsWith('controller')) {
        if (spec.sabotage?.kind === 'metrics') {
          liars.push(await lyingProxy(stack.p.edge, stack.p.edge + 5, spec.sabotage.mode));
          stack.env.CONTROLLER_EDGE_PORT = String(stack.p.edge + 5);
        }
        stack.start('controller');
        // On a laptop short of memory a process sometimes never finishes starting. Nothing waits for
        // the controller (a slow start counts against it), but if it never starts the run is invalid.
        if (spec.sabotage?.kind !== 'kill') stack.ready('controller').catch(invalid);
        if (spec.sabotage?.kind === 'kill') void killController(spec.sabotage);
      }
      else if (name!.startsWith('restart')) restartWhenStuck().catch(invalid);
      if (rescue && drops) {
        await Promise.all([stack.p.catalog, stack.p.worker].map((p) => request('POST', p, '/control', { body: { always: true } })));
      }
      if (rescue && !['none', 'controller'].includes(edgePolicy)) await request('POST', stack.p.edge, '/policy', { body: { policy: edgePolicy } });
    };
    /** The operator's fix: when most answers have been late for one second (the same
     *  evidence the controller waits for), restart every service. `restart-services` spares the cache. */
    const restartWhenStuck = async () => {
      let prev: EdgeMetrics | null = null, badFor = 0;
      while (!stop) {
        await sleep(250);
        const m: EdgeMetrics | null = await request('GET', stack.p.edge, '/metrics', { timeoutMs: 1000 }).then((r) => JSON.parse(r.body), () => null);
        if (m && prev) {
          const f = m.flows[sc.flow]!, g = prev.flows[sc.flow]!;
          const good = f.good - g.good, bad = f.bad - g.bad;
          badFor = bad > good ? badFor + 250 : 0;
        }
        prev = m;
        if (badFor < 1000 || stop) continue;
        restarts++; badFor = 0; prev = null;
        const parts = (['edge', 'catalog', 'worker', 'cache'] as const).filter((p) => stack.procs.has(p) && (p !== 'cache' || name === 'restart'));
        await Promise.all(parts.map((p) => stack.kill(p)));
        parts.forEach((p) => stack.start(p));
        await Promise.all(parts.map((p) => stack.ready(p)));
        await sleep(10_000); // give the restart time to work before judging it
      }
    };

    const killController = async (sab: { afterMs: number; restartAfterMs?: number }) => {
      await sleep(sab.afterMs);
      await stack.kill('controller');
      const killedAt = Date.now();
      if (sab.restartAfterMs !== undefined) { await sleep(sab.restartAfterMs); stack.start('controller'); return; }
      while (!stop) {
        const m: EdgeMetrics = JSON.parse((await request('GET', stack.p.edge, '/metrics')).body);
        if (Object.values(m.flows).every((f) => f.rate === null)) { limitGoneMs = Date.now() - killedAt; return; }
        await sleep(20);
      }
    };

    if (!rescue) await engage();
    await until(warmMs);
    if (sc.trigger) await sc.trigger(stack, faultMs); else await until(clear);
    const clearMs = Date.now() - t0;
    let engageMs = 0;
    if (rescue) { await until(engageAt); engageMs = Date.now() - t0; await engage(); }
    await genDone;
    stop = true;

    const rows = (await stack.db.query('SELECT state, count(*)::int n FROM jobs GROUP BY state')).rows;
    const lost = (await stack.db.query(`SELECT count(*)::int n FROM jobs WHERE state = 'expired' AND (deadline_at IS NULL OR finished_at < deadline_at)`)).rows[0].n;
    const loadResult: LoadResult = JSON.parse(readFileSync(out, 'utf8'));
    const marks = { faultMs: warmMs, clearMs, engageMs, endMs: end };
    if (stack.crashes.length) throw new Error(stack.crashes.join(', '));
    if (machine.maxStallMs > MAX_STALL_MS) throw new Error(`the machine stalled for ${machine.maxStallMs} ms`);
    if (loadResult.socketErrors) throw new Error(`the machine ran out of sockets ${loadResult.socketErrors} times`);
    const verdict = judge(loadResult, sc.flow, marks);
    // A run that was already failing before the fault says nothing about recovering from it.
    // In prevent mode every policy, including none, has to live with whatever happens.
    if (verdict.healthyRatio < 0.95 && rescue) throw new UnhealthyStart(`only ${(100 * verdict.healthyRatio).toFixed(0)}% answered in time before the fault`);
    return {
      spec, startedAt: new Date(t0).toISOString(), marks, load: loadResult, controllerLog, restarts, controllerDied: stack.controllerDied,
      verdict, jobs: Object.fromEntries(rows.map((r) => [r.state, r.n])), lostMustRunJobs: lost, limitGoneMs, machine,
    };
  } finally {
    clearInterval(beat);
    stop = true;
    for (const l of liars) { l.close(); l.closeAllConnections(); }
    await stack.stopAll();
  }
}

/** Repeats a run that was invalid (a process died, or it was not healthy before the fault). */
export async function runValid(spec: RunSpec, onInvalid: (why: string) => void = () => {}): Promise<RunResult> {
  for (let attempt = 1; ; attempt++) {
    try { return await runOne(spec); } catch (e) {
      onInvalid((e as Error).message);
      if (attempt === 3) throw e;
    }
  }
}

export const fileName = (s: Pick<RunSpec, 'scenario' | 'policy' | 'mode' | 'seed'>) =>
  `${s.scenario}__${s.mode}__${s.policy.replace(':', '-')}__s${s.seed}.json`;

export function save(dir: string, r: RunResult) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, fileName(r.spec)), JSON.stringify(r));
}
