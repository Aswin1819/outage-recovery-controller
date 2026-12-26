// Sits between the controller and the edge and corrupts what the controller sees.
import type { Server } from 'node:http';
import { request, serve } from '../lib/http.ts';
import type { EdgeMetrics } from '../lib/metrics.ts';

export type LieMode = 'frozen' | 'nan' | 'edge-lies';

export function lyingProxy(realPort: number, port: number, mode: LieMode): Promise<Server> {
  let first: EdgeMetrics | null = null;
  return serve(port, async (req, body) => {
    if (req.method === 'POST') return { status: (await request('POST', realPort, req.url!, { body: JSON.parse(body) })).status };
    const m: EdgeMetrics = JSON.parse((await request('GET', realPort, '/metrics')).body);
    first ??= structuredClone(m);
    if (mode === 'frozen') return { body: first };
    for (const f of Object.values(m.flows)) {
      if (mode === 'nan') f.good = 'NaN' as never;
      else { f.bad += f.good; f.good = 0; } // claims that every answer was late
    }
    return { body: m };
  });
}
