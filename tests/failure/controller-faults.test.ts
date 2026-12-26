// What happens when the controller itself, or what it sees, is broken.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startPostgres } from '../../src/harness/postgres.ts';
import { runValid } from '../../src/harness/run.ts';

let stop: () => Promise<void>;
before(async () => { stop = await startPostgres(); });
after(async () => { await stop(); });

const base = { scenario: 'retry-storm', policy: 'controller', mode: 'rescue' as const, seed: 11, scale: { warmMs: 4000, faultMs: 5000, stuckMs: 3000, observeMs: 18_000 } };

test('controller faults', { timeout: 300_000 }, async (t) => {
  const [killed, replaced, frozen, lying] = await Promise.all([
    runValid({ ...base, lane: 0, sabotage: { kind: 'kill', afterMs: 1500 } }),
    runValid({ ...base, lane: 1, sabotage: { kind: 'kill', afterMs: 1500, restartAfterMs: 1000 } }),
    runValid({ ...base, scenario: 'busy', mode: 'prevent', lane: 2, sabotage: { kind: 'metrics', mode: 'frozen' } }),
    runValid({ ...base, scenario: 'busy', mode: 'prevent', lane: 3, sabotage: { kind: 'metrics', mode: 'edge-lies' } }),
  ]);
  await t.test('killed while limiting: every limit is gone within 2.5 s', () => {
    assert.ok(killed!.limitGoneMs !== null && killed!.limitGoneMs <= 2500, `${killed!.limitGoneMs}`);
  });
  await t.test('a replacement controller finishes the recovery', () => assert.ok(replaced!.verdict.recovered, JSON.stringify(replaced!.verdict)));
  for (const [name, r] of Object.entries({ frozen, lying })) {
    await t.test(`${name} metrics do not harm a healthy system`, () => {
      assert.ok(r!.verdict.tailRatio > 0.97, JSON.stringify(r!.verdict));
      assert.equal(r!.controllerLog.filter((e) => (e as { to: string }).to === 'DRAIN').length, 0);
    });
  }
});
