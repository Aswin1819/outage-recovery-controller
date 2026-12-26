# 004: Where the capacity limit comes from

**Context.** Policies can only be compared if capacity is the same in every run, on a laptop with other work going on.

Options:

- **A. Real processor-heavy queries.** Most realistic; capacity moves with temperature, power mode and other programs, and copies running side by side disturb each other.
- **B. A fixed wait inside PostgreSQL, with a limited number of connections.** Real connections, locks and queues, but the time per query is artificial. Repeatable, and several copies can run at once.
- **C. A simulator.** Fully repeatable, but this has been done several times already and proves nothing about real processes.

| Criterion | Weight | A | B | C |
|---|---|---|---|---|
| Solves the core problem | 3 | 4 | 4 | 1 |
| Learning value | 3 | 4 | 4 | 2 |
| Correctness and safety | 3 | 2 | 4 | 4 |
| Originality | 2 | 3 | 3 | 1 |
| Simplicity | 2 | 3 | 4 | 4 |
| Runs on this machine | 2 | 2 | 5 | 5 |
| **Total** | | **46** | **60** | **41** |

**Decision:** B, stated as the main simplification everywhere results are quoted.

**What would change it:** a dedicated machine. Real queries also slow *each other* down under load, which a fixed wait does not show and which would make the failures worse.
