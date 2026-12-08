import type { Route } from "../core/schemas/route.ts";

/** What one check of the smoke printed, and what it reports when it failed. */
export interface Verdict {
  readonly line: string;
  readonly failure: string | undefined;
}

/** Which entry of the built worker a call goes through. */
export type Entry = "public" | "internal";

/**
 * What a service states a route answers to the smoke's empty call, by route name and entry. A route
 * or an entry it leaves out keeps the answer the kit expects of that kind of route.
 */
export type SmokeAnswers = Readonly<
  Record<string, { readonly public?: number; readonly internal?: number }>
>;

/** What a service's smoke scenario may use of the run it is part of. */
interface SmokeRun {
  /** Calls `route` on the built worker through `entry`, with every `:param` of its path set to a sample id. */
  readonly call: (
    entry: Entry,
    route: Route,
    init?: RequestInit,
    search?: string,
  ) => Promise<Response>;
}

/** The checks of a service's own routes, run after the kit's checks of the table. */
export type SmokeScenario = (run: SmokeRun) => Promise<Verdict[]>;

/**
 * The verdict on one answer: PASS when the status is `expected` and, when `parses` is given, the
 * body parses.
 */
export const judge = (
  label: string,
  response: Response,
  text: string,
  expected: number,
  parses?: (body: unknown) => boolean,
): Verdict => {
  const found =
    response.status === 404 && expected !== 404
      ? "404, missing from the built worker"
      : String(response.status);
  const line = `${response.status === expected ? "PASS" : "FAIL"} ${label} answered ${found}, expected ${expected}`;
  if (response.status !== expected) {
    return { line, failure: `${label} answered ${found}: ${text}` };
  }
  if (parses !== undefined && !parses(JSON.parse(text))) {
    return { line, failure: `${label} answered a body the contract refuses: ${text}` };
  }
  return { line, failure: undefined };
};

/**
 * The status the smoke expects of the empty call to a route of the table through `entry`: the one
 * the service states, else the kit's default. By default a public caller is answered 404 by an
 * internal route, 401 by a route that asks for a key, a signature or, for the contract route, an
 * `ownKey`, and 200 by any other, and an internal caller is answered 200. A contract route that
 * sets no `ownKey` is public, so it is answered 200.
 */
export const expectedStatus = (
  entry: Entry,
  call: {
    readonly name: string;
    readonly route: Route;
    /** Whether the route is the `contract` route of the table. */
    readonly contract: boolean;
  },
  answers: SmokeAnswers = {},
): number => {
  const stated = answers[call.name]?.[entry];
  if (stated !== undefined) {
    return stated;
  }
  if (entry === "internal") {
    return 200;
  }
  if (call.route.internal) {
    return 404;
  }
  const asksForContractKey = call.contract && call.route.ownKey !== undefined;
  return call.route.auth || call.route.signature !== undefined || asksForContractKey ? 401 : 200;
};

/**
 * The check of the body an internal route answers with `status`: the schema the route declares
 * for that status. A 200 the route declares no schema for is refused, as the smoke always has. Any
 * other status with no declared schema gets no body check, because a route lists its refusals as
 * error codes, not as responses.
 */
export const internalBodyCheck = (
  route: Route,
  status: number,
): ((body: unknown) => boolean) | undefined => {
  const schema = route.responses[status];
  if (schema !== undefined) {
    return (body) => schema.safeParse(body).success;
  }
  return status === 200 ? () => false : undefined;
};
