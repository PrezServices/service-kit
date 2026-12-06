import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { OlderData } from "../core/event-versions.ts";
import type { EventSchemas } from "../core/zod/events-schema.ts";
import type { OpenApiSource } from "../core/zod/openapi.ts";
import type { Route } from "../core/zod/route.ts";
import type { SmokeAnswers, SmokeScenario } from "./smoke-check.ts";

/** What the service says about its HTTP API: the table the app, the client and the OpenAPI file read. */
interface ApiConfig extends OpenApiSource {
  /** Every route the service answers, which the smoke calls. `health` and `contract` must be among them. */
  readonly routes: OpenApiSource["routes"] & {
    readonly health: Route;
    readonly contract: Route;
  };
}

/** What the service says about the events it publishes. */
interface EventsConfig {
  /** The `title` of `contract/generated/events.schema.json`. */
  readonly title: string;
  /** The schema of each event type at its newest version, which `events.schema.json` holds. */
  readonly schemas: Readonly<Record<string, z.core.$ZodType>>;
  /** Every served version of every event type, which `contract/published/` holds one file for each of. */
  readonly versions: EventSchemas;
  /** How to derive the data of an older version from the newest's, for a type that serves two. */
  readonly older: OlderData;
  /** Where `make contract` writes the published files, relative to the service's root. */
  readonly publishedFolder: string;
}

/** What the smoke of the built worker needs of the service besides its route table. */
interface SmokeConfig {
  /** The variables written to the built worker's `.dev.vars`, by name, which the scenario signs with. */
  readonly secrets: Readonly<Record<string, string>>;
  /** The checks of the service's own routes. */
  readonly scenario: SmokeScenario;
  /**
   * The status a route answers to the smoke's empty call, by route name and entry. A route or an
   * entry not named keeps the kit's default: 200, or 401 for a route that asks for a key, a
   * signature or the contract key, and 404 for an internal route called as a public caller.
   */
  readonly answers?: SmokeAnswers;
}

/** Where the registry of services is, and whose repositories hold the services. */
export interface RegistryConfig {
  /** The GitHub repository that holds the registry's `services.json`, as `owner/name`. */
  readonly repository: string;
  /** The GitHub owner of the services' repositories, as `rotate-contract-key` writes each one's secret to `owner/service`. */
  readonly owner: string;
}

/**
 * What a service hands the kit. The service's `kit.config.ts` at its root exports one as
 * `kitConfig`, and only the kit's scripts load it. Worker code never does: it gets routes and
 * schemas as arguments where `src/runtime/` wires the service.
 */
export interface KitConfig {
  readonly api: ApiConfig;
  readonly events: EventsConfig;
  readonly smoke: SmokeConfig;
  readonly registry: RegistryConfig;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * The shallow check of a loaded config. The service's own type check holds the rest, because its
 * `kit.config.ts` is built with `satisfies KitConfig`.
 */
const ConfigModule = z.object({
  kitConfig: z.custom<KitConfig>(
    (value) =>
      isObject(value) &&
      isObject(value["api"]) &&
      isObject(value["events"]) &&
      isObject(value["smoke"]) &&
      isObject(value["registry"]),
    "kitConfig must be an object with an `api`, an `events`, a `smoke` and a `registry`.",
  ),
});

/** The settings of the registry, which no default stands in for: each names a real place. */
const RegistrySchema = z.object({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/u, "registry.repository must be `owner/name`"),
  owner: z
    .string()
    .regex(/^[\w.-]+$/u, "registry.owner must be a GitHub user or organisation name"),
});

const HttpStatus = z.number().int().min(100).max(599);

/** What is wrong with the answers `smoke.answers` states: a name that is no route, a status that is no HTTP status. */
const answerProblems = ({ api, smoke }: KitConfig): string[] =>
  Object.entries(smoke.answers ?? {}).flatMap(([name, answer]) => {
    const route = Object.hasOwn(api.routes, name) ? api.routes[name] : undefined;
    if (route === undefined) {
      return [`smoke.answers names ${name}, which is not a route of contract/api.ts.`];
    }
    return (["public", "internal"] as const).flatMap((entry) => {
      const status = answer[entry];
      if (status === undefined) {
        return [];
      }
      if (!HttpStatus.safeParse(status).success) {
        return [`smoke.answers.${name}.${entry} must be an HTTP status.`];
      }
      return entry === "internal" && !route.internal
        ? [
            `smoke.answers.${name}.internal is stated for a route that is not internal, so the smoke never calls it as an internal caller.`,
          ]
        : [];
    });
  });

/**
 * Loads `kit.config.ts` from the service at `root`, a folder or its URL. The specifier is computed,
 * so no bundler and no import graph reads the service from a kit file.
 */
export const loadKitConfig = async (root: URL | string): Promise<KitConfig> => {
  const folder = typeof root === "string" ? pathToFileURL(`${root}/`) : root;
  const module: unknown = await import(new URL("kit.config.ts", folder).href);
  const parsed = ConfigModule.safeParse(module);
  if (!parsed.success) {
    const why = parsed.error.issues.map((issue) => issue.message).join(" ");
    throw new Error(`kit.config.ts must export \`kitConfig\`, a KitConfig: ${why}`);
  }
  const registry = RegistrySchema.safeParse(parsed.data.kitConfig.registry);
  if (!registry.success) {
    const why = registry.error.issues.map((issue) => issue.message).join(" ");
    throw new Error(`kit.config.ts must export \`kitConfig\` with a valid \`registry\`: ${why}`);
  }
  const problems = answerProblems(parsed.data.kitConfig);
  if (problems.length > 0) {
    throw new Error(
      `kit.config.ts must export \`kitConfig\` with a valid \`smoke.answers\`: ${problems.join(" ")}`,
    );
  }
  return parsed.data.kitConfig;
};
