/**
 * The only things the controller may see. Every component reports the same generic shape:
 * how much finished in time, how much finished too late, and how old the waiting work is.
 * Nothing here says why.
 */
export interface EdgeFlowMetrics {
  offered: number;   // attempts that arrived
  shed: number;      // attempts refused by the edge
  good: number;      // finished inside the caller's deadline
  bad: number;       // timed out or failed after being admitted
  latencySumMs: number; // over good + bad
  inflight: number;
  rate: number | null;  // limit currently in force, null = open
}
export interface EdgeMetrics { seq: number; ts: number; flows: Record<string, EdgeFlowMetrics> }

export interface QueueMetrics {
  seq: number;
  ts: number;
  flow: string;
  queueDepth: number;
  oldestAgeMs: number;
  doneInTime: number;
  doneLate: number;
  dropped: number;   // expired work removed without running it
}
