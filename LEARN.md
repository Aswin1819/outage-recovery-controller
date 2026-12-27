# Study guide

Read this with the code open. It assumes you know what a service, a queue and a database are, and nothing else.

## 1. The problem, from the beginning

A shop has one cashier who serves 10 customers a minute. Normally 6 arrive. One day the till freezes for five minutes. When it works again, 30 people are waiting, so everyone waits three minutes. Customers give up after two minutes, walk out, and rejoin at the back. But their half-finished orders stay on the counter, and the cashier finishes every one of them, for people who have left.

The till is fine. The cashier is working flat out. Nobody is being served. And it will stay like that all day, because the work being done is always for someone who has already gone.

That is a **metastable failure**. Three parts:

- **Trigger:** the frozen till. It starts the trouble and then goes away.
- **Sustaining loop:** the thing that keeps it going. Here, customers rejoin and dead orders are still processed.
- **Vulnerable state:** the shop was fine at 6 of 10, but it was already in a position where a big enough push would not wear off.

Two words that matter in this repository:

- **Throughput** is how much work gets finished. In the stuck shop it is 100%.
- **Goodput** is how much *useful* work gets finished, in time for someone who still wants it. In the stuck shop it is zero.

Dashboards that show throughput, processor use or "queries per second" look healthy in a metastable failure. That is why these outages confuse people.

### Why it does not fix itself

Take the retry storm here. The database can serve at most 250 queries a second. Callers want 150 answers a second, and try up to 4 times each, giving up after 500 ms.

Healthy: 150 requests, 150 attempts, 60% busy. Fine.
Stuck: 150 requests, up to 600 attempts, 240% busy. The queue only grows. Every query is for a caller who left.

Both are stable. The same system, with the same load and no fault, sits happily in either one. Only a push moves it between them. The trigger is the push down. Recovery needs a push up.

### The other two loops

- **Cold cache.** The cache normally absorbs 90% or more of reads. It restarts empty. Now 450 reads a second hit a database that can do 250. Answers take too long; the service gives up on them and *throws them away without caching them*. So the cache never fills, so every read hits the database. **There are no retries in this scenario at all**, which is why a retry budget cannot help.
- **Stale queue.** A worker is down for five seconds. Jobs pile up in a durable queue. It comes back and takes the oldest first, which are already too late. While it does those, the newer ones become too late. Callers resubmit. The queue is in the database, so **restarting every process does not clear it**.

## 2. What the controller does

It never learns which of these happened. It follows one procedure, the same one a careful operator would:

1. **WATCH.** Are most answers late, for a full second? And does the backend's own data agree? If either is no, do nothing.
2. **DRAIN.** Admit only a trickle (10 a second). Tell services to skip work whose caller has already given up.
3. **PROBE.** Look at the trickle. If it still fails with no load and an empty queue, the original fault is still there: wait. If it succeeds, the fault is gone and load was the problem.
4. **RAMP.** Let more in while answers stay fast. If they slow down, cut back. If it collapses, go back to DRAIN.
5. When nothing has been refused for two seconds, let go completely.

Step 3 is the idea to remember. **From metrics alone you cannot tell "the fault is still here" from "the fault is gone but we are stuck".** They look the same: everything is late. The only way to find out is to change something and see what happens. This is diagnosis by experiment.

## 3. Reading the code

In this order. Each file is short.

1. [src/lib/config.ts](src/lib/config.ts): every number that defines the system. Work out the capacities yourself: 10 connections at 40 ms each.
2. [src/services/catalog.ts](src/services/catalog.ts): find the line where a late database answer is thrown away (`Promise.race`), and the line where cache filling is skipped because of it. That is the whole cold-cache failure.
3. [src/services/worker.ts](src/services/worker.ts): `CLAIM` takes the oldest job. `EXPIRE` is the only statement that discards work; read its `WHERE` clause closely.
4. [src/services/edge.ts](src/services/edge.ts): one admission decision per request, then honest counting. `good` and `bad` are decided by the caller's deadline, not by whether the backend finished.
5. [src/services/policies.ts](src/services/policies.ts): all the competing fixes, side by side.
6. [src/controller/brain.ts](src/controller/brain.ts): the state machine. It is a pure function of time and metrics: no network, no clock of its own. That is why it can be tested in milliseconds.
7. [src/controller/main.ts](src/controller/main.ts): polling and sending. Note what is *not* in its inputs.
8. [src/lib/lease.ts](src/lib/lease.ts): 25 lines that decide what happens when the controller dies.
9. [src/harness/scenarios.ts](src/harness/scenarios.ts): the real faults.
10. [src/harness/judge.ts](src/harness/judge.ts): how "recovered" is decided. The controller has no say in it.


## 4. The decisions, and what else could have been done

Each has a scored record. Read the record, then argue the other side out loud. If you can only defend the winner, you do not understand the choice yet.

| Decision | Main alternative | Why not | When I would change my mind |
|---|---|---|---|
| [One generic loop](docs/decisions/001-kind-of-controller.md) | one rule per cause | a rule only helps with a cause someone already thought of | if one cause explained almost every outage |
| [Test whether the fault is gone](docs/decisions/002-is-the-fault-gone.md) | wait a fixed time | too short relapses, too long wastes work | if the fault had a health check you could trust |
| [Limits that expire](docs/decisions/003-controller-failure.md) | limits stay until removed | a crashed controller would keep the site throttled | if the controller often took longer than 2 s to restart |
| [Fixed query cost](docs/decisions/004-fixed-query-cost.md) | real processor-heavy queries | capacity would change with laptop temperature, so policies could not be compared | on a dedicated machine |
| [Publish the rival's win](docs/decisions/005-action-after-tester.md) | drop that baseline | an experienced reader would ask about it in the first minute | never |

Smaller choices that matter, and where they live:

- **Cut to a share of what was *answered*, not of what was *admitted*** ([brain.ts](src/controller/brain.ts), `ramp`). During a collapse the admitted number is large and means nothing. The first version cut from the admitted rate, overshot on a cold cache and collapsed a second time.
- **One cut, then wait two deadlines.** Requests already inside come back late whatever you do. A controller that reacts to them again cuts for the same mistake twice.
- **The backend must agree, and silence is not agreement** (`backendAgrees`). An earlier version read "the backend did no work" as a problem. A tester used that to make a healthy cached site drop to 6%.
- **The minimum queue age over a second, not the average.** A busy queue is empty now and then. A stuck one never is. This comes from CoDel and from the original metastability paper.
- **Expired jobs are marked, not deleted** ([worker.ts](src/services/worker.ts), `EXPIRE`). If the rule is ever wrong, the work can be replayed.

### What the measurements taught

Five results that are easy to guess wrong. Each is in the [report](results/report.html).

- **A restart is itself a small outage.** It recovered 1 of 15 stuck runs. While the services restart, every caller fails and retries, and they all come back together. It also empties the cache, and it cannot touch a queue that lives in the database. An operator who restarts with traffic blocked is doing something different, and that was not tested.
- **Two halves that each do nothing.** Clearing expired work alone recovered 0 of 15 runs. The controller without it also recovered 0 of 15. Clearing makes room, limiting stops the room from filling again. You need both.
- **Being careful has a price.** Letting everybody back at once was *faster* for the retry storm and the stale queue. Once the queue is clean, those systems can take full load at once. A cold cache cannot: there the same shortcut collapsed again and again. The controller goes slowly because it does not know which case it is in. That is the cost of not knowing the cause.
- **Slow is not stuck.** The static concurrency limit and the circuit breaker look like failures after 20 seconds. Watched for 90, they recovered all three (one run each). Always ask how long the experiment lasted.
- **"Not broken" and "safe" are different.** A surge with no fault at all left the system stuck in 2 of 3 runs with no policy. At 52% of capacity it looked comfortable.

## 5. Exercises

Predict first and write the prediction down. That is where the learning is. Answers are in [section 8](#8-exercise-answers).

Exercises 1 to 5 change one line, then watch the system with **no** controller unless stated. After each one, undo it with `git checkout src`.

**1. How little load is enough?** In [scenarios.ts](src/harness/scenarios.ts), change the reads of `retry-storm` from `rps: 150` to `rps: 55`. Four attempts each makes 220 attempts a second, *below* the database's 250. Does it still get stuck? Then try `rps: 30`.
```bash
OBSERVE_MS=90000 node tests/failure/unfriendly.ts retry-storm none 1
```

**2. Fewer retries.** Back at 150 requests a second, change `attempts: 4` to `attempts: 2`. One retry sounds harmless. Is it?

**3. Serve the newest first.** In [catalog.ts](src/services/catalog.ts), change `queue.shift()` to `queue.pop()`. One word. What happens to the retry storm? Who pays for it?

**4. Stop wasting late answers.** In [catalog.ts](src/services/catalog.ts), a late database answer never reaches the cache. Make it go there: after `fromDatabase` returns, `PUT` the value into the cache even if the caller has gone. Run `cold-cache` with no controller.

**5. A bigger trickle.** In [brain.ts](src/controller/brain.ts), change `probeRate: 10` to `200`. Faster recovery, or worse? Run `retry-storm,cold-cache controller`.

**6. Break a promise.** In [worker.ts](src/services/worker.ts), delete `AND deadline_at IS NOT NULL` from `EXPIRE`. Does any behaviour change? Does a test fail? Now replace the last condition so jobs *without* a deadline are discarded too, and run `npm run test:integration`.

**7. Kill the controller at the worst moment.** Read `a killed controller` in [controller-faults.test.ts](tests/failure/controller-faults.test.ts). Before running it: how many seconds until the last limit is gone, and is the system then healthy or stuck?

**8. On paper.** You have four edge machines instead of one, each running this admission code. The controller sends each of them "200 per second". What goes wrong? Give two fixes and one disadvantage of each.

## 6. Interview questions

Try to answer out loud before reading.

**1. What is a metastable failure?**
A system that stays down after the cause is removed, because extra work created during the fault is enough by itself to keep it down. Same load, same code, two stable states: healthy and stuck.

**2. How is it different from plain overload?**
In plain overload the normal demand is above capacity, and it ends when demand falls. Here the normal demand is well *below* capacity (60% in the retry scenario). The excess is created by the failure itself.

**3. Your dashboards show the database at 100% and thousands of completed queries. Is it healthy?**
Not necessarily. That is throughput. Ask how many of those answers arrived before the caller gave up. In the stuck runs here that number is zero.

**4. How does your controller know the original fault is gone?**
It cannot read that from metrics, so it tests it. It cuts traffic to a trickle, waits until the queue is fresh, and checks whether the trickle succeeds. Success with little load means load was the problem.

**5. What if the trickle succeeds but the dependency only fails under load?**
Then it enters the ramp, sees answers slow down, and cuts back to what the system can take. It may settle below full traffic or cycle. It does not fix that dependency. The dangerous case is a fault that never ends while part of the traffic still works. There the controller lost 96% of reads, the affected kind, and doing nothing lost 46%, because it judges the flow as a whole and holds everything at the trickle. A fix would be to judge each kind of request separately; that is not built.

**6. Why not just add a retry budget?**
Do add one: it is cheap prevention. Switched on from the start, it stopped the retry storm and the stale queue from lasting, though slowly. But it cannot help when there are no retries (cold cache), and once the system was stuck it recovered 0 of 15 runs: removing retries does not remove a queue already full of dead work.

**7. Why not simply restart everything?**
Here it recovered 1 of 15 stuck runs. It clears in-memory queues, but it empties the cache, does not touch a durable queue, and is itself a short outage: every caller fails and they all return together. Be fair about the limit of that result: traffic was not blocked during the restart. Blocking it, restarting, then letting people back slowly is close to what the controller does, and I did not measure it.

**8. Hostile: your own data shows that dropping expired work and limiting concurrency locally beats your controller. Why does it exist?**
Correct, and the README says so in its first paragraph. On these failures, local limits plus deadlines are faster and lose less, and they need no central component. The controller also needs hooks in the same places, so "for when you cannot change the services" would be a poor excuse. What the project shows is narrower: one loop with generic signals, not told the cause, does recover from different causes, and here is exactly what that costs compared with doing it locally. I would build the local version first. I did not test running both together, so I make no claim about that.

**9. Hostile: `pg_sleep` is not a real workload.**
Agreed, for the time per query. Connections, locks, queues, processes and faults are real; the time per query is fixed. I chose that so capacity is the same in every run and policies can be compared. Real queries slow each other down under load, which this does not show. It is in the limits section.

**10. Hostile: you tuned your controller on the same three failures you test on.**
Yes, on different random seeds. That is why there are held-out failures written by an independent tester, and their results are reported whatever they are: it recovered one and failed the other. Be precise if pressed: the tester ran the controller's *first* version on them before its one revision. No setting was chosen using them, but they were not completely unseen either.

**11. Hostile: AI wrote this. What did you do?**
Answer truthfully about your own part. Then show understanding: change a number in `config.ts`, predict the result, and run it. Exercise 1 is good practice for this.

**12. What happens if the controller crashes while it is refusing 95% of traffic?**
Every limit is a two-second lease. Without renewal it disappears and the system behaves as if there were no controller. A replacement sees no saved state; it reads the limit still in force and continues from the trickle.

**13. Why is a lease better than a "remove limits" call on shutdown?**
A crash, a network cut or a frozen process never makes that call. A lease needs nothing from the failed side.

**14. Two controllers run at once after a bad deploy. What happens?**
Each command carries the controller's start time. Services refuse commands older than the newest they have seen, so the later one wins. Two weak points: the start time comes from the machine's clock, so with badly skewed clocks the wrong one could win, and two controllers started in the same millisecond would both be obeyed. A number handed out by the database would fix both.

**15. How do you avoid acting when the system is just busy?**
Four rules together: most answers must be late, not some; for a full second; with the backend's own numbers agreeing; and the queue-age signal uses the *minimum* over that second. A busy queue is briefly empty now and then. A stuck one never is.

**16. Your metrics pipeline lies. What does the controller do?**
Impossible values (negative, NaN, going backwards, not advancing) mean no new action. If only the edge is wrong, the backend disagrees and nothing happens. If both are wrong in the same way, it would cut healthy traffic. That is not handled, and an operator would have to stop it.

**17. Is it safe to delete queued jobs automatically?**
Only work with a stated deadline that has already passed, and it is marked `expired`, not deleted, so it can be inspected or replayed. Jobs without a deadline are never touched. If your jobs do not carry deadlines, you cannot do this safely.

**18. Why open-loop load? Why does that matter so much?**
A closed-loop generator waits for an answer before sending the next request, so it slows down when the system does. That hides the failure completely. Real users do not coordinate like that.

**19. How would this change at real scale?**
Several edge machines would have to share the limit; metrics would arrive seconds late, so ticks and leases must be longer; and shedding should prefer unimportant traffic. None of that is built or measured here.

**20. How do you know the failure is real and not a bug in your test?**
The control run: the same lock with retries switched off recovers alone. Only the retries differ, so the retries are what keeps the other one down. It took 10 to 13 seconds in five runs out of five, which is only the time needed to work through the queue.

## 7. Say it in two minutes

> Some outages carry on after the cause is fixed. AWS had one in October 2025: the database came back, but a service that managed servers stayed stuck, because it was buried in work that timed out before it finished.
>
> I built a small system that fails the same way, using real processes and a real PostgreSQL. A table lock, a cache restart and a worker crash each push it over. I remove the fault completely, and it still answers nobody.
>
> Then I asked whether one controller could recover it without being told which of the three had happened. The hard part is that "still broken" and "fixed but stuck" look identical in the metrics. So the controller runs an experiment: it cuts traffic to a trickle, clears work nobody is waiting for, and looks at whether the trickle succeeds. If it does, it lets traffic back in while answers stay fast.
>
> I compared it with the usual fixes, each tuned first. The controller recovered all three every time, in about 4 to 9 seconds, and lost 19 to 33 percent of the affected requests in the 20 seconds I watched. Doing nothing lost all of them. By affected I mean the kind of traffic that failure hits, reads or jobs; the other kind mostly kept working. A full restart worked once in fifteen runs.
>
> The most useful result was one against me: limits and deadline checks inside each service recovered faster and lost 10 percent of them at most. So my advice is to put deadlines and local limits in every service first. What I took from building the controller is how to tell a broken system from a stuck one, and how to compare fixes without fooling myself.


## 8. Exercise answers

The numbers come from running each change twice on the machine described in the report ([raw output](results/exercises.txt)). Losses count only the kind of traffic the failure hits, which is reads in all five. Yours will differ a little.

**1.** At 55 it stays stuck: 0% answered for the whole 90 seconds, although it was perfectly healthy at 55 before the fault. At 30 it recovers alone at once. The 250 is the best case on paper. How fast `lock-no-retries` clears its queue shows about 205 to 225 a second in practice, so 220 attempts leave nothing over to shrink the queue. Two lessons: measure capacity instead of calculating it, and count load with every retry included (at 30 that is 120 a second).

**2.** Not harmless: it stays stuck, with 0% answered. One retry still makes 300 attempts a second, which is over capacity. What matters is not whether the number of retries sounds small, but demand times attempts compared with what the database can really do.

**3.** It recovers by itself, and every request in the measured period is answered. The newest request still has a caller waiting, so the work is useful again. The oldest requests pay: they wait at the bottom until they expire. That is unfair in normal times, which is why real systems switch to newest-first only when the queue has become old.

**4.** It recovers by itself in about 12 seconds, with about 94% answered in the longer time watched. Late answers now fill the cache, so each one takes load off the database. A small fix in the right place is only a little slower than the controller (about 9 seconds). But it works because someone found this cause; it does nothing for the other two failures.

**5.** Clearly better in both. The retry storm recovers in 2.25 s instead of 4.25 s and loses about 8% instead of 19%. The cold cache takes 5.25 s instead of 9.25 s and loses 19% instead of 33%. So the published setting is not the best one: only the speed of growth was tuned, never the trickle. I did not change it afterwards, because that would be tuning on the test. It has a cost: 200 a second is close to this database's full capacity, and would overload a smaller or half-broken system. Local overload control still loses less (2.5% and 10%). A sensible next step would be to start the trickle at a share of the traffic that was last answered in time.

**6.** Nothing changes and no test fails, and that is correct. In SQL, `NULL < now` is not true, so jobs without a deadline were already safe; the clause only states the intention for the reader. The second change is the dangerous one: `only expired jobs are discarded` fails at once. `npm run mutation` does this kind of thing for every promise in the design: it breaks the code on purpose and checks that a named test notices.

**7.** At most two seconds, because that is the lease; the test allows 2.5. Afterwards the system is as it would have been without a controller, which here means it is likely to be stuck again. That is the deliberate trade: a dead controller must never be the *reason* the site is down. The replacement in the next test finds the limit still in force and finishes the job.

**8.** Together they admit 800 a second, four times what the controller meant. Fix one: divide the number by the count of edge machines. Simple, but wrong when traffic is uneven or a machine has just died. Fix two: keep one shared counter, for example in Redis. Exact, but every request now depends on one more thing during an outage, which is the worst time to add a dependency. Many real systems take the first and accept the error, because the controller will notice the result and correct it on the next tick.

## 9. For a resume

Personal project. Only measured numbers.

- Built a fault-injection testbed (TypeScript, PostgreSQL, separate processes) that reproduces three outages which outlast their cause; without action, 15 of 15 runs stayed down after the fault was removed.
- Designed a recovery controller that is not told the cause and recovered 15 of 15 runs in 4 to 9.5 seconds, with limits that expire within 2 seconds if the controller itself dies.
- Compared it with six common fixes over 5 runs per case and published where it loses: local overload control lost 2 to 10% of the affected kind of requests (reads or jobs) against the controller's 19 to 33%.

## 10. Where to read next

- Bronson et al., [Metastable Failures in Distributed Systems](https://sigops.org/s/conferences/hotos/2021/papers/hotos21-s11-bronson.pdf), 2021. Eight pages. Start here.
- Huang et al., [Metastable Failures in the Wild](https://www.usenix.org/system/files/osdi22-huang-lexiang.pdf), 2022. Real incidents, reproduced.
- AWS, [Summary of the October 2025 disruption](https://aws.amazon.com/message/101925/). Read it looking for the moment the trigger ended.
- Google SRE book, [Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/). How people do this by hand.
