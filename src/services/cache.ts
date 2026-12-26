// A separate in-memory cache process. Restarting it loses every entry, as with a real cache node.
import { DB } from '../lib/config.ts';
import { serve } from '../lib/http.ts';

const store = new Map<string, { value: string; expires: number }>();

await serve(Number(process.env.PORT), async (req, body) => {
  const key = req.url!.slice(1);
  if (req.method === 'PUT') {
    // Jitter the lifetime so entries filled together do not expire together.
    store.set(key, { value: body, expires: Date.now() + DB.cacheTtlMs * (0.75 + Math.random() * 0.5) });
    return {};
  }
  const hit = store.get(key);
  if (!hit || hit.expires < Date.now()) return { status: 404 };
  return { body: { value: hit.value } };
});
