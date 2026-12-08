import { z } from "zod";
import { jsonSchema, jsonText } from "./json-schema.ts";
import { type ErrorEntry, type ErrorTable, headerFields, type Route } from "./route.ts";

const locations = { params: "path", query: "query", headers: "header" } as const;

const shapeOf = (route: Route, place: keyof typeof locations): z.core.$ZodShape =>
  place === "headers" ? headerFields(route) : (route.request[place]?.shape ?? {});

const parameters = (route: Route, place: keyof typeof locations): unknown[] =>
  Object.entries(shapeOf(route, place)).map(([name, field]) => ({
    name,
    in: locations[place],
    required: !(field instanceof z.ZodOptional),
    schema: jsonSchema(field, "input"),
  }));

const entryOf = (errors: ErrorTable, code: string): ErrorEntry => {
  const entry = errors[code];
  if (entry === undefined) {
    throw new Error(`A route lists the error ${code}, which the error table does not define.`);
  }
  return entry;
};

/** What a route answers for a refusal: its own 401 when it asks for a key of its own, else the code's. */
const messageOf = (errors: ErrorTable, route: Route, code: string): string =>
  code === "unauthorized" && route.ownKey !== undefined
    ? route.ownKey.message
    : entryOf(errors, code).message;

const operation = (errors: ErrorTable, route: Route): unknown => {
  const { body } = route.request;
  const refusals = new Map<number, string[]>();
  for (const code of route.errors) {
    const { status } = entryOf(errors, code);
    refusals.set(status, [...(refusals.get(status) ?? []), code]);
  }
  return {
    parameters: [
      ...parameters(route, "params"),
      ...parameters(route, "query"),
      ...parameters(route, "headers"),
      ...(route.signature === undefined
        ? []
        : [
            {
              name: route.signature.header,
              in: "header",
              required: true,
              description:
                "sha256=<hex>, the HMAC-SHA256 of the raw body under the sender's secret",
              schema: { type: "string" },
            },
          ]),
    ],
    ...(body === undefined
      ? {}
      : {
          requestBody: {
            required: true,
            content: { "application/json": { schema: jsonSchema(body, "input") } },
          },
        }),
    ...(route.auth ? { security: [{ bearer: [] }] } : {}),
    ...(route.ownKey === undefined ? {} : { security: [{ [route.ownKey.scheme]: [] }] }),
    ...(route.internal ? { "x-internal": true } : {}),
    responses: {
      ...Object.fromEntries(
        Object.entries(route.responses).map(([status, schema]) => [
          status,
          {
            description: Number(status) < 300 ? "Success" : (schema.description ?? "Answer"),
            content: { "application/json": { schema: jsonSchema(schema, "output") } },
          },
        ]),
      ),
      ...Object.fromEntries(
        [...refusals].map(([status, codes]) => [
          String(status),
          {
            description: codes
              .map((code) => `${code}: ${messageOf(errors, route, code)}`)
              .join("\n"),
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorBody" } } },
          },
        ]),
      ),
    },
  };
};

/** What the OpenAPI document of a service is built from, which the service's kit config holds. */
export interface OpenApiSource {
  readonly routes: Readonly<Record<string, Route>>;
  readonly errors: ErrorTable;
  /** The body every refusal answers, which the document names `ErrorBody`. */
  readonly errorBody: z.core.$ZodType;
  /** The document's `info.title`. */
  readonly title: string;
  /** The document's `info.version`, the version of the API. */
  readonly version: string;
}

/**
 * The OpenAPI 3.1 document for a route table. Requests are written with `io: "input"` and
 * responses with `io: "output"`. A schema JSON Schema cannot represent throws, so the file never
 * leaves a gap where a shape was.
 */
export const buildOpenApi = ({
  routes,
  errors,
  errorBody,
  title,
  version,
}: OpenApiSource): string => {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of Object.values(routes)) {
    const path = route.path.replaceAll(/:([A-Za-z0-9_]+)/gu, "{$1}");
    paths[path] = { ...paths[path], [route.method.toLowerCase()]: operation(errors, route) };
  }
  const keyedRoute = Object.values(routes).some((route) => route.ownKey !== undefined);
  const document: unknown = {
    openapi: "3.1.0",
    info: { title, version },
    paths,
    components: {
      schemas: { ErrorBody: jsonSchema(errorBody, "output") },
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer" },
        ...(keyedRoute
          ? {
              contractReadKey: {
                type: "http",
                scheme: "bearer",
                description:
                  "The contract read key of the service, which only GET /contract takes in place of an API key",
              },
            }
          : {}),
      },
    },
  };
  return jsonText(document);
};
