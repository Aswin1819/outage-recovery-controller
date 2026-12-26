// A private PostgreSQL server for this project, kept in .data/. Nothing is installed system-wide.
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { PG_PORT, pgUrl } from '../lib/config.ts';

function within<T>(ms: number, work: Promise<T>, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    work.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e ?? new Error(message)); });
  });
}

export async function startPostgres(): Promise<() => Promise<void>> {
  const probe = new pg.Client({ connectionString: pgUrl('postgres'), connectionTimeoutMillis: 5000 });
  probe.on('error', () => {});
  try { await probe.connect(); await probe.end(); return async () => {}; } catch (e) {
    if (/timeout/.test((e as Error).message)) throw new Error(`port ${PG_PORT} is held by a PostgreSQL that does not answer; stop that process first`);
  }
  const server = new EmbeddedPostgres({
    databaseDir: `.data/pg-${PG_PORT}`, port: PG_PORT, user: 'postgres', password: 'postgres', persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'shared_buffers=32MB', '-c', 'max_connections=150',
      // Worker processes would outlive a crashed server and keep its port.
      '-c', 'io_method=sync',
      '-c', 'synchronous_commit=off', '-c', 'autovacuum_naptime=5s'],
    onLog: () => {}, onError: () => {},
  });
  if (!existsSync(`.data/pg-${PG_PORT}/PG_VERSION`)) await server.initialise();
  await within(60_000, server.start(), 'PostgreSQL did not start');
  // stop() never returns if the server has already died, so do not wait for it for ever.
  return () => within(15_000, server.stop(), 'PostgreSQL did not stop').catch((e: Error) => console.error(e.message));
}
