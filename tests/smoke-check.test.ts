import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Route } from "../src/core/schemas/route.ts";
import {
  type Entry,
  expectedStatus,
  internalBodyCheck,
  judge,
  type SmokeAnswers,
} from "../src/lib/smoke-check.ts";

const answered = (status: number): Response => new Response("", { status });

describe("the verdict on one smoke answer", () => {
  it("passes an answer with the status expected, and no failure", () => {
    expect(judge("GET /health", answered(200), "{}", 200)).toEqual({
      line: "PASS GET /health answered 200, expected 200",
      failure: undefined,
    });
  });

  it("fails an answer with another status, and reports the text it came with", () => {
    expect(judge("GET /health", answered(500), "boom", 200)).toEqual({
      line: "FAIL GET /health answered 500, expected 200",
      failure: "GET /health answered 500: boom",
    });
  });

  it("says a 404 is a route missing from the built worker, unless a 404 was expected", () => {
    expect(judge("GET /items", answered(404), "no", 200)).toEqual({
      line: "FAIL GET /items answered 404, missing from the built worker, expected 200",
      failure: "GET /items answered 404, missing from the built worker: no",
    });
    expect(judge("GET /items/x", answered(404), "{}", 404)).toEqual({
      line: "PASS GET /items/x answered 404, expected 404",
      failure: undefined,
    });
  });

  it("passes a body the check accepts, handing it the parsed JSON", () => {
    const seen: unknown[] = [];
    const verdict = judge("GET /health", answered(200), '{"status":"ok"}', 200, (body) => {
      seen.push(body);
      return true;
    });
    expect(verdict.failure).toBeUndefined();
    expect(seen).toEqual([{ status: "ok" }]);
  });

  it("fails a body the check refuses, and reports it", () => {
    expect(judge("GET /health", answered(200), '{"status":"no"}', 200, () => false)).toEqual({
      line: "PASS GET /health answered 200, expected 200",
      failure: 'GET /health answered a body the contract refuses: {"status":"no"}',
    });
  });

  it("does not read the body of an answer with the wrong status", () => {
    let read = false;
    const verdict = judge("GET /health", answered(500), "not json", 200, () => {
      read = true;
      return true;
    });
    expect(read).toBe(false);
    expect(verdict.failure).toBe("GET /health answered 500: not json");
  });
});

interface Flags {
  readonly auth: boolean;
  readonly signed: boolean;
  readonly internal: boolean;
  readonly contract: boolean;
  /** Whether the route sets `ownKey`, the key `GET /contract` asks for in place of an API key. */
  readonly ownKey: boolean;
}

const routeWith = ({ auth, signed, internal, ownKey }: Flags): Route => ({
  method: "POST",
  path: "/things",
  auth,
  internal,
  ...(signed ? { signature: { source: "acme", header: "x-signature" } } : {}),
  ...(ownKey
    ? {
        ownKey: { scheme: "contractReadKey" as const, message: "A contract read key is required." },
      }
    : {}),
  request: {},
  responses: {},
  errors: [],
});

/** Every combination of the five things the default expectation reads of a route. */
const everyRoute: readonly Flags[] = [false, true].flatMap((auth) =>
  [false, true].flatMap((signed) =>
    [false, true].flatMap((internal) =>
      [false, true].flatMap((contract) =>
        [false, true].map((ownKey) => ({ auth, signed, internal, contract, ownKey })),
      ),
    ),
  ),
);

const entries: readonly Entry[] = ["public", "internal"];

const callOf = (flags: Flags, name = "thing"): Parameters<typeof expectedStatus>[1] => ({
  name,
  route: routeWith(flags),
  contract: flags.contract,
});

/**
 * What the smoke expected of a route before a service could state an answer, written from the
 * requirement's table: a public caller gets 404 from an internal route, 401 from a route that asks
 * for a key, a signature, or is the contract route with a key of its own, and 200 from any other; an
 * internal caller gets 200.
 */
const answeredBefore = (
  entry: Entry,
  { auth, signed, internal, contract, ownKey }: Flags,
): number => {
  if (entry === "internal") {
    return 200;
  }
  if (internal) {
    return 404;
  }
  return auth || signed || (contract && ownKey) ? 401 : 200;
};

describe("the status the smoke expects of a route", () => {
  it.each([
    [
      "a public route with no key",
      { auth: false, signed: false, internal: false, contract: false, ownKey: false },
      "public",
      200,
    ],
    [
      "a public route that asks for an API key",
      { auth: true, signed: false, internal: false, contract: false, ownKey: false },
      "public",
      401,
    ],
    [
      "a signed webhook",
      { auth: false, signed: true, internal: false, contract: false, ownKey: false },
      "public",
      401,
    ],
    [
      "the contract route, when it sets ownKey",
      { auth: false, signed: false, internal: false, contract: true, ownKey: true },
      "public",
      401,
    ],
    [
      "the contract route, when it sets no ownKey",
      { auth: false, signed: false, internal: false, contract: true, ownKey: false },
      "public",
      200,
    ],
    [
      "the contract route, called as an internal caller, whether or not it sets ownKey",
      { auth: false, signed: false, internal: false, contract: true, ownKey: true },
      "internal",
      200,
    ],
    [
      "the contract route that sets no ownKey, called as an internal caller",
      { auth: false, signed: false, internal: false, contract: true, ownKey: false },
      "internal",
      200,
    ],
    [
      "a route that sets ownKey but is not the contract route",
      { auth: false, signed: false, internal: false, contract: false, ownKey: true },
      "public",
      200,
    ],
    [
      "an internal route, called as a public caller",
      { auth: false, signed: false, internal: true, contract: false, ownKey: false },
      "public",
      404,
    ],
    [
      "an internal route, called as an internal caller",
      { auth: false, signed: false, internal: true, contract: false, ownKey: false },
      "internal",
      200,
    ],
  ] as const)("is %s, when the service states nothing", (_what, flags, entry, status) => {
    expect(expectedStatus(entry, callOf(flags))).toBe(status);
    expect(expectedStatus(entry, callOf(flags), {})).toBe(status);
  });

  it.each(everyRoute.flatMap((flags) => entries.map((entry) => ({ flags, entry }))))(
    "is what it was before answers existed, for $entry and $flags, when none names the route",
    ({ flags, entry }) => {
      const elsewhere: SmokeAnswers = { other: { public: 418, internal: 418 } };
      expect(expectedStatus(entry, callOf(flags))).toBe(answeredBefore(entry, flags));
      expect(expectedStatus(entry, callOf(flags), elsewhere)).toBe(answeredBefore(entry, flags));
    },
  );

  it.each(everyRoute.flatMap((flags) => entries.map((entry) => ({ flags, entry }))))(
    "is the status the service states for $entry, whatever the route is: $flags",
    ({ flags, entry }) => {
      expect(expectedStatus(entry, callOf(flags), { thing: { [entry]: 418 } })).toBe(418);
      expect(expectedStatus(entry, callOf(flags), { thing: { public: 418, internal: 418 } })).toBe(
        418,
      );
    },
  );

  it("takes the status of the entry that is called, and leaves the other entry at its default", () => {
    const internalRoute = {
      auth: false,
      signed: false,
      internal: true,
      contract: false,
      ownKey: false,
    };
    const answers: SmokeAnswers = { thing: { public: 400 } };
    expect(expectedStatus("public", callOf(internalRoute), answers)).toBe(400);
    expect(expectedStatus("internal", callOf(internalRoute), answers)).toBe(200);
    const onlyInternal: SmokeAnswers = { thing: { internal: 401 } };
    expect(expectedStatus("internal", callOf(internalRoute), onlyInternal)).toBe(401);
    expect(expectedStatus("public", callOf(internalRoute), onlyInternal)).toBe(404);
  });

  it("reads the answer by the name of the route, and no other route's", () => {
    const open = { auth: false, signed: false, internal: false, contract: false, ownKey: false };
    const answers: SmokeAnswers = { signIn: { public: 400 }, signUp: { public: 401 } };
    expect(expectedStatus("public", callOf(open, "signIn"), answers)).toBe(400);
    expect(expectedStatus("public", callOf(open, "signUp"), answers)).toBe(401);
    expect(expectedStatus("public", callOf(open, "health"), answers)).toBe(200);
  });
});

const internalRouteWith = (responses: Route["responses"]): Route => ({
  ...routeWith({ auth: false, signed: false, internal: true, contract: false, ownKey: false }),
  responses,
});

describe("the body check of an internal answer", () => {
  const Thing = z.object({ id: z.string() });

  it("parses a 200 with the 200 schema of the route", () => {
    const check = internalBodyCheck(internalRouteWith({ 200: Thing }), 200);
    expect(check?.({ id: "a" })).toBe(true);
    expect(check?.({ id: 1 })).toBe(false);
  });

  it("refuses every 200 body of a route that declares no 200, as the smoke always has", () => {
    const check = internalBodyCheck(internalRouteWith({ 201: Thing }), 200);
    expect(check?.({ id: "a" })).toBe(false);
  });

  it("parses a stated status with the schema the route declares for it", () => {
    const check = internalBodyCheck(
      internalRouteWith({ 200: Thing, 202: z.object({ queued: z.boolean() }) }),
      202,
    );
    expect(check?.({ queued: true })).toBe(true);
    expect(check?.({ id: "a" })).toBe(false);
  });

  it("reads no body of a stated status the route declares no schema for", () => {
    expect(internalBodyCheck(internalRouteWith({ 200: Thing }), 400)).toBeUndefined();
    expect(internalBodyCheck(internalRouteWith({}), 401)).toBeUndefined();
  });
});
