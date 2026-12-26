// A private PostgreSQL server for this project, kept in .data/. Nothing is installed system-wide.
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { PG_PORT, pgUrl } from '../lib/config.ts';

export async function startPostgres(): Promise<() => Promise<void>> {
  const probe = new pg.Client({ connectionString: pgUrl('postgres') });
  try { await probe.connect(); await probe.end(); return async () => {}; } catch { /* not running yet */ }
  const server = new EmbeddedPostgres({
    databaseDir: `.data/pg-${PG_PORT}`, port: PG_PORT, user: 'postgres', password: 'postgres', persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'shared_buffers=64MB', '-c', 'max_connections=150',
      '-c', 'synchronous_commit=off', '-c', 'autovacuum_naptime=5s'],
    onLog: () => {}, onError: () => {},
  });
  if (!existsSync(`.data/pg-${PG_PORT}/PG_VERSION`)) await server.initialise();
  await server.start();
  return () => server.stop();
}
