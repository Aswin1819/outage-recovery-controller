# 003: What happens when the controller fails

**Context.** A component that can refuse most traffic is itself a way to cause an outage.

Options:

- **A. Limits stay until changed.** A crash during recovery leaves the site throttled.
- **B. Limits expire unless renewed (leases).** A crash returns the system to having no controller. If that happens mid-recovery the system may collapse again.
- **C. Two controllers with leader election.** Survives one crash; adds a consensus dependency to the thing meant to work during outages.

| Criterion | Weight | A | B | C |
|---|---|---|---|---|
| Solves the core problem | 3 | 2 | 4 | 4 |
| Learning value | 3 | 1 | 4 | 4 |
| Correctness and safety | 3 | 1 | 5 | 4 |
| Originality | 2 | 1 | 2 | 2 |
| Simplicity | 2 | 5 | 4 | 1 |
| Runs on this machine | 2 | 5 | 5 | 3 |
| **Total** | | **34** | **61** | **48** |

**Decision:** B, plus a start-time number (epoch) so a leftover old controller cannot override its replacement. A restarted controller keeps no saved state: it sees the limit still in force and continues.

**What would change it:** if controller restarts took much longer than the 2 s lease, a standby would be worth its complexity.
