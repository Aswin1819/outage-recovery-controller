// Starts and stops one lane: real operating-system processes on their own ports and database.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { laneDb, pgUrl, ports } from '../lib/config.ts';
import { request } from '../lib/http.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Keeps many Node processes affordable on a small machine. */
export const SMALL_HEAP = ['--max-old-space-size=96', '--max-semi-space-size=4', '--v8-pool-size=1'];
export type Part = 'cache' | 'catalog' | 'worker' | 'edge' | 'controller';

export class Stack {
  readonly lane: number;
  readonly p: ReturnType<typeof ports>;
  readonly procs = new Map<Part, ChildProcess>();
  env: Record<string, string> = {};
  /** Processes that died without being told to. Such a run is not a valid measurement. */
  readonly crashes: string[] = [];
  controllerDied = false;
  private stopped = false;
  db!: pg.Client;
  constructor(lane: number) { this.lane = lane; this.p = ports(lane); }

  async createDatabase() {
    const admin = new pg.Client({ connectionString: pgUrl('postgres') });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${laneDb(this.lane)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${laneDb(this.lane)}`);
    await admin.end();
    this.db = new pg.Client({ connectionString: pgUrl(laneDb(this.lane)) });
    this.db.on('error', () => {});
    await this.db.connect();
    await this.db.query(readFileSync(new URL('../services/schema.sql', import.meta.url), 'utf8'));
  }

  start(part: Part) {
    if (this.stopped) return; // a late timer must not leave a process behind after the run
    const file = part === 'controller' ? '../controller/main.ts' : `../services/${part}.ts`;
    const child = spawn(process.execPath, [...SMALL_HEAP, fileURLToPath(new URL(file, import.meta.url))], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env, ...this.env, PORT: String(this.p[part]), PGDB: laneDb(this.lane),
        CATALOG_PORT: String(this.p.catalog), CACHE_PORT: String(this.p.cache),
        EDGE_PORT: String(this.p.edge), WORKER_PORT: String(this.p.worker),
      },
    });
    child.stdout!.on('data', (d) => this.onOutput(part, String(d)));
    child.once('exit', (code, signal) => {
      if (this.procs.get(part) === child) {
        // The controller failing is a result, unless Windows killed the process (0xC0000409).
        if (part === 'controller' && code !== 0xC0000409) this.controllerDied = true;
        else this.crashes.push(`${part} exited by itself (${signal ?? code})`);
      }
    });
    this.procs.set(part, child);
  }
  onOutput: (part: Part, text: string) => void = () => {};

  async kill(part: Part) {
    const child = this.procs.get(part);
    this.procs.delete(part);
    if (!child || child.exitCode !== null) return;
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL');
    await gone;
  }

  async ready(part: Part) {
    for (let i = 0; i < 400; i++) {
      try { await request('GET', this.p[part], '/metrics', { timeoutMs: 500 }); return; } catch { await sleep(25); }
    }
    throw new Error(`${part} did not start on lane ${this.lane}`);
  }

  async startAll() {
    const parts: Part[] = ['cache', 'catalog', 'worker', 'edge'];
    parts.forEach((p) => this.start(p));
    await Promise.all(parts.map((p) => this.ready(p)));
  }

  async stopAll() {
    this.stopped = true;
    await Promise.all([...this.procs.keys()].map((p) => this.kill(p)));
    await this.db?.end().catch(() => {});
  }
}
