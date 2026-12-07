import { describe, expect, it } from "vitest";
import { backoffSeconds } from "../../src/core/events/backoff.ts";

describe("backoffSeconds, decision table over how many sends had failed", () => {
  it.each([
    [0, 30],
    [1, 60],
    [2, 120],
    [3, 240],
    [4, 480],
    [5, 960],
    [6, 1920],
    [7, 3600],
    [8, 3600],
    [30, 3600],
    [2000, 3600],
  ])("after %i it waits %i seconds", (failures, seconds) => {
    expect(backoffSeconds(failures)).toBe(seconds);
  });
});
