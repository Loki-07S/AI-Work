type Bucket = {
  timestamps: number[];
};

const g = globalThis as unknown as {
  __aiworkRateLimits?: Map<string, Bucket>;
};

function store(): Map<string, Bucket> {
  if (!g.__aiworkRateLimits) {
    g.__aiworkRateLimits = new Map();
  }
  return g.__aiworkRateLimits;
}

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now()
): { allowed: boolean; retryAfterSec: number } {
  const map = store();
  const bucket = map.get(key) ?? { timestamps: [] };
  const cutoff = now - windowMs;
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);

  if (bucket.timestamps.length >= limit) {
    const oldest = bucket.timestamps[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    map.set(key, bucket);
    return { allowed: false, retryAfterSec };
  }

  bucket.timestamps.push(now);
  map.set(key, bucket);
  return { allowed: true, retryAfterSec: 0 };
}

export function clearRateLimitsForTest(): void {
  store().clear();
}
