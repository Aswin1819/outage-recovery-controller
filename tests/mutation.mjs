// Breaks each invariant on purpose in a copy of the code and checks that a named test notices.
//   node tests/mutation.mjs unit          no services needed
//   node tests/mutation.mjs integration   starts services and PostgreSQL
//   node tests/mutation.mjs               both
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const U = 'tests/unit/', I = 'tests/integration/', F = 'tests/failure/';
/** id, what is broken, file, original text (or pattern), replacement, test file, name of the test that must fail */
const MUTATIONS = [
  ['I1', 'unexpired jobs are discarded', 'src/services/worker.ts', 'AND deadline_at IS NOT NULL AND deadline_at < clock_timestamp()', 'AND deadline_at IS NOT NULL', I + 'stack.test.ts', 'only expired jobs are discarded'],
  ['I1', 'jobs without a deadline are discarded', 'src/services/worker.ts', 'AND deadline_at IS NOT NULL AND deadline_at < clock_timestamp()', 'AND (deadline_at IS NULL OR deadline_at < clock_timestamp())', I + 'stack.test.ts', 'only expired jobs are discarded'],
  ['I1', 'live reads are discarded', 'src/services/catalog.ts', ' && Date.now() > work.deadline)', ')', I + 'invariants.test.ts', 'reads that can still be answered in time are not discarded'],
  ['I2', 'a limit never expires', 'src/lib/lease.ts', 'now < this.expiresAt ? this.value : this.idle', 'this.value', U + 'parts.test.ts', 'a lease that is not renewed falls back to its idle value'],
  ['I2', 'the controller asks for 8 s leases', 'src/controller/main.ts', 'LEASE_MS = 2000', 'LEASE_MS = 8000', I + 'invariants.test.ts', 'a frozen edge gets no renewals, and no lease is longer than 2 s'],
  ['I3', 'the edge accepts a rate of zero', 'src/services/policies.ts', 'rate >= 1', 'rate >= 0', U + 'parts.test.ts', 'the edge refuses a rate that would stop all traffic'],
  ['I3', 'cuts have no floor', 'src/controller/brain.ts', 'Math.max(this.s.minRate, this.rate * 0.25, Math.min(this.rate, delivered) * this.s.cut)', 'Math.min(this.rate, delivered) * this.s.cut', U + 'invariants.test.ts', 'I3: however badly readmission goes, the rate stays at or above one request per second'],
  ['I4', 'an older controller is obeyed', 'src/lib/lease.ts', ' || epoch < this.epoch', '', U + 'parts.test.ts', 'an older controller cannot overrule a newer one'],
  ['I5', 'NaN and negative numbers are accepted', 'src/controller/brain.ts', "typeof n === 'number' && Number.isFinite(n) && n >= 0", "typeof n === 'number'", U + 'invariants.test.ts', 'impossible numbers from the backend, or in the first reading, produce no directive'],
  ['I5', 'a missing edge keeps the last directive', 'src/controller/brain.ts', "impossible';\n      return null;", "impossible';\n      return this.directive();", U + 'brain.test.ts', 'missing metrics during an intervention: nothing is renewed'],
  ['I5', 'repeated sequence numbers count as fresh', 'src/controller/main.ts', 'm.seq !== lastSeq.get(port) && ', '', I + 'invariants.test.ts', 'a frozen edge gets no renewals, and no lease is longer than 2 s'],
  ['I6', 'the backend is not asked', 'src/controller/brain.ts', 'if (t.heard < 4) return false;', 'return true;', U + 'brain.test.ts', 'edge claims failure but the backend is healthy: no action'],
  ['I6', 'a silent backend counts as agreement', 'src/controller/brain.ts', 'if (t.heard < 4) return false;', '', U + 'brain.test.ts', 'a backend that keeps going silent is not taken as agreement'],
  ['I5', 'old conclusions survive a long gap', 'src/controller/brain.ts', 'o.now - this.prev.now > this.s.forgetMs', 'false', U + 'brain.test.ts', 'after a gap longer than a lease the controller starts again from nothing'],
  ['I7', 'the controller imports the scenarios', 'src/controller/main.ts', "import { Brain, DEFAULTS } from './brain.ts';", "import { Brain, DEFAULTS } from './brain.ts';\nimport '../harness/scenarios.ts';", U + 'parts.test.ts', 'the controller is not told the cause'],
  ['I7', 'the controller reads the load plan', 'src/controller/main.ts', 'const LEASE_MS', 'export const plan = process.env.LOAD_SPEC;\nconst LEASE_MS', U + 'invariants.test.ts', 'the controller reads only ports and its own settings from the environment'],
];

const want = process.argv[2];
const chosen = MUTATIONS.filter((m) => !want || m[5].includes(`/${want}/`) || (want === 'integration' && m[5].startsWith(F)));
const root = join('.data', `mutation-${process.pid}`);
const run = (dir, file, name) => {
  const pattern = `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, file], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
  const ok = r.stdout.includes(`\nok 1 - ${name}`) || new RegExp(`^\\s*ok \\d+ - ${pattern.slice(1)}`, 'm').test(r.stdout);
  const failed = new RegExp(`^\\s*not ok \\d+ - ${pattern.slice(1)}`, 'm').test(r.stdout);
  return failed ? 'fails' : ok ? 'passes' : 'did not run';
};

// PostgreSQL runs once for all copies; each test finds it already up.
let stop = async () => {};
if (chosen.some((m) => !m[5].startsWith(U))) stop = await (await import('../src/harness/postgres.ts')).startPostgres();
const table = [];
let survivors = 0;
try {
  const unbroken = new Map();
  for (const [id, what, file, from, to, testFile, name] of chosen) {
    const key = `${testFile}|${name}`;
    if (!unbroken.has(key)) unbroken.set(key, run('.', testFile, name)); // it must pass before it may fail
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    for (const d of ['src', 'tests', 'package.json']) cpSync(d, join(root, d), { recursive: true });
    const path = join(root, file), code = readFileSync(path, 'utf8');
    if (code.split(from).length !== 2) throw new Error(`${file}: expected exactly one "${from}"`);
    writeFileSync(path, code.replace(from, () => to));
    const broken = run(root, testFile, name), caught = unbroken.get(key) === 'passes' && broken === 'fails';
    if (!caught) survivors++;
    table.push({ invariant: id, 'broken on purpose': what, test: `${testFile.slice(6)}: ${name}`.slice(0, 80), normal: unbroken.get(key), broken, caught });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
  await stop();
}
console.table(table);
console.log(`${table.length - survivors} of ${table.length} caught`);
process.exit(survivors ? 1 : 0);
