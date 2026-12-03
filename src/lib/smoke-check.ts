import type { Route } from "../core/zod/route.ts";

/** What one check of the smoke printed, and what it reports when it failed. */
export interface Verdict {
  readonly line: string;
  readonly failure: string | undefined;
}

/** Which entry of the built worker a call goes through. */
export type Entry = "public" | "internal";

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
