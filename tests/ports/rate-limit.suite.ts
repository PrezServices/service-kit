import { describe, expect, it } from "vitest";
import type { RateLimit } from "../../src/core/http/rate-limit.ts";
import { repeated } from "../support/repeated.ts";

const attempt = (limit: RateLimit, key: string, times: number): Promise<boolean[]> =>
  Promise.all(Array.from({ length: times }, () => limit.allow(key)));

/**
 * What every `RateLimit` does, whatever it counts with. It makes no assumption about time, so the
 * Workers binding, which counts per location, runs it as the memory adapter does. `limit` is the
 * number of attempts one key may make in a window, and `make` returns a limit nothing has used.
 */
export const rateLimitSuite = (name: string, limit: number, make: () => Promise<RateLimit>) => {
  describe(`the rate limit port on ${name}`, () => {
    it("lets a key attempt up to the limit", async () => {
      const rateLimit = await make();
      expect(await attempt(rateLimit, "caller-a", limit)).toEqual(repeated(limit, true));
    });

    it("refuses the attempt after the limit, and every one after it", async () => {
      const rateLimit = await make();
      await attempt(rateLimit, "caller-a", limit);
      expect(await attempt(rateLimit, "caller-a", 3)).toEqual([false, false, false]);
    });

    it("counts each key by itself", async () => {
      const rateLimit = await make();
      await attempt(rateLimit, "caller-a", limit + 1);
      expect(await rateLimit.allow("caller-b")).toBe(true);
    });

    it("lets as many keys through as there are keys, each once", async () => {
      const rateLimit = await make();
      const answers = await Promise.all(
        Array.from({ length: limit + 1 }, (_, index) => rateLimit.allow(`end-user-${index}`)),
      );
      expect(answers).toEqual(repeated(limit + 1, true));
    });
  });
};
