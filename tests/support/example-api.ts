import { z } from "zod";
import { ContractBodySchema } from "../../src/core/schemas/contract.ts";
import { Health } from "../../src/core/schemas/health.ts";
import type { ErrorEntry, Route } from "../../src/core/schemas/route.ts";
import type { KitConfig } from "../../src/lib/kit-config.ts";

const ErrorCodeSchema = z.enum([
  "unauthorized",
  "not_found",
  "invalid",
  "changed_meanwhile",
  "rate_limited",
]);

type ErrorCode = z.infer<typeof ErrorCodeSchema>;

/** What each refusal answers. */
export const errors = {
  unauthorized: { status: 401, message: "A valid API key is required." },
  not_found: { status: 404, message: "Nothing has that id." },
  invalid: { status: 400, message: "The request is not valid." },
  changed_meanwhile: { status: 409, message: "This record changed while you were editing it." },
  rate_limited: { status: 429, message: "Too many requests. Wait a minute and try again." },
} as const satisfies Record<ErrorCode, ErrorEntry>;

const ErrorBody = z.object({
  error: z.object({ code: ErrorCodeSchema, message: z.string() }),
});

const Thing = z.object({ id: z.string(), name: z.string() });

const ThingParams = z.object({ id: z.string() });

const NameBody = z.object({ name: z.string().min(1).max(200) });

const CreateHeaders = z
  .object({ "Idempotency-Key": z.string().min(1).max(100).optional() })
  .default({});

const ListQuery = z.object({ cursor: z.string().optional() });

/**
 * A route table with one route of each kind the OpenAPI builder meets: a key-guarded write with a
 * header and a body, a path parameter, a query, a signed webhook, a route with a key of its own and
 * one that asks for none.
 */
export const routes = {
  createThing: {
    method: "POST",
    path: "/things",
    auth: true,
    internal: false,
    request: { headers: CreateHeaders, body: NameBody },
    responses: { 201: Thing },
    errors: ["invalid", "unauthorized", "rate_limited"],
  },
  renameThing: {
    method: "PATCH",
    path: "/things/:id",
    auth: true,
    internal: false,
    request: { params: ThingParams, body: NameBody },
    responses: { 200: Thing },
    errors: ["invalid", "unauthorized", "not_found", "changed_meanwhile"],
  },
  getThing: {
    method: "GET",
    path: "/things/:id",
    auth: true,
    internal: false,
    request: { params: ThingParams },
    responses: { 200: Thing },
    errors: ["unauthorized", "not_found"],
  },
  listThings: {
    method: "GET",
    path: "/things",
    auth: true,
    internal: false,
    request: { query: ListQuery },
    responses: { 200: z.object({ things: z.array(Thing), nextCursor: z.string().nullable() }) },
    errors: ["invalid", "unauthorized"],
  },
  thingWebhook: {
    method: "POST",
    path: "/webhooks/example",
    auth: false,
    internal: false,
    signature: { source: "example", header: "X-Example-Signature" },
    request: { body: NameBody },
    responses: { 200: z.object({ thingId: z.string() }) },
    errors: ["invalid", "unauthorized"],
  },
  contract: {
    method: "GET",
    path: "/contract",
    auth: false,
    ownKey: { scheme: "contractReadKey", message: "A contract read key is required." },
    internal: false,
    request: {},
    responses: { 200: ContractBodySchema },
    errors: ["unauthorized"],
  },
  health: {
    method: "GET",
    path: "/health",
    auth: false,
    internal: false,
    request: {},
    responses: { 200: Health },
    errors: [],
  },
} as const satisfies Record<string, Route<ErrorCode>>;

/**
 * The `contract` route of a service that keeps no contract read key: it sets no `ownKey` and no
 * `auth`, so a caller who sends no key reads the contract. It takes the place of `routes.contract`.
 */
export const keylessContract = {
  method: "GET",
  path: "/contract",
  auth: false,
  internal: false,
  request: {},
  responses: { 200: ContractBodySchema },
  errors: [],
} as const satisfies Route<ErrorCode>;

/** The API a `KitConfig` holds for the contract and OpenAPI tests: `routes`, its refusals and its title. */
export const exampleApi: KitConfig["api"] = {
  routes,
  errors,
  errorBody: ErrorBody,
  title: "example-service",
  version: "1.0.0",
};
