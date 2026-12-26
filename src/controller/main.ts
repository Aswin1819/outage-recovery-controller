// The controller process: poll metrics, let each flow's Brain decide, send leased directives.
// Its inputs are ports and deadlines. It is not told which experiment is running or what broke.
import { FLOWS, SLO, type Flow } from '../lib/config.ts';
import { request, serve } from '../lib/http.ts';
import type { EdgeMetrics, QueueMetrics } from '../lib/metrics.ts';
import { Brain, DEFAULTS } from './brain.ts';

const edgePort = Number(process.env.CONTROLLER_EDGE_PORT ?? process.env.EDGE_PORT);
const backend: Record<Flow, number> = { read: Number(process.env.CATALOG_PORT), job: Number(process.env.WORKER_PORT) };
const LEASE_MS = 2000;
const epoch = Date.now(); // a newer controller outranks an older one
const overrides = JSON.parse(process.env.CONTROLLER_SETTINGS ?? '{}');
const brains = Object.fromEntries(FLOWS.map((f) => [f, new Brain({ ...DEFAULTS, sloMs: SLO[f], ...overrides })])) as Record<Flow, Brain>;
const lastSeq = new Map<number, number>();

/** A source that does not answer, or repeats an old sequence number, counts as missing. */
async function poll<T extends { seq: number; ts: number }>(port: number): Promise<T | null> {
  try {
    const m = JSON.parse((await request('GET', port, '/metrics', { timeoutMs: 400 })).body) as T;
    const fresh = Number.isFinite(m.seq) && m.seq !== lastSeq.get(port) && Math.abs(Date.now() - m.ts) < 2000;
    lastSeq.set(port, m.seq);
    return fresh ? m : null;
  } catch { return null; }
}

const send = (port: number, body: unknown) => request('POST', port, '/control', { body, timeoutMs: 400 }).catch(() => null);

async function tick() {
  const [edge, ...queues] = await Promise.all([poll<EdgeMetrics>(edgePort), ...FLOWS.map((f) => poll<QueueMetrics>(backend[f]))]);
  const now = Date.now();
  await Promise.all(FLOWS.map(async (flow, i) => {
    const b = brains[flow], before = b.state, why = b.reason;
    const d = b.step({ now, edge: edge?.flows?.[flow] ?? null, queue: queues[i] ?? null });
    if (b.state !== before || b.reason !== why) {
      console.log(JSON.stringify({ t: now, flow, from: before, to: b.state, reason: b.reason, rate: d?.rate ?? null }));
    }
    if (!d) return;
    if (b.state === 'WATCH' && before === 'WATCH') return; // idle: send nothing at all
    const replies = await Promise.all([
      send(edgePort, { flow, rate: d.rate, leaseMs: LEASE_MS, epoch }),
      send(backend[flow], { dropExpired: d.dropExpired, leaseMs: LEASE_MS, epoch }),
    ]);
    if (replies.some((r) => r?.status === 409)) console.error('[controller] refused: a newer controller is active');
  }));
}

await serve(Number(process.env.PORT), async () => ({ body: Object.fromEntries(FLOWS.map((f) => [f, { state: brains[f].state, reason: brains[f].reason }])) }));
for (;;) {
  const started = Date.now();
  await tick().catch((e: Error) => console.error(`[controller] ${e.message}`));
  await new Promise((r) => setTimeout(r, Math.max(10, DEFAULTS.tickMs - (Date.now() - started))));
}
