import type { z } from "zod";

type HeaderTable = z.ZodDefault<z.ZodObject<z.core.$ZodShape>>;

/**
 * What the service says each refusal answers: its HTTP status and the message a caller reads. A
 * service holds one table of them, by error code, next to its routes.
 */
export interface ErrorEntry {
  readonly status: number;
  readonly message: string;
}

export type ErrorTable = Readonly<Record<string, ErrorEntry>>;

/**
 * One route of a service's table. `Code` is the union of the service's error codes, which the
 * service's table of routes names, so an answer a feature builds can only refuse with a code the
 * route lists.
 */
export interface Route<Code extends string = string> {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Hono syntax. Each `:name` segment is a key of `request.params`. */
  readonly path: string;
  /** True when the route needs `Authorization: Bearer <API key>`. `contract` has a rule of its own. */
  readonly auth: boolean;
  /**
   * Set on a route that asks for a key of its own in place of an API key, so `auth` is false.
   * `scheme` names that key among the OpenAPI security schemes. `message` is what the route answers
   * 401, which the OpenAPI file gives in place of the API key's. A `contract` route that leaves it
   * out, with `auth` false, is public: it asks for no key at all.
   */
  readonly ownKey?: { readonly scheme: "contractReadKey"; readonly message: string };
  /**
   * True when only another Worker, through the `Internal` entry, may call the route. The public
   * entry answers it 404 `not_found` with no route named, so an outsider cannot tell it exists.
   */
  readonly internal: boolean;
  /**
   * True when the answer must hold every change the service has stored, so the route reads the D1
   * primary and never a read replica that may be behind, whatever bookmark the caller sent. A reader
   * that replays the feed from the answer's end takes that end for the head, so a route such as the
   * feed or the snapshot of a rebuild sets it. A route that leaves it out may be answered by a replica.
   */
  readonly readsPrimary?: boolean;
  /**
   * Set on an inbound webhook. The app checks `header` as an HMAC-SHA256 of the raw body, with the
   * secret of `source`, before a feature runs, and logs the delivery whatever the answer is.
   */
  readonly signature?: { readonly source: string; readonly header: string };
  /** What the app validates before a feature runs. A route lists only the parts it takes. */
  readonly request: {
    readonly params?: z.ZodObject<z.core.$ZodShape>;
    readonly query?: z.ZodObject<z.core.$ZodShape>;
    /**
     * The request headers the route reads, by their HTTP name, each one optional. A request that
     * carries none still has a `headers` object, empty. `Authorization` and a webhook's signature
     * are not listed here, because the app checks them before a feature runs.
     */
    readonly headers?: HeaderTable;
    readonly body?: z.core.$ZodType;
  };
  readonly responses: { readonly [status: number]: z.ZodType };
  /** A route that needs a key, or a signature, lists `unauthorized`. */
  readonly errors: readonly Code[];
}

/** The names of the headers a route reads, as the contract spells them. */
export const headerFields = (route: Route): z.core.$ZodShape =>
  route.request.headers?.def.innerType.shape ?? {};

type StatusOf<R extends Route> = keyof R["responses"] & number;

type Success<R extends Route> = {
  [S in StatusOf<R>]: {
    readonly ok: true;
    readonly status: S;
    readonly body: z.output<R["responses"][S]>;
  };
}[StatusOf<R>];

/** A refusal a feature raises. The app answers `unauthorized` before a feature runs. */
interface Refusal<R extends Route> {
  readonly ok: false;
  readonly code: Exclude<R["errors"][number], "unauthorized">;
  /** Replaces the code's message, for `invalid` answers that name a field. */
  readonly message?: string | undefined;
}

export type Answer<R extends Route> = Success<R> | Refusal<R>;

/** A success answer that keeps the status as its literal, so it matches the route's `responses`. */
export const succeed = <const Status extends number, Body>(
  status: Status,
  body: Body,
): { readonly ok: true; readonly status: Status; readonly body: Body } => ({
  ok: true,
  status,
  body,
});
