export const MAX_LEASE_MS = 2000;

/**
 * A control value that expires. The controller must keep renewing it, so a crashed controller
 * cannot leave the system throttled. Expiry uses the monotonic clock, so clock changes cannot
 * extend it. `epoch` fences off an older controller instance.
 */
export class Leased<T> {
  private value: T;
  private readonly idle: T;
  private expiresAt = 0;
  private epoch = 0;

  constructor(idle: T) { this.idle = idle; this.value = idle; }

  set(value: T, leaseMs: number, epoch: number, now = performance.now()): boolean {
    if (!Number.isFinite(leaseMs) || leaseMs <= 0 || leaseMs > MAX_LEASE_MS) return false;
    if (!Number.isFinite(epoch) || epoch < this.epoch) return false;
    this.epoch = epoch;
    this.value = value;
    this.expiresAt = now + leaseMs;
    return true;
  }

  get(now = performance.now()): T { return now < this.expiresAt ? this.value : this.idle; }
}
