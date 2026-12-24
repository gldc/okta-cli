export interface RateLimiter {
  // Takes one call from the budget. Returns 0 if it may run, else the seconds to wait.
  take(): number;
}

// Token bucket: up to `perMinute` calls at once, refilled evenly over a minute.
export function rateLimiter(perMinute: number, now: () => number = () => performance.now()): RateLimiter {
  const perMs = perMinute / 60_000;
  let tokens = perMinute;
  let last = now();
  return {
    take() {
      const t = now();
      tokens = Math.min(perMinute, tokens + (t - last) * perMs);
      last = t;
      if (tokens >= 1) {
        tokens -= 1;
        return 0;
      }
      return Math.max(1, Math.ceil((1 - tokens) / perMs / 1000));
    },
  };
}
