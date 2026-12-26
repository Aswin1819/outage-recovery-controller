import http from 'node:http';

export const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity, maxFreeSockets: 2048 });

export interface Reply { status: number; body: string }

export function request(
  method: string, port: number, path: string,
  opts: { body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request({
      host: '127.0.0.1', port, path, method, agent,
      headers: { ...opts.headers, ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode ?? 0, body }); });
      res.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    const timer = setTimeout(() => req.destroy(new Error('client timeout')), opts.timeoutMs ?? 5000);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.end(payload);
  });
}

export type Handler = (req: http.IncomingMessage, body: string) => Promise<{ status?: number; body?: unknown }>;

/** Minimal JSON server. A handler that throws becomes a 500, never a crash. */
export function serve(port: number, handler: Handler): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      handler(req, body)
        .catch((e: Error) => ({ status: 500, body: { error: e.message } }))
        .then(({ status = 200, body: out }: { status?: number; body?: unknown }) => {
          if (res.destroyed) return;
          const text = JSON.stringify(out ?? {});
          res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
          res.end(text);
        });
    });
  });
  server.keepAliveTimeout = 60_000;
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', 4096, () => resolve(server));
  });
}
