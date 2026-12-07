import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Queryable } from "../../src/core/adapters/d1/database.ts";
import {
  D1TimeoutError,
  d1TimeoutMs,
  isD1Timeout,
  timed,
} from "../../src/core/adapters/d1/timeout.ts";
import { deferred, outcome, statementOf } from "../support/d1-fakes.ts";

const ms = 250;
const waitingMethods = ["run", "all", "raw", "first"] as const;

const hangs = () => deferred<unknown>().promise;

const fakeD1 = (answer: () => Promise<unknown>) => {
  const calls: { readonly name: string; readonly args: readonly unknown[] }[] = [];
  const statement = (sql: string, bound: readonly unknown[]): Record<string, unknown> => {
    const made: Record<string, unknown> = {
      sql,
      bound,
      bind: (...values: unknown[]) => {
        calls.push({ name: "bind", args: values });
        return statement(sql, values);
      },
    };
    for (const name of waitingMethods) {
      made[name] = (...args: unknown[]) => {
        calls.push({ name, args });
        return answer();
      };
    }
    return made;
  };
  const batches: (readonly unknown[])[] = [];
  const handle: D1Queryable = {
    prepare: (query) => {
      calls.push({ name: "prepare", args: [query] });
      return statement(query, []);
    },
    batch: (statements) => {
      batches.push(statements);
      return answer();
    },
  };
  return { handle, calls, batches };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("D1TimeoutError", () => {
  it("names the wait and holds no statement", () => {
    const error = new D1TimeoutError(ms);
    expect(error.name).toBe("D1TimeoutError");
    expect(error.timeoutMs).toBe(ms);
    expect(error.message).toBe("A D1 call did not settle within 250 ms.");
    expect(error).toBeInstanceOf(Error);
  });

  it("is five seconds by default", () => {
    expect(d1TimeoutMs).toBe(5000);
  });
});

describe("isD1Timeout, decision table over what was thrown", () => {
  const timeout = new D1TimeoutError(ms);
  it.each([
    ["the timeout itself", timeout, true],
    ["a query error that wraps it", new Error("Failed query: SELECT 1", { cause: timeout }), true],
    [
      "a query error that wraps one that wraps it",
      new Error("outer", { cause: new Error("inner", { cause: timeout }) }),
      true,
    ],
    ["a query error that wraps another failure", new Error("q", { cause: new Error("x") }), false],
    ["an error with no cause", new Error("plain"), false],
    ["a TypeError", new TypeError("nope"), false],
    ["a string", "A D1 call did not settle within 250 ms.", false],
    ["undefined", undefined, false],
    ["null", null, false],
  ])("%s gives %s", (_name, thrown, expected) => {
    expect(isD1Timeout(thrown)).toBe(expected);
  });
});

describe("timed statements", () => {
  it.each(waitingMethods)("answers %s with what the database answered, in time", async (name) => {
    const { handle } = fakeD1(() => Promise.resolve({ rows: [1] }));
    const db = timed(() => handle, ms);
    const statement = statementOf(db.prepare("SELECT 1"));
    expect(await statement[name]("a", 2)).toEqual({ rows: [1] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers in time even when the call settles on the last millisecond", async () => {
    const slow = deferred<unknown>();
    const { handle } = fakeD1(() => slow.promise);
    const statement = statementOf(timed(() => handle, ms).prepare("SELECT 1"));
    const pending = outcome(statement.run());
    await vi.advanceTimersByTimeAsync(ms - 1);
    slow.resolve("just in time");
    expect(await pending).toBe("resolved");
    await vi.advanceTimersByTimeAsync(ms);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(waitingMethods)(
    "rejects %s with D1TimeoutError once the time is up, not before",
    async (name) => {
      const { handle } = fakeD1(hangs);
      const db = timed(() => handle, ms);
      const statement = statementOf(db.prepare("SELECT 1"));
      const pending = statement[name]();
      let early: unknown = "pending";
      const watch = pending.then(
        () => (early = "resolved"),
        (error: unknown) => (early = error),
      );
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(early).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await watch;
      expect(early).toBeInstanceOf(D1TimeoutError);
      expect(early).toMatchObject({ timeoutMs: ms });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("passes on what a call rejected with, as it is, and clears the timer", async () => {
    const failure = new Error("D1_ERROR: no such table");
    const { handle } = fakeD1(() => Promise.reject(failure));
    const statement = statementOf(timed(() => handle, ms).prepare("SELECT 1"));
    expect(await outcome(statement.all())).toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a call that settles after the timeout, without an unhandled rejection", async () => {
    const late = deferred<unknown>();
    const { handle } = fakeD1(() => late.promise);
    const statement = statementOf(timed(() => handle, ms).prepare("SELECT 1"));
    expect(await outcome(statement.run(), ms)).toBeInstanceOf(D1TimeoutError);
    late.reject(new Error("too late"));
    await vi.advanceTimersByTimeAsync(ms);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the first answer when the call resolves late, after the timeout", async () => {
    const late = deferred<unknown>();
    const { handle } = fakeD1(() => late.promise);
    const statement = statementOf(timed(() => handle, ms).prepare("SELECT 1"));
    const pending = statement.run();
    const settled = outcome(pending, ms);
    expect(await settled).toBeInstanceOf(D1TimeoutError);
    late.resolve("too late");
    await vi.advanceTimersByTimeAsync(0);
    expect(await outcome(pending)).toBeInstanceOf(D1TimeoutError);
  });

  it("hands the SQL to prepare and the values to bind, and times what bind returns", async () => {
    const { handle, calls } = fakeD1(hangs);
    const db = timed(() => handle, ms);
    const bound = statementOf(db.prepare("SELECT ?")).bind(1, "a");
    expect(calls).toEqual([
      { name: "prepare", args: ["SELECT ?"] },
      { name: "bind", args: [1, "a"] },
    ]);
    expect(await outcome(bound.run(), ms)).toBeInstanceOf(D1TimeoutError);
  });

  it("hands each method the arguments it was called with, on the statement it came from", async () => {
    const { handle, calls } = fakeD1(() => Promise.resolve(null));
    const statement = statementOf(timed(() => handle, ms).prepare("SELECT a"));
    await statement.first("a");
    await statement.raw({ columnNames: true });
    expect(calls.slice(1)).toEqual([
      { name: "first", args: ["a"] },
      { name: "raw", args: [{ columnNames: true }] },
    ]);
  });

  it("rejects a method the statement does not have, instead of throwing out of the call", async () => {
    const db = timed(() => ({ prepare: () => ({}), batch: () => Promise.resolve([]) }), ms);
    const statement = statementOf(db.prepare("SELECT 1"));
    expect(await outcome(statement.run())).toEqual(new TypeError("A D1 value has no run method."));
  });

  it("reads the handle again on every call, so one timed binding follows the session that is current", async () => {
    const one = fakeD1(() => Promise.resolve("one"));
    const two = fakeD1(() => Promise.resolve("two"));
    let current: D1Queryable = one.handle;
    const db = timed(() => current, ms);
    const first = statementOf(db.prepare("A"));
    expect(await first.run()).toBe("one");
    current = two.handle;
    const second = statementOf(db.prepare("B"));
    expect(await second.run()).toBe("two");
    expect(one.calls.map(({ name }) => name)).toEqual(["prepare", "run"]);
    expect(two.calls.map(({ name }) => name)).toEqual(["prepare", "run"]);
  });
});

describe("timed batches", () => {
  it("hands the real batch the statements prepare made, not the wrappers around them", async () => {
    const { handle, batches } = fakeD1(() => Promise.resolve(["done"]));
    const db = timed(() => handle, ms);
    const a = db.prepare("A");
    const b = statementOf(db.prepare("B")).bind(1);
    expect(await db.batch([a, b])).toEqual(["done"]);
    const [handed] = batches;
    expect(handed).toHaveLength(2);
    expect(handed?.[0]).toMatchObject({ sql: "A", bound: [] });
    expect(handed?.[1]).toMatchObject({ sql: "B", bound: [1] });
    expect(handed?.[0]).not.toBe(a);
    expect(handed?.[1]).not.toBe(b);
  });

  it("passes on a statement it did not wrap, and a value that is not an object, as they are", async () => {
    const { handle, batches } = fakeD1(() => Promise.resolve([]));
    const own = { sql: "own" };
    await timed(() => handle, ms).batch([own, null, "text", 7]);
    expect(batches[0]).toEqual([own, null, "text", 7]);
    expect(batches[0]?.[0]).toBe(own);
  });

  it("rejects with D1TimeoutError once the time is up, not before, and clears the timer", async () => {
    const { handle } = fakeD1(hangs);
    const db = timed(() => handle, ms);
    let early: unknown = "pending";
    const watch = db.batch([db.prepare("A")]).then(
      () => (early = "resolved"),
      (error: unknown) => (early = error),
    );
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(early).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await watch;
    expect(early).toBeInstanceOf(D1TimeoutError);
    expect(early).toMatchObject({ timeoutMs: ms });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timer when the batch answers in time, and passes on a failure as it is", async () => {
    const ok = timed(() => fakeD1(() => Promise.resolve(["ok"])).handle, ms);
    expect(await ok.batch([])).toEqual(["ok"]);
    expect(vi.getTimerCount()).toBe(0);
    const failure = new Error("D1_ERROR: constraint");
    const bad = timed(() => fakeD1(() => Promise.reject(failure)).handle, ms);
    expect(await outcome(bad.batch([]))).toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });
});
