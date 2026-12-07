import { z } from "zod";
import type { Wired } from "../shared/ports.ts";
import type { Answer, Route } from "./route.ts";

/** What the app reads from an HTTP request before the contract has checked it. */
export interface RawRequest {
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  /** The headers the route's contract names, by the name it gives them. Others are not passed on. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  /** What a rate limit counts this request's sender under. The entry decided it, not a header. */
  readonly rateLimitKey: string;
  /** What an idempotency key is kept under, so two callers that pick one key never share it. */
  readonly claimSource: string;
}

/** What a feature may know about who is calling. */
export interface Caller {
  readonly rateLimitKey: string;
  readonly claimSource: string;
}

export interface Feature<Code extends string = string> {
  readonly route: Route<Code>;
  readonly run: (request: RawRequest, wired: Wired) => Promise<Answer<Route<Code>>>;
}

const parseWith = <Schema extends z.ZodType>(schema: Schema, raw: unknown) => schema.safeParse(raw);

/**
 * A use case bound to one route of the service's route table. The route's `request` schema checks
 * the input first, so `handle` receives typed params, query and body. It answers an `Answer` for the
 * route: a success the route declares or a refusal it lists. A request that fails the schema is
 * refused `invalid` with the failing field's message, and the app fills in the code's own message
 * when a field gives none.
 */
export const defineFeature = <R extends Route, Shape extends z.core.$ZodShape>(
  route: R & { readonly request: Shape },
  handle: (input: z.output<z.ZodObject<Shape>>, wired: Wired, caller: Caller) => Promise<Answer<R>>,
): Feature => {
  const schema = z.object(route.request);
  return {
    route,
    run: (request, wired) => {
      const parsed = parseWith(schema, request);
      return parsed.success
        ? handle(parsed.data, wired, {
            rateLimitKey: request.rateLimitKey,
            claimSource: request.claimSource,
          })
        : Promise.resolve({
            ok: false,
            code: "invalid",
            message: parsed.error.issues[0]?.message,
          });
    },
  };
};

/**
 * What a handler module's `feature` export must be, checked where the app loads it. `Code` is the
 * service's union of error codes, which the schema cannot check and the app trusts the features to
 * keep.
 */
export const featureSchema = <Code extends string>() =>
  z.custom<Feature<Code>>(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      "route" in value &&
      "run" in value &&
      typeof value.run === "function",
    "A handler module must export `feature`, made with defineFeature.",
  );
