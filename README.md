# Outage recovery controller

**The question.** Some systems stay down after the fault that broke them has been fixed. Can a controller that is *not told the cause* bring such a system back?

**The answer, measured here.** Yes, but it is not the best way. The controller recovered three different failures in 15 of 15 runs, in about 4 to 9 seconds, losing 19 to 33% of the affected requests while it did so. Without help all 15 runs stayed down, and a full restart rescued 1 of 15. But limits and deadline checks built **into each service** ("local overload control") recovered all three faster and lost only 2 to 10% of them. If you can change the services, do that first. In two of the harder cases the controller was worse than doing nothing; [they are listed below](#evidence).

| Median loss of the affected requests in the 20 s after help is switched on (runs recovered) | Retry storm | Cold cache | Stale queue |
|---|---|---|---|
| No action | 100% (0/5) | 100% (0/5) | 100% (0/5) |
| Retry budget | 100% (0/5) | 100% (0/5) | 100% (0/5) |
| Static rate limit | 100% (0/5) | 100% (0/5) | 100% (0/5) |
| Static concurrency limit | 99.9% (0/5) | 73.0% (0/5) | 67.0% (5/5) |
| Circuit breaker | 100% (0/5) | 97.2% (0/5) | 100% (1/5) |
| Full restart | 92.5% (1/5) | 89.5% (0/5) | 100% (0/5) |
| **Recovery controller** | **19.0% (5/5)** | **33.5% (5/5)** | **21.1% (5/5)** |
| Local overload control | 2.5% (5/5) | 10.0% (5/5) | 7.0% (5/5) |

![Share of requests answered in time, second by second, for each failure](results/timeline.svg)

**“Requests lost” counts only the kind of traffic each failure hits:** reads for the retry storm and the cold cache, jobs for the stale queue. The other kind mostly kept working. Counted over *all* traffic the losses are smaller and the order of these three is the same:

| Median loss of all requests | Retry storm | Cold cache | Stale queue |
|---|---|---|---|
| No action | 88.6% | 95.9% | 42.7% |
| Recovery controller | 16.9% | 32.0% | 9.2% |
| Local overload control | 2.2% | 9.6% | 3.0% |

*Median of 5 runs. Answers are credited to when the caller first asked, so a line can rise just before the switch-on.*

Every chart and table, with ranges: [`results/report.html`](results/report.html) (download and open it; it needs no network). The numbers above are in [`results/summary.json`](results/summary.json).

> A personal project, built with AI assistance and run on one laptop. Read [the limits](#limits) before quoting a number.

## What happens

```mermaid
flowchart LR
  L[Load generator<br/>open loop, retries] --> E[Edge<br/>admission]
  E -->|reads| C[Catalog<br/>queue + 10 DB connections]
  C --> K[(Cache)]
  C --> P[(PostgreSQL)]
  E -->|jobs| P
  W[Worker] --> P
  R[Recovery controller] -. reads generic metrics .-> E & C & W
  R -. limits that expire in 2 s .-> E & C & W
```

Every box is a separate process. Three real faults are injected and then completely removed:

| Failure | Real fault | Why it stays down afterwards |
|---|---|---|
| Retry storm | a table lock held for 5 s | retries exceed what the database can do; it works for callers who already left |
| Cold cache | the cache process is killed and restarted | late answers are thrown away, so the cache never fills; **no retries involved** |
| Stale queue | the job worker is killed and restarted | it takes the oldest jobs first, which are already too late |

A control run shows the cause is real: with the same lock and no retries, the system recovered alone in 5 of 5 runs, in 10 to 13 seconds.

## Quick start

Needs Node 24. PostgreSQL comes as an npm package and runs from this folder; nothing is installed on your system.

```bash
npm ci && npm run demo
```

About two minutes. It runs each failure with and without the controller and draws what callers saw. It watches for 15 seconds, and the cold cache needs 9 or more, so on a busy machine that one can miss the end: in one of four demo runs, with other disk work going on, the controller had not recovered it in time (77% answered over the last 5 seconds). The other three took 9 to 10 seconds. The slowdown is the likely reason, not a proven one.

Tests: `npm test` (under a second) and `npm run test:integration` (real processes and faults, a few minutes).

## How the controller works

It never identifies the cause. It does what a careful operator does:

1. **Watch.** Act only if most answers are late for a full second *and* the backend's own numbers agree.
2. **Drain.** Admit a trickle. Skip queued work whose caller has already given up.
3. **Probe.** "Fault still present" and "fault gone but stuck" look the same in metrics, so test it: does the trickle succeed?
4. **Ramp.** Let more in while answers stay fast; cut back when they slow down.
5. **Let go** once nothing has been refused for two seconds.

Every limit is a two-second lease, so a crashed controller cannot leave traffic blocked. Only work past its caller's deadline is ever discarded, and jobs without a deadline are never touched.

## Evidence

**Two questions, kept apart.** *Rescue*, the table above: the system is already stuck, and four seconds after the fault is gone a policy is switched on. *Prevent*: the policy was on all along. Prevention is much easier, and a retry budget, a static concurrency limit and a breaker each help there in some failures. See the report.

**How success is counted.** A request is "answered in time" if any of its attempts got an answer within that attempt's deadline: 500 ms for reads, 1.5 s for jobs. It is counted at the moment the caller first asked. "Recovered" means at least 95% answered in time, and staying there. Both are judged from the callers' side; the controller has no say. Every loss and recovery below is for the affected kind of traffic, as in the first table; the report also shows the loss over all traffic.

**Where the controller does not win**

- **Local overload control beat it in every failure**, including both it was not tuned on. The one place it cost more was a short surge with nothing broken: it lost 1.3%, and the controller none. That is weak evidence for the controller, which never acted there; with no policy at all, the same surge left the system stuck in 2 of 3 runs.
- **It failed one of the two held-out failures.** When most requests are fast cache hits and only searches are stuck, it did not recover any of 3 runs and lost 23.1% against 17.9% for doing nothing. It judges the flow as a whole, so it noticed about 18 seconds late, and its cut fell at the end of the time watched.
- **Its gradual readmission often costs more than it saves.** Readmitting everything at once was faster for the retry storm (2.5 s against 4.25 s) and the stale queue (3.5 s against 5.0 s). It was worse only for the cold cache: 4 of 5 recovered, after repeated collapses, with 49.8% lost against 33.5%.
- **Clearing expired work is essential.** Without it the controller recovered 0 of 15 runs. On its own, it also recovered 0 of 15: the limits and the clearing need each other.
- **Unfriendly cases** (fault returns, never ends, tiny system): 3 runs each, median lost. When the same fault **came back** once, the controller recovered 3 of 3 but lost 48.5% (local control: 12.2%). With **half the capacity gone for good** nothing could fully recover; it lost 62.5% (local control 38.7%, no action 100%). In a **much smaller, slower system** it recovered 2 of 3, with 4 relapses.
- **It did real harm when the fault never ended but part of the traffic still worked.** Doing nothing lost 46.1%. The controller cut everything to a trickle and lost 96.4%. Local overload control did no better, at 98.9%.

**Is it stuck or only slow?** Some fixes are only slow. In single 90-second runs, no action still answered nobody at the end of any of them. The static concurrency limit recovered all three failures in 14 to 23 seconds and the circuit breaker in 22 to 63 seconds. The retry budget recovered the retry storm after 71 seconds. The static rate limit recovered none. So “0/5” above means *not within 20 seconds*.

**Tuning.** Each policy with a setting got the same three-value sweep on separate seeds, then one value for all failures. Five of the six chosen values were at an end of their range, so a wider sweep might have improved them. For the retry budget and the static rate limit, all three values recovered nothing. The controller had one redesign after early tests; the standard algorithms did not. For the controller only the speed of growth was swept; the size of its trickle was never tuned. A later trial of two runs per failure suggests that a much bigger trickle would cut its losses from 19% to about 8% (retry storm) and from 33% to 19% (cold cache) ([exercise 5](LEARN.md#8-exercise-answers)). The original setting and results are kept, because changing it now would be tuning on the test. Local overload control still lost less.

**Discarded attempts.** The laptop was short of memory, and Windows killed processes or ran out of network buffers. 554 runs are used; 400 more attempts were invalid and repeated with the same seed, whatever their result: 175 had no network buffers or sockets (`ENOBUFS`), 72 fell in a period of memory shortage and were all dropped, in 71 the load generator died, in 46 a service died or could not be reached, in 30 the measuring process stalled, and in 6 the system was unhealthy before the fault. They are spread over every policy, most of all “no action”. Each is listed in [`rejected.txt`](results/raw/rejected.txt), except those of the last stage (the unfriendly cases), which were repeated but not written down.

**Tests.** Each promise in the [design](docs/design.md#invariants) has a test, and [`npm run mutation`](tests/mutation.mjs) breaks the code on purpose to check that the test notices: 16 of 16 caught ([output](results/mutation.txt)).

To repeat everything (several hours): `npm run tune`, `npm run analyse`, `npm run compare`, `npm run heldout`, `npm run long`, `npm run unfriendly`, `npm run report`.

## Limits

- **One laptop, no real network, one instance of each service.** Nothing here shows how it behaves at scale.
- **Query cost is a fixed wait** (`pg_sleep`). It keeps capacity the same in every run. Real queries slow each other down under load, which this does not show.
- **Few runs:** 5 per rescue result, 3 for prevent and held-out, 1 for the 90-second runs. Ranges are in the report. There are no significance tests.
- **The laptop was short of memory**, down to 33 MB free at one point. Kept runs passed a check that the measuring process was never held up for over 250 ms, but slower paging effects cannot be ruled out.
- **The restart baseline does not hold traffic back.** All callers return at once while it starts. Restarting with traffic blocked, as a careful operator would, was not tested and could do much better.
- **Not every fix starts equally fast.** Local policies act the moment they are switched on. The controller and the restart must first see one second of failure.
- **The controller needs hooks in the services**, to skip expired work. So "for when you cannot change the services" is not a good reason to choose it.
- If the edge *and* the backend report the same false trouble, it would cut healthy traffic. An operator would have to stop it.

## Prior work

The failure is well studied: [Bronson et al., 2021](https://sigops.org/s/conferences/hotos/2021/papers/hotos21-s11-bronson.pdf) named it and [Huang et al., 2022](https://www.usenix.org/system/files/osdi22-huang-lexiang.pdf) reproduced real cases. Adaptive limits and shedding are standard (CoDel, DAGOR, Breakwater, Aperture), and PolicyShedder learns when to shed. The closest work we found is [Bursts That Outlast Themselves](https://arxiv.org/abs/2611.13412), which recovers from one known cause. We found no public comparison of one cause-blind controller against these usual fixes on running processes with several causes. That is a statement about our search, not a claim to be first.

## More

- [LEARN.md](LEARN.md): a study guide with exercises and interview questions
- [Design](docs/design.md): requirements, invariants, failure modes, targets set before measuring and how they turned out
- [Decisions](docs/decisions/): options compared and scored
- [MIT licence](LICENSE)
