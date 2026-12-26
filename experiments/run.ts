// node experiments/run.ts tune|compare|heldout|long [lanes] [maxMinutes]
// Resumable: finished runs are skipped, so a long set can be split into several short holds.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, release } from 'node:os';
import { join } from 'node:path';
import { startPostgres } from '../src/harness/postgres.ts';
import { fileName, runOne, save } from '../src/harness/run.ts';
import { comparison, heldout, long, tuning } from './plans.ts';

const [stage = '', lanesArg = '3', minutesArg = '18'] = process.argv.slice(2);
const plans = { compare: comparison, heldout, long };
if (stage !== 'tune' && !(stage in plans)) throw new Error('usage: run.ts tune|compare|heldout|long [lanes] [maxMinutes]');
const dir = join('results', 'raw', stage);
mkdirSync(dir, { recursive: true });

const tunedFile = join('results', 'tuned.json');
const plan = stage === 'tune' ? tuning() : plans[stage as keyof typeof plans](JSON.parse(readFileSync(tunedFile, 'utf8')).chosen);
const todo = plan.filter((s) => !existsSync(join(dir, fileName(s))));
const lanes = Number(lanesArg), stopAt = Date.now() + Number(minutesArg) * 60_000 - 60_000;
console.log(`${stage}: ${plan.length} runs planned, ${todo.length} to do, ${lanes} at a time`);

writeFileSync(join('results', 'machine.json'), JSON.stringify({
  cpu: cpus()[0]!.model.trim(), logicalCores: cpus().length, memoryGB: +(totalmem() / 2 ** 30).toFixed(1),
  os: `${process.platform} ${release()}`, node: process.version, date: new Date().toISOString().slice(0, 10), lanes,
}, null, 2));

const diskLow = () => { const d = statfsSync('.'); return d.bavail * d.bsize < 6e9; };
if (diskLow()) { console.log('stopped: less than 6 GB of free disk'); process.exit(2); }
const stop = await startPostgres();
let failed = 0;
const rejects = join('results', 'raw', 'rejected.txt'); // every discarded run is recorded, with the reason
await Promise.all(Array.from({ length: lanes }, async (_, lane) => {
  for (let spec = todo.shift(); spec && Date.now() < stopAt && !diskLow(); spec = todo.shift()) {
    try { save(dir, await runOne({ ...spec, lane })); } catch (e) {
      failed++;
      await new Promise((r) => setTimeout(r, 5000)); // the usual reason is a shortage that passes
      appendFileSync(rejects, `${stage} ${fileName(spec)}: ${(e as Error).message.split('\n')[0]}\n`);
    }
  }
}));
await stop();
const left = plan.filter((s) => !existsSync(join(dir, fileName(s)))).length;
console.log(`left: ${left}, failed attempts: ${failed}`);
process.exit(0);
