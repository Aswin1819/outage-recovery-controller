// node experiments/report.ts : builds results/report.html from results/raw, with no external assets.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { SCENARIOS } from '../src/harness/scenarios.ts';
import type { RunResult } from '../src/harness/run.ts';
import { ABLATIONS, FAILURES, UNFRIENDLY_CASES } from './plans.ts';
import { load, missing, quantile, summarise } from './analyse.ts';

const holes = missing();
if (holes.length) { console.error(`${holes.length} planned runs have no result:\n${holes.join('\n')}`); process.exit(1); }
const runs = load('compare');
const rejected = existsSync('results/raw/rejected.txt') ? readFileSync('results/raw/rejected.txt', 'utf8').trim().split('\n').length : 0;
const machine = JSON.parse(readFileSync('results/machine.json', 'utf8'));
const pick = (scenario: string, mode: string, policy: string, from: RunResult[] = runs) => from.filter((r) => r.spec.scenario === scenario && r.spec.mode === mode && r.spec.policy === policy);
const policies = [...new Set(runs.map((r) => r.spec.policy))];
const find = (p: string) => policies.find((x) => x.split(':')[0] === p)!;
const ORDER = ['none', 'retry-budget', 'static-rate', 'static-concurrency', 'breaker', 'restart', 'restart-services', 'drop-expired', 'overload-control', 'controller'].map(find).filter(Boolean);
const NAME: Record<string, string> = {
  none: 'No action', 'retry-budget': 'Retry budget', 'static-rate': 'Static rate limit', 'static-concurrency': 'Static concurrency limit', breaker: 'Circuit breaker',
  restart: 'Full restart', 'restart-services': 'Restart, keep cache', 'drop-expired': 'Drop expired work', 'overload-control': 'Local overload control', controller: 'Recovery controller',
  'controller-no-purge': 'Controller without clearing expired work', 'controller-no-ramp': 'Controller without gradual readmission',
};
const name = (p: string) => NAME[p.split(':')[0]!]!;
const TITLE: Record<string, string> = { 'retry-storm': 'Retry storm', 'cold-cache': 'Cold cache', 'stale-queue': 'Stale queue',
  busy: 'Busy, nothing broken', 'short-surge': 'Short surge', 'lock-no-retries': 'Lock, callers never retry', 'surge-both-flows': 'Surge on both flows', 'hidden-minority': 'Hidden minority',
  'fault-returns': 'Fault returns', 'endless-partial': 'Fault never ends, part of the flow works', 'endless-half-capacity': 'Half the capacity gone for good', 'small-slow': 'Small slow system' };
const one = (x: number) => x.toFixed(1);

/** Median share answered in time per second across seeds. */
function series(scenario: string, policy: string): number[] {
  const rs = pick(scenario, 'rescue', policy), flow = SCENARIOS[scenario]!.flow;
  const per = rs.map((r) => {
    const f = r.load.flows[flow]!, k = 1000 / r.load.binMs, out: number[] = [];
    for (let i = 0; i + k <= f.offered.length; i += k) {
      const sum = (x: number[]) => x.slice(i, i + k).reduce((a, b) => a + b, 0);
      out.push((100 * sum(f.good)) / Math.max(1, sum(f.offered)));
    }
    return out;
  });
  return per[0]!.map((_, i) => quantile(per.map((p) => p[i]!), 0.5));
}

const W = 640, H = 200, L = 40, R = 12, T = 14, B = 30;
function timeline(scenario: string): string {
  const shown: [string, string][] = [['none', 's2'], ['overload-control', 's3'], ['controller', 's1']];
  const data = shown.map(([p, c]) => ({ p: find(p), c, y: series(scenario, find(p)) }));
  const n = data[0]!.y.length, x = (i: number) => L + ((W - L - R) * i) / (n - 1), y = (v: number) => T + ((H - T - B) * (100 - v)) / 100;
  const m = pick(scenario, 'rescue', 'none')[0]!.marks;
  const sec = (ms: number) => x(ms / 1000);
  return `<figure><figcaption>${TITLE[scenario]}</figcaption><svg viewBox="0 0 ${W} ${H}" class="tl" data-l="${L}" data-w="${W - L - R}" data-n="${n}" data-series='${JSON.stringify(data.map((d) => ({ name: name(d.p), y: d.y.map((v) => Math.round(v)) })))}' role="img" aria-label="${TITLE[scenario]}: share of requests answered in time, by second">
<rect x="${sec(m.faultMs)}" y="${T}" width="${sec(m.clearMs) - sec(m.faultMs)}" height="${H - T - B}" class="fault"/><text x="${(sec(m.faultMs) + sec(m.clearMs)) / 2}" y="${T + 12}" text-anchor="middle">fault</text>
${[0, 50, 100].map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}%</text>`).join('')}
<line x1="${sec(m.clearMs + 4000)}" x2="${sec(m.clearMs + 4000)}" y1="${T}" y2="${H - B}" class="on"/><text x="${sec(m.clearMs + 4000) + 4}" y="${T + 12}">policies switched on</text>
${data.map((d) => `<polyline class="${d.c}" points="${d.y.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}"/>`).join('')}
${Array.from({ length: Math.floor((n - 1) / 5) + 1 }, (_, i) => `<text x="${x(i * 5)}" y="${H - 10}" text-anchor="middle">${i * 5}s</text>`).join('')}
<line class="cross" y1="${T}" y2="${H - B}" visibility="hidden"/></svg></figure>`;
}

function lostBars(scenario: string): string {
  const rowH = 24, w = 640, left = 170, right = 120, h = ORDER.length * rowH + 8;
  return `<figure><figcaption>${TITLE[scenario]}</figcaption><svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Requests lost by policy, ${TITLE[scenario]}">${ORDER.map((p, i) => {
    const s = summarise(pick(scenario, 'rescue', p)), l = s.lostPercent!, y = 4 + i * rowH, px = (v: number) => (v / 100) * (w - left - right);
    const c = p === 'controller' ? 's1' : 'other';
    return `<g><title>${name(p)}: median ${one(l.median)}% lost, range ${one(l.min)} to ${one(l.max)}%, recovered ${s.recovered} of ${s.runs}</title><rect x="0" y="${y}" width="${w}" height="${rowH}" fill="transparent"/>
<text x="${left - 8}" y="${y + 16}" text-anchor="end">${name(p)}</text><path class="bar ${c}" d="M${left},${y + 5}h${Math.max(0, px(l.median) - 4)}q4,0 4,4v6q0,4 -4,4h-${Math.max(0, px(l.median) - 4)}z"/>
<line class="range" x1="${left + px(l.min)}" x2="${left + px(l.max)}" y1="${y + 12}" y2="${y + 12}"/><text x="${left + Math.max(px(l.max), px(l.median)) + 8}" y="${y + 16}" class="val">${one(l.median)}% · ${s.recovered}/${s.runs}</text></g>`;
  }).join('')}</svg></figure>`;
}

function table(mode: string, scenarios: string[], from: RunResult[] = runs, order: string[] = ORDER): string {
  return `<div class="scroll"><table><thead><tr><th>Scenario</th><th>Policy</th><th>Recovered</th><th>Seconds to recover, median (range)</th><th>Requests lost, median (range)</th><th>Relapses</th><th>Other flow answered</th></tr></thead><tbody>${
    scenarios.flatMap((sc) => order.map((p) => {
      const rs = pick(sc, mode, p, from);
      if (!rs.length) return '';
      const s = summarise(rs), t = s.recoverSeconds, l = s.lostPercent!;
      return `<tr${p === 'controller' ? ' class="us"' : ''}><td>${TITLE[sc] ?? sc}</td><td>${name(p)}${p.includes(':') ? ` <small>${p.split(':')[1]}</small>` : ''}</td><td>${s.recovered}/${s.runs}</td><td>${t ? `${t.median.toFixed(2)} (${t.min.toFixed(2)}–${t.max.toFixed(2)})` : '–'}</td><td>${one(l.median)}% (${one(l.min)}–${one(l.max)})</td><td>${s.relapses}</td><td>${one(s.otherFlowPercent!.median)}%</td></tr>`;
    })).join('')}</tbody></table></div>`;
}

const css = `:root{color-scheme:light;--bg:#fff;--ink:#191919;--soft:#666;--grid:#e6e6e6;--fault:#f3f3f3;--s1:#257de0;--s2:#f47230;--s3:#00b894;--other:#b5b5b5}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#191919;--ink:#efefef;--soft:#9c9c9c;--grid:#333;--fault:#262626;--s1:#338ced;--s2:#e76624;--s3:#00a888;--other:#6b6b6b}}
body{background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:32px 16px 64px}h1{line-height:1.2}h2{margin-top:48px}
figure{margin:20px 0}figcaption{font-weight:600;margin-bottom:4px}svg{width:100%;height:auto;display:block}svg text{fill:var(--soft);font-size:12px}svg .val{fill:var(--ink)}
polyline{fill:none;stroke-width:2;stroke-linejoin:round}polyline.s1{stroke:var(--s1)}polyline.s2{stroke:var(--s2)}polyline.s3{stroke:var(--s3)}.bar.s1{fill:var(--s1)}.bar.other{fill:var(--other)}
.grid{stroke:var(--grid)}.fault{fill:var(--fault)}.on,.cross{stroke:var(--soft);stroke-dasharray:3 3}.range{stroke:var(--ink);stroke-width:1.5}
.key{display:flex;gap:20px;flex-wrap:wrap;color:var(--soft)}.key i{display:inline-block;width:16px;height:3px;vertical-align:middle;margin-right:6px}
.scroll{overflow-x:auto}table{border-collapse:collapse;font-size:14px;min-width:100%}th,td{text-align:left;padding:5px 10px 5px 0;border-bottom:1px solid var(--grid);white-space:nowrap}th{color:var(--soft);font-weight:500;white-space:normal}.us{font-weight:600}
#tip{position:fixed;pointer-events:none;background:var(--bg);border:1px solid var(--grid);border-radius:6px;padding:6px 10px;font-size:13px;display:none;white-space:pre}`;

const js = `const tip=document.getElementById('tip');document.querySelectorAll('svg.tl').forEach(s=>{const d=JSON.parse(s.dataset.series),L=+s.dataset.l,W=+s.dataset.w,n=+s.dataset.n,c=s.querySelector('.cross');
s.addEventListener('pointermove',e=>{const r=s.getBoundingClientRect(),x=(e.clientX-r.left)*${W}/r.width,i=Math.max(0,Math.min(n-1,Math.round((x-L)/W*(n-1)))),p=L+W*i/(n-1);c.setAttribute('x1',p);c.setAttribute('x2',p);c.setAttribute('visibility','visible');
tip.textContent=i+' s\\n'+d.map(q=>q.name+': '+q.y[i]+'%').join('\\n');tip.style.display='block';tip.style.left=Math.min(innerWidth-230,e.clientX+14)+'px';tip.style.top=(e.clientY+14)+'px'});
s.addEventListener('pointerleave',()=>{tip.style.display='none';c.setAttribute('visibility','hidden')})});`;

const extra = readFileSync('experiments/report-notes.html', 'utf8');
writeFileSync('results/report.html', `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Outage recovery controller: results</title><style>${css}</style>
<h1>Recovering a system that stays down after the fault is gone</h1>
${extra}
<h2>What callers saw</h2><p>Share of requests answered in time, second by second. Median of ${pick('retry-storm', 'rescue', 'none').length} runs. The fault is fully removed at the end of the grey band; policies are switched on four seconds later.</p>
<div class="key"><span><i style="background:var(--s2)"></i>No action</span><span><i style="background:var(--s3)"></i>Local overload control</span><span><i style="background:var(--s1)"></i>Recovery controller</span></div>
${FAILURES.map(timeline).join('')}
<h2>Requests lost after help was switched on</h2><p>Bar: median. Line: lowest to highest run. The second number is runs that recovered. Lower is better.</p>${FAILURES.map(lostBars).join('')}
<h2>Rescue: switched on once stuck</h2><p>A dash means no run recovered within the 20 seconds watched.</p>${table('rescue', FAILURES)}
<h2>Prevent: on from the start</h2><p>Losses count from the start of the fault. Recovery time counts from its end. For <em>busy</em> nothing breaks, so any loss beyond “No action” is harm done by the policy.</p>${table('prevent', [...FAILURES, 'busy', 'short-surge', 'lock-no-retries'])}
<h2>Failures not used for tuning</h2><p>Written by an independent tester. In <em>hidden minority</em>, fast cached reads hide that every search fails.</p>${table('rescue', ['surge-both-flows', 'hidden-minority'], load('heldout'))}
<h2>What each part of the controller is worth</h2>${table('rescue', FAILURES, runs, ['controller', ...ABLATIONS].map((p) => policies.find((x) => x.split(':')[0] === p)!))}
<h2>Slow, or stuck?</h2><p>The policies that did not recover within 20 seconds, watched for 90 seconds. One run each.</p>${table('rescue', FAILURES, load('long'))}
<h2>Cases expected to go badly</h2><p>The fault comes back, never ends, or the system is far smaller than the settings assume. Local overload control uses 0.5 here.</p>${table('rescue', UNFRIENDLY_CASES, load('unfriendly'), ['none', 'overload-control:0.5', 'controller'])}
<h2>How it was measured</h2><p>${machine.cpu}, ${machine.logicalCores} logical cores, ${machine.memoryGB} GB memory, ${machine.os}, Node ${machine.node}. Measured ${machine.date}, ${machine.lanes} isolated copies at a time. Database query cost is a fixed wait, so capacity is set by configuration. One machine, no real network. Small numbers beside policy names are the tuned settings. ${rejected} attempts were invalid (a process killed by Windows, or the system not healthy before the fault) and were repeated; each is listed in results/raw/rejected.txt.</p>
<div id="tip"></div><script>${js}</script></html>`);
console.log('results/report.html written');
