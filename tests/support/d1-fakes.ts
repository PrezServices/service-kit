import { vi } from "vitest";
import type { D1Binding, D1Session } from "../../src/core/d1/database.ts";

/** A promise that settles when the test says so, to stand in for a D1 call. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

export const deferred = <T>(): Deferred<T> => {
  const settle: { resolve?: (value: T) => void; reject?: (reason: unknown) => void } = {};
  const promise = new Promise<T>((resolve, reject) => {
    settle.resolve = resolve;
    settle.reject = reject;
  });
  return {
    promise,
    resolve: (value) => settle.resolve?.(value),
    reject: (reason) => settle.reject?.(reason),
  };
};

/** What a rejected promise rejected with, once the fake timers have run as far as `ahead` says. */
export const outcome = async (promise: Promise<unknown>, ahead = 0): Promise<unknown> => {
  const settled = promise.then(
    () => "resolved",
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(ahead);
  return settled;
};

/** A statement as a test calls it. `prepare` hands one back as `unknown`, because it is D1's own type. */
export interface TestStatement {
  readonly run: (...args: unknown[]) => Promise<unknown>;
  readonly all: (...args: unknown[]) => Promise<unknown>;
  readonly raw: (...args: unknown[]) => Promise<unknown>;
  readonly first: (...args: unknown[]) => Promise<unknown>;
  readonly bind: (...values: unknown[]) => TestStatement;
}

const statementMethods = ["run", "all", "raw", "first", "bind"] as const;

const isStatement = (value: unknown): value is TestStatement =>
  typeof value === "object" &&
  value !== null &&
  statementMethods.every((name) => typeof Reflect.get(value, name) === "function");

/** `value` as a statement, or a failure that says it is not one. */
export const statementOf = (value: unknown): TestStatement => {
  if (!isStatement(value)) {
    throw new TypeError("The value is not a D1 statement.");
  }
  return value;
};

const never = () => deferred<never>().promise;

const hungStatement = (): TestStatement => {
  const statement: TestStatement = {
    run: never,
    all: never,
    raw: never,
    first: never,
    bind: () => statement,
  };
  return statement;
};

/** A D1 binding whose every call, on the primary or on a session it starts, never settles. */
export const hungBinding = (): D1Binding => {
  const session: D1Session = { prepare: hungStatement, batch: never, getBookmark: () => null };
  return { prepare: hungStatement, batch: never, withSession: () => session };
};
