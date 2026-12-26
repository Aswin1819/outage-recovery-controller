# 001: What kind of controller

**Context.** The system is stuck and the cause is unknown. What should decide the recovery actions?

Options:

- **A. One rule per cause.** Detect "retry storm" or "cold cache", then run the matching fix. Clear and fast when it recognises the case, useless when it does not.
- **B. One generic loop.** Cut load, clear expired work, test with a trickle, readmit while healthy. Same steps for every cause. Slower than the ideal fix for any single cause.
- **C. Learned policy.** Train a model to shed load. Exists already (PolicyShedder, 2023). Hard to explain and to test for safety.
- **D. Local overload control only.** Every service limits its own concurrency and drops expired work. No central component. This is the strongest rival.

| Criterion | Weight | A | B | C | D |
|---|---|---|---|---|---|
| Solves the core problem | 3 | 2 | 4 | 3 | 4 |
| Learning value | 3 | 3 | 5 | 3 | 3 |
| Correctness and safety | 3 | 3 | 4 | 2 | 4 |
| Originality | 2 | 2 | 3 | 2 | 1 |
| Simplicity | 2 | 3 | 3 | 1 | 5 |
| Runs on this machine | 2 | 5 | 5 | 2 | 5 |
| **Total** | | **44** | **61** | **34** | **55** |

**Decision:** B, and D becomes a baseline because it could win.

**What would change it:** if D matches B on every measurement, the honest advice is to use D and not run a central controller.
