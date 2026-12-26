// One place for every tunable of the system under test. Values are the same for every policy.
export const PG_PORT = Number(process.env.PG_PORT ?? 4190);

/** Each lane is one complete, isolated copy of the system: its own processes, ports and database. */
export function ports(lane: number) {
  const base = 4100 + lane * 10;
  return { edge: base, catalog: base + 1, worker: base + 2, cache: base + 3, controller: base + 4 };
}

export const pgUrl = (db: string) => `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/${db}`;
export const laneDb = (lane: number) => `lane${lane}`;

export const SLO = { read: 500, job: 1500 } as const; // ms a caller waits before giving up
export type Flow = keyof typeof SLO;
export const FLOWS: Flow[] = ['read', 'job'];

const num = (name: string, dflt: number) => Number(process.env[name] ?? dflt);
export const DB = {
  readConcurrency: num('READ_CONCURRENCY', 10), // connections the catalog may use at once
  readCostMs: num('READ_COST_MS', 40),
  jobConcurrency: num('JOB_CONCURRENCY', 6),
  jobCostMs: num('JOB_COST_MS', 50),
  cacheTtlMs: num('CACHE_TTL_MS', 40_000),
};
