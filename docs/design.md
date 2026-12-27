# Design

## Problem

A system can stay down after the fault that broke it has been removed. The fault creates extra work (retries, a cold cache, a pile of stale jobs), and that extra work is enough on its own to keep every answer late. This is a *metastable failure* (Bronson et al., 2021). Operators usually fix it by hand: cut traffic, restart things, let traffic back slowly. They also have to work out the cause first.

**Question.** Can one controller that is never told the cause bring such a system back faster, and with less lost work, than the usual fixes?

## Requirements

1. The failure is real: separate operating-system processes, a real PostgreSQL server, and a real fault that is then truly removed.
2. At least two different causes keep the system down.
3. The controller sees only generic numbers: finished in time, finished late, age of waiting work. It uses the same settings everywhere.
4. It must do nothing when the system is only busy.
5. If the controller dies or its metrics are wrong, the system must be no worse than without it.
6. It must never discard work that someone may still want.
7. Every policy gets the same load, the same seeds and a tuning pass of three values. Each acts where it is normally deployed: the retry budget in the client, static limits, breaker and adaptive limits at the edge, expired-work dropping inside the services, restart from outside, and the controller at the edge and in the services.

## Non-goals

Cloud scale, multi-region, fault removal (if the fault is still there, the controller waits at a trickle), choosing which customers to shed first, and failures that shedding cannot fix, such as a memory leak or endless garbage collection.

## System under test

```mermaid
flowchart LR
  L[Load generator<br/>open loop, retries] --> E[Edge<br/>admission policy]
  E -->|reads| C[Catalog<br/>FIFO queue, 10 DB connections]
  C --> K[(Cache process)]
  C --> P[(PostgreSQL)]
  E -->|jobs| P
  W[Worker<br/>6 slots, oldest first] --> P
  R[Recovery controller] -. reads metrics .-> E & C & W
  R -. leased limits .-> E & C & W
```

| Scenario | Real fault | What keeps it down afterwards |
|---|---|---|
| `retry-storm` | an exclusive table lock held for 5 s, then released | up to 4 attempts per request; attempts exceed database capacity and most queries run for callers who left |
| `cold-cache` | cache process killed, restarted empty; no retries at all | misses exceed database capacity; answers come after the caller's deadline and are thrown away, so the cache never fills |
| `stale-queue` | job worker killed for 5 s, then restarted | jobs are taken oldest first and are already too late; callers resubmit |
| `lock-no-retries` | as `retry-storm`, but callers never retry | nothing: it should recover alone (proves retries are the cause) |
| `busy`, `short-surge` | none | nothing: the controller should not act |

## Capacity estimate

Query cost is a fixed wait inside PostgreSQL (`pg_sleep`), and connections are limited, so capacity is set by configuration and not by the laptop's processor. This is the main simplification. It keeps repeated runs comparable.

- Reads: 10 connections / 40 ms = 250 queries per second at most. In practice about 205 to 225, judging by how fast `lock-no-retries` clears its backlog.
- Jobs: 6 slots / 50 ms = 120 per second at most, less with claim and commit overhead.
- `retry-storm`: 150 requests/s is 60% of capacity; with 4 attempts it can become 600/s, 240%.
- `cold-cache`: 450/s with a warm cache costs about 40 queries/s; cold it needs up to 450/s, 180%.
- `stale-queue`: 60 jobs/s is 50% of capacity; with 4 attempts, 240/s, 200%.

## Options considered

Scored in [decisions](decisions/). In short: a central controller with generic signals and leased limits, rather than a rule per cause, a learned policy, or purely local overload control. The last one is the strongest rival, so it is included as a baseline.

## Controller

One small state machine per flow, evaluated every 250 ms.

```mermaid
stateDiagram-v2
  [*] --> WATCH
  WATCH --> DRAIN: most answers late for 1 s,<br/>and the backend's own numbers agree
  DRAIN --> PROBE: waiting work is fresh (or 10 s passed)
  PROBE --> PROBE: trickle fails: fault still present,<br/>or trickle too big, so halve it
  PROBE --> RAMP: trickle succeeds: fault is gone
  RAMP --> RAMP: grow while healthy, cut when slow
  RAMP --> DRAIN: collapses again
  RAMP --> WATCH: nothing refused for 2 s
```

**Whether the original fault is gone cannot be read from metrics**: a present fault and a stuck system look the same. The controller finds out by experiment. It cuts load to a trickle, clears work nobody is waiting for, and looks at whether the trickle succeeds.

## Invariants

| # | Invariant |
|---|---|
| I1 | Work is discarded only after its caller's deadline. Jobs without a deadline are never discarded. |
| I2 | Every limit expires by itself within 2 s unless renewed. |
| I3 | A limit never stops traffic completely. |
| I4 | An older controller instance cannot override a newer one. |
| I5 | Missing, frozen or impossible metrics cause no new restriction. |
| I6 | No restriction starts unless edge and backend both indicate failure. |
| I7 | The controller code has no access to the scenario, the fault or the seed. |

## Failure modes

| Failure | Behaviour |
|---|---|
| Controller crashes while limiting | limits expire within 2 s; the system is as it would be with no controller |
| Controller restarts | it sees the active limit and continues from the trickle |
| Two controllers | the one started later wins |
| Metrics frozen, missing, NaN, negative | nothing renewed; limits expire |
| Edge wrongly reports failure | the backend disagrees; no action |
| Edge **and** backend wrong in the same way | **not handled**: healthy traffic would be cut to the trickle until an operator stops the controller |
| Fault never goes away | traffic held at the trickle, so requests that would have worked during a partial fault are lost: 96% against 46% for doing nothing (measured) |
| Only a minority of requests in a flow are stuck | not noticed while more than half still succeed; it judges a flow as a whole. If it does act, it cuts the healthy requests too, and can lose more than doing nothing (measured) |

## Experiment plan

Two questions, kept apart because mixing them misleads:

- **Rescue** (main result): the system is already stuck. Four seconds after the fault is gone, a policy is switched on. How fast does it recover, and how many requests are lost after that moment?
- **Prevent**: the policy is on from the start, as in normal operation. Does the system get stuck at all?

Baselines: no action, retry budget, static load shedding (by rate and by concurrency), circuit breaker, full restart (with and without the cache), dropping expired work, and *overload control* (adaptive concurrency plus dropping expired work). Each tunable baseline is swept over several values on separate seeds; the best single value over all three scenarios is used. The controller gets no per-scenario tuning either.

Recovery = the first moment from which 95% of requests over 3 s get an answer in time, with no later 3 s below 90%, and at least 95% over the last 5 s. It is judged from the callers' side only.

Recovery and requests lost are both counted for the *affected flow* only: reads or jobs, whichever the scenario breaks (`flow` in the scenario; reads where it breaks both). Mixing in the healthy flow would make every policy look better, by an amount that depends only on how much healthy traffic there is. The loss over all traffic is reported beside it.

## Targets, set before any measurement

| # | Target |
|---|---|
| T1 | With no action, at least 95% of runs stay stuck to the end in all three scenarios; `lock-no-retries` recovers alone |
| T2 | Rescue: the controller recovers every run, median within 10 s, worst within 20 s |
| T3 | Rescue: median lost requests at most half of no action, and fewer than full restart in each scenario |
| T4 | No relapse after recovery |
| T5 | `busy` and `short-surge`: requests answered within 1 percentage point of no action; no intervention in `busy` |
| T6 | Controller killed mid-recovery: limits gone within 2.5 s; a restarted controller completes the recovery |
| T7 | No wrongly discarded job in any run |

Hypothesis that may well be false: no single baseline setting recovers all three scenarios.

### How they turned out

Numbers from `results/summary.json`.

| # | Outcome |
|---|---|
| T1 | **Met.** 15 of 15 runs stayed stuck; `lock-no-retries` recovered alone in 5 of 5 |
| T2 | **Met.** 15 of 15 recovered. Medians 4.25 s, 9.25 s and 5.0 s; worst 9.5 s |
| T3 | **Met.** Median lost, of the affected flow, 19.0%, 33.5% and 21.1%, against 100% for no action and 92.5%, 89.5% and 100% for full restart. The restart did not hold traffic back, which makes that half of the target easier than it sounds |
| T4 | **Met** in the comparison: no relapse in 24 recoveries. In the harder cases added later it relapsed 4 times, all in the much smaller, slower system |
| T5 | `busy`: **met**, no loss and no intervention. `short-surge`: **cannot be judged as written.** With no action, 2 of 3 runs got stuck. The controller never acted and lost nothing in its 3 runs, so the difference is luck, not merit |
| T6 | **Met.** Checked by tests that kill and restart the controller in the middle of a recovery |
| T7 | **Met.** Zero in all 554 runs, for every policy |

The hypothesis was **false**. One setting of local overload control recovered all three, and both held-out failures, better than the controller did.

No target covered the held-out failures. The controller recovered `surge-both-flows` (3 of 3) and failed `hidden-minority` (0 of 3).

## Changes after the first design

Written down because they affect how far the results can be trusted.

- **Controller revised once.** The first version recovered every scenario but overshot while readmitting to a cold cache, collapsed again, and took about 13 s. It now cuts to a share of what was actually answered, gives a cut time to work, forgets old limits after 3 s, halves the trickle if it still fails, and judges speed against the system's own idle speed. This was developed on the tuning seeds only (901, 902). The baselines are standard algorithms and had no such revision, only their three-value sweep.
- **Adversarial testing changed the code.** An independent tester found that a lying edge could cut healthy cached traffic to 6%, because "the backend did no work" was read as agreement. Missing backend data also counted as agreement. Both now mean "do not act". The tester also found that two request streams shared one random generator, so equal seeds did not give equal arrivals, and that the restart baseline was given a slower detector than the controller. All fixed before the final measurements.
- **Held-out failures.** The same tester wrote two failures the controller was not tuned on. The tester ran the first version on them before the revision above, so they are unseen by the *tuning*, but one revision item (forgetting old limits) was prompted by a related case.
- **Invalid runs are discarded and logged.** In `rescue` mode a run counts only if the system was healthy before the fault and no process died by itself or failed to start. In every mode it counts only if the measuring process was never held up for more than 250 ms and never ran out of sockets, which would mean the laptop, not the policy, was being measured. The first limit was one second. It was tightened, before looking at the comparison as a whole, after two periods of memory shortage; every run from those periods was discarded and repeated, whatever its result. Every discarded run is listed in `results/raw/rejected.txt`, except those of the unfriendly cases, which were repeated without being written down. The laptop was short of memory, which killed processes at random.
