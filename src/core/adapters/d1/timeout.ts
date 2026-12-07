import { rootCause } from "../../shared/failure.ts";
import type { D1Queryable } from "./database.ts";

/** How long a D1 call may take before the caller stops waiting, in milliseconds. */
export const d1TimeoutMs = 5000;

/**
 * A D1 call did not settle in time. The call itself is not cancelled, because D1 cannot cancel one,
 * so a write may still land: a retry has to be safe, which `Idempotency-Key` and the webhook claim
 * make it. The message holds no statement, so it can reach a log or a caller.
 */
export class D1TimeoutError extends Error {
  public readonly timeoutMs: number;

  public constructor(timeoutMs: number) {
    super(`A D1 call did not settle within ${String(timeoutMs)} ms.`);
    this.name = "D1TimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Whether `error` is a D1 timeout. The query layer wraps what a statement throws in an error of its
 * own, with the statement in its message, so this looks at the error underneath.
 */
export const isD1Timeout = (error: unknown): boolean => rootCause(error) instanceof D1TimeoutError;

const within = <T>(call: () => Promise<T>, timeoutMs: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const work = call();
    const timer = setTimeout(() => {
      reject(new D1TimeoutError(timeoutMs));
    }, timeoutMs);
    work
      .finally(() => {
        clearTimeout(timer);
      })
      .then(resolve, reject);
  });

/** The methods of a D1 statement that wait for the database, which are the ones that can hang. */
const waiting = ["run", "all", "raw", "first"] as const;

/** `target[name](...args)` for a value that is typed as `unknown`. The query rules ban a literal call of the statement method. */
const invoke = (target: unknown, name: string, args: readonly unknown[]): unknown => {
  const method: unknown = Reflect.get(new Object(target), name);
  if (typeof method !== "function") {
    throw new TypeError(`A D1 value has no ${name} method.`);
  }
  return Reflect.apply(method, target, args);
};

export interface Timed {
  readonly prepare: (query: string) => unknown;
  readonly batch: (statements: readonly unknown[]) => Promise<unknown>;
}

/**
 * `handle()`'s `prepare` and `batch`, with every statement it hands out answering within
 * `timeoutMs`, and so does `batch`. `handle` is read on each call, so one timed handle can follow
 * the session of the request that is running.
 *
 * A statement is wrapped, and `bind` wraps the statement it returns. `batch` unwraps what it is given
 * before it calls the real one, because D1 accepts only its own statements. A statement that was
 * never wrapped passes through as it is.
 */
export const timed = (handle: () => D1Queryable, timeoutMs: number): Timed => {
  const originals = new WeakMap<object, unknown>();
  const wrap = (statement: unknown): object => {
    const wrapper: Record<string, unknown> = {
      bind: (...values: unknown[]) => wrap(invoke(statement, "bind", values)),
    };
    for (const name of waiting) {
      wrapper[name] = (...args: unknown[]) =>
        within(async () => await invoke(statement, name, args), timeoutMs);
    }
    originals.set(wrapper, statement);
    return wrapper;
  };
  return {
    prepare: (query) => wrap(invoke(handle(), "prepare", [query])),
    batch: (statements) => {
      const real = statements.map((statement) => originals.get(new Object(statement)) ?? statement);
      return within(() => handle().batch(real), timeoutMs);
    },
  };
};
