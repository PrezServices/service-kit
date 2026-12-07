import { describe, expect, it } from "vitest";
import { createWorkersRateLimit } from "../../src/core/adapters/workers/rate-limit.ts";

describe("the Workers rate-limit adapter", () => {
  it("asks the binding about the key it was given and nothing else", async () => {
    const asked: unknown[] = [];
    const rateLimit = createWorkersRateLimit({
      limit: (options) => {
        asked.push(options);
        return Promise.resolve({ success: true });
      },
    });
    await rateLimit.allow("end-user-1");
    expect(asked).toEqual([{ key: "end-user-1" }]);
  });

  it.each([
    [true, true],
    [false, false],
  ])("answers %s when the binding says success is %s", async (success, expected) => {
    const rateLimit = createWorkersRateLimit({ limit: () => Promise.resolve({ success }) });
    expect(await rateLimit.allow("caller")).toBe(expected);
  });

  it("lets the binding's failure out, so the request fails rather than skips the limit", async () => {
    const rateLimit = createWorkersRateLimit({
      limit: () => Promise.reject(new Error("The binding is down.")),
    });
    await expect(rateLimit.allow("caller")).rejects.toThrow("The binding is down.");
  });
});
