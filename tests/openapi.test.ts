import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildOpenApi } from "../src/core/schemas/openapi.ts";
import type { Route } from "../src/core/schemas/route.ts";
import { errors, exampleApi, keylessContract, routes } from "./support/example-api.ts";

const byText = (left: string, right: string): number => left.localeCompare(right, "en");

const OpenApiDocument = z.object({
  paths: z.record(
    z.string(),
    z.record(
      z.string(),
      z.object({
        responses: z.record(z.string(), z.unknown()),
        parameters: z.array(z.object({ name: z.string(), in: z.string(), required: z.boolean() })),
      }),
    ),
  ),
});

/** What an operation says of the key it asks for: the text of each answer and the schemes it names. */
const SecurityDocument = z.object({
  paths: z.record(
    z.string(),
    z.record(
      z.string(),
      z.object({
        security: z.array(z.record(z.string(), z.array(z.string()))).optional(),
        responses: z.record(z.string(), z.object({ description: z.string() })),
      }),
    ),
  ),
  components: z.object({
    securitySchemes: z.record(z.string(), z.object({ type: z.string(), scheme: z.string() })),
  }),
});

const text = (api = exampleApi): string => buildOpenApi(api);

const documentOf = (api = exampleApi) => JSON.parse(text(api)) as unknown;

describe("the OpenAPI document built from a route table", () => {
  it("is the same text every time it is built, with a final newline", () => {
    expect(text()).toBe(text());
    expect(text().endsWith("\n")).toBe(true);
  });

  it("says the title and the version of the API it was given", () => {
    expect(documentOf()).toMatchObject({
      openapi: "3.1.0",
      info: { title: "example-service", version: "1.0.0" },
    });
  });

  it("names the error body, which every refusal answers", () => {
    expect(documentOf()).toMatchObject({
      components: { schemas: { ErrorBody: { type: "object" } } },
    });
  });

  it("describes every route, under its method and its {param} path", () => {
    const document = OpenApiDocument.parse(documentOf());
    for (const route of Object.values(routes)) {
      const operation =
        document.paths[route.path.replaceAll(/:([A-Za-z0-9_]+)/gu, "{$1}")]?.[
          route.method.toLowerCase()
        ];
      expect(operation, `${route.method} ${route.path}`).toBeDefined();
      const answered = [
        ...Object.keys(route.responses),
        ...route.errors.map((code) => String(errors[code].status)),
      ];
      expect(Object.keys(operation?.responses ?? {}).toSorted(byText)).toEqual(
        [...new Set(answered)].toSorted(byText),
      );
    }
  });

  it.each([
    ["post", "/things", [["Idempotency-Key", "header", false]]],
    ["get", "/things", [["cursor", "query", false]]],
    ["patch", "/things/{id}", [["id", "path", true]]],
    ["post", "/webhooks/example", [["X-Example-Signature", "header", true]]],
    ["get", "/health", []],
    ["get", "/contract", []],
  ])(
    "lists what %s %s reads from its path, its query and its headers, each where it is read",
    (method, path, expected) => {
      const document = OpenApiDocument.parse(documentOf());
      expect(
        document.paths[path]?.[method]?.parameters.map(({ name, in: place, required }) => [
          name,
          place,
          required,
        ]),
      ).toEqual(expected);
    },
  );

  it.each([
    ["/contract", "unauthorized: A contract read key is required.", "contractReadKey"],
    ["/things", "unauthorized: A valid API key is required.", "bearer"],
    ["/things/{id}", "unauthorized: A valid API key is required.", "bearer"],
  ])(
    "answers get %s 401 with the text of the key it asks for, and names that key's scheme",
    (path, description, scheme) => {
      const operation = SecurityDocument.parse(documentOf()).paths[path]?.["get"];
      expect(operation?.responses["401"]?.description).toBe(description);
      expect(operation?.security).toEqual([{ [scheme]: [] }]);
    },
  );

  it("names the contract read key as a bearer scheme beside the API key's", () => {
    const { components } = SecurityDocument.parse(documentOf());
    expect(components.securitySchemes).toMatchObject({
      bearer: { type: "http", scheme: "bearer" },
      contractReadKey: { type: "http", scheme: "bearer" },
    });
  });

  it("leaves the route that asks for no key without a security requirement", () => {
    const document = SecurityDocument.parse(documentOf());
    expect(document.paths["/health"]?.["get"]?.security).toBeUndefined();
  });

  it("writes the security schemes of a keyed contract as it always has", () => {
    expect(text()).toContain(
      `    "securitySchemes": {
      "bearer": {
        "scheme": "bearer",
        "type": "http"
      },
      "contractReadKey": {
        "description": "The contract read key of the service, which only GET /contract takes in place of an API key",
        "scheme": "bearer",
        "type": "http"
      }
    }
  },
`,
    );
  });

  it("refuses to describe a shape JSON Schema cannot hold, so no route is left with a gap", () => {
    const stamp: Route = { ...routes.health, path: "/stamp", responses: { 200: z.date() } };
    expect(() => buildOpenApi({ ...exampleApi, routes: { ...routes, stamp } })).toThrow();
  });

  it("refuses a route that lists an error the error table does not define, and names it", () => {
    const odd: Route = { ...routes.health, path: "/odd", errors: ["teapot"] };
    expect(() => buildOpenApi({ ...exampleApi, routes: { ...routes, odd } })).toThrow(
      "A route lists the error teapot, which the error table does not define.",
    );
  });
});

describe("the OpenAPI document of a service whose contract route sets no ownKey", () => {
  const keyless = { ...exampleApi, routes: { ...routes, contract: keylessContract } };

  it("names the API key scheme and no contract read key scheme", () => {
    const { components } = SecurityDocument.parse(documentOf(keyless));
    expect(Object.keys(components.securitySchemes)).toEqual(["bearer"]);
    expect(text(keyless)).not.toContain("contractReadKey");
  });

  it("leaves get /contract without a security requirement and without a 401", () => {
    const operation = SecurityDocument.parse(documentOf(keyless)).paths["/contract"]?.["get"];
    expect(operation?.security).toBeUndefined();
    expect(Object.keys(operation?.responses ?? {})).toEqual(["200"]);
  });

  it("keeps the key every other route asks for", () => {
    const { paths } = SecurityDocument.parse(documentOf(keyless));
    expect(paths["/things"]?.["get"]?.security).toEqual([{ bearer: [] }]);
    expect(paths["/things/{id}"]?.["patch"]?.security).toEqual([{ bearer: [] }]);
    expect(paths["/health"]?.["get"]?.security).toBeUndefined();
  });

  it("changes nothing else in the document of a keyed contract but the contract read key and the contract route", () => {
    const keyed = SecurityDocument.parse(documentOf());
    const without = SecurityDocument.parse(documentOf(keyless));
    const { "/contract": keyedContract, ...keyedPaths } = keyed.paths;
    const { "/contract": keylessOperation, ...keylessPaths } = without.paths;
    expect(keyedContract).toBeDefined();
    expect(keylessOperation).toBeDefined();
    expect(keylessPaths).toEqual(keyedPaths);
    expect(without.components.securitySchemes["bearer"]).toEqual(
      keyed.components.securitySchemes["bearer"],
    );
  });
});

describe("the security schemes an OpenAPI document names", () => {
  const keylessApi = { ...exampleApi, routes: { ...routes, contract: keylessContract } };

  /** A table where no route is the contract that sets `ownKey`, but one other route sets it. */
  const ownKeyElsewhere = {
    ...exampleApi,
    routes: {
      ...routes,
      contract: keylessContract,
      health: { ...routes.health, ownKey: routes.contract.ownKey },
    },
  };

  it.each([
    ["a keyed contract", exampleApi],
    ["a keyless contract", keylessApi],
    ["a route other than the contract that sets ownKey", ownKeyElsewhere],
  ])("defines every scheme a route asks for, for %s", (_shape, api) => {
    const { paths, components } = SecurityDocument.parse(documentOf(api));
    const named = Object.values(paths)
      .flatMap((methods) => Object.values(methods))
      .flatMap((operation) => operation.security ?? [])
      .flatMap((requirement) => Object.keys(requirement));
    expect(named.length).toBeGreaterThan(0);
    for (const scheme of named) {
      expect(Object.keys(components.securitySchemes), scheme).toContain(scheme);
    }
  });
});
