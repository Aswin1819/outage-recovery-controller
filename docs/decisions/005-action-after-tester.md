# 005: What to do when a rival wins

**Context.** Early tuning runs and the adversarial tests both showed *local overload control* (adaptive concurrency at the edge plus dropping expired work in every service) recovering faster than the controller, in every failure tried.

Options:

- **A. Remove that baseline.** The controller would then look like the best option. It would also be misleading: any experienced reader would ask about it.
- **B. Keep improving the controller until it wins.** Possible in part, but tuning against one rival on three scenarios mostly proves persistence.
- **C. Keep the result, fix real defects only, and say plainly when each approach is the right one.**

| Criterion | Weight | A | B | C |
|---|---|---|---|---|
| Solves the core problem | 3 | 1 | 4 | 4 |
| Learning value | 3 | 1 | 3 | 5 |
| Correctness and safety | 3 | 1 | 3 | 5 |
| Originality | 2 | 1 | 3 | 4 |
| Simplicity | 2 | 5 | 2 | 4 |
| Runs on this machine | 2 | 5 | 2 | 5 |
| **Total** | | **31** | **44** | **68** |

**Decision:** C.

**What would change it:** a realistic failure that local control cannot recover from but the controller can. None was found here.
