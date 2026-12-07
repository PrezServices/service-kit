import type { RateLimit } from "../../http/rate-limit.ts";
import type { Clock } from "../../jobs/clock.ts";

export interface MemoryRateLimitOptions {
  readonly clock: Clock;
  /** Attempts one key may make in a window. 20 unless given. */
  readonly limit?: number;
  /** Length of a window in milliseconds. 60 s unless given. */
  readonly windowMs?: number;
}

interface Window {
  readonly startedAt: number;
  readonly used: number;
}

/**
 * A fixed window per key. A key's window opens at its first attempt and holds `limit` attempts
 * until `windowMs` after that, then the next attempt opens a new one. The clock is the injected one,
 * so a test moves time and the count is exact, where the Workers binding is approximate.
 */
export const createMemoryRateLimit = (options: MemoryRateLimitOptions): RateLimit => {
  const limit = options.limit ?? 20;
  const windowMs = options.windowMs ?? 60_000;
  const windows = new Map<string, Window>();
  return {
    allow: (key) => {
      const now = Date.parse(options.clock.now());
      const held = windows.get(key);
      const open = held !== undefined && now - held.startedAt < windowMs ? held : undefined;
      const used = open?.used ?? 0;
      if (used >= limit) {
        return Promise.resolve(false);
      }
      windows.set(key, { startedAt: open?.startedAt ?? now, used: used + 1 });
      return Promise.resolve(true);
    },
  };
};
