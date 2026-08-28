/**
 * Token buckets, one set per connection.
 *
 * The 2023 server had no limits of any kind. A single socket could post challenges in a
 * loop, flood a match's chat, or — worst, because each one costs the server a PBKDF2
 * derivation — hammer the login path.
 *
 * A bucket refills continuously rather than in windows, so a burst is allowed but a
 * sustained rate is not, which is the shape real play has: a flurry of moves in a time
 * scramble is fine, ten moves a second forever is not.
 */

export interface BucketSpec {
  /** Maximum burst. */
  readonly capacity: number;
  /** Sustained rate, in tokens per second. */
  readonly perSecond: number;
}

export class Bucket {
  private tokens: number;
  private updatedAt: number;

  constructor(private readonly spec: BucketSpec, now = Date.now()) {
    this.tokens = spec.capacity;
    this.updatedAt = now;
  }

  /** Spend one token. Returns false when the bucket is empty. */
  take(now = Date.now(), cost = 1): boolean {
    this.tokens = Math.min(
      this.spec.capacity,
      this.tokens + ((now - this.updatedAt) / 1000) * this.spec.perSecond,
    );
    this.updatedAt = now;

    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

/**
 * What each class of action costs. Deliberately per-class rather than one global limit:
 * a player in a time scramble sends moves far faster than they send anything else, and a
 * single shared budget would either throttle them or leave the expensive paths open.
 */
export const LIMITS = {
  /** Everything, as a backstop — this is the one that stops a raw flood. */
  packet: { capacity: 60, perSecond: 20 },
  /** Fast, because time scrambles are real. Still far above human speed. */
  move: { capacity: 20, perSecond: 8 },
  chat: { capacity: 6, perSecond: 0.5 },
  challenge: { capacity: 6, perSecond: 0.2 },
  subscribe: { capacity: 40, perSecond: 4 },
  rename: { capacity: 4, perSecond: 0.05 },
  /** Strictest of all: each attempt costs a ~60ms key derivation. */
  auth: { capacity: 5, perSecond: 0.05 },
} as const satisfies Record<string, BucketSpec>;

export type LimitName = keyof typeof LIMITS;

/** The set of buckets belonging to one connection. */
export class Limiter {
  private readonly buckets = new Map<LimitName, Bucket>();

  constructor(private readonly specs: Record<LimitName, BucketSpec> = LIMITS) {}

  allow(name: LimitName, now = Date.now()): boolean {
    let bucket = this.buckets.get(name);
    if (!bucket) {
      bucket = new Bucket(this.specs[name], now);
      this.buckets.set(name, bucket);
    }
    return bucket.take(now);
  }
}
