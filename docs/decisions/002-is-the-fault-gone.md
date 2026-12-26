# 002: How to know the original fault is gone

**Context.** Readmitting traffic while the fault is still present wastes the recovery. But a present fault and a stuck system produce the same metrics.

Options:

- **A. Watch the suspected dependency's health check.** Needs to know which dependency, which means knowing the cause.
- **B. Wait a fixed time.** Simple; wrong in both directions.
- **C. Test it.** Hold traffic at a trickle with fresh queues. If the trickle succeeds, load was the problem and the fault is gone. If not, keep waiting.

| Criterion | Weight | A | B | C |
|---|---|---|---|---|
| Solves the core problem | 3 | 2 | 2 | 5 |
| Learning value | 3 | 2 | 1 | 5 |
| Correctness and safety | 3 | 3 | 2 | 4 |
| Originality | 2 | 1 | 1 | 4 |
| Simplicity | 2 | 3 | 5 | 4 |
| Runs on this machine | 2 | 5 | 5 | 5 |
| **Total** | | **39** | **37** | **68** |

**Decision:** C.

**Cost:** during a *partial* fault, where some requests would still succeed, the trickle refuses them. That loss is real.

**What would change it:** a dependency that fails only under load would pass the trickle test and fail in the ramp. The ramp then backs off, but it could cycle.
