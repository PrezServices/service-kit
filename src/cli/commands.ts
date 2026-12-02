/** One command of `service-kit`: its name, what `--help` says about it, and the module that runs it. */
export interface Command {
  readonly name: string;
  readonly summary: string;
  /**
   * Loads the module only when the command runs, so `--help` reads none of them. The module's `run`
   * takes the command line after the command's name and the service root, and returns the exit code.
   */
  readonly load: () => Promise<{
    readonly run: (argv: readonly string[], root: string) => Promise<number> | number;
  }>;
}

/**
 * Every command `service-kit` has, in the order `--help` lists them. Each `load` is a literal
 * `import()` of a `.ts` file, because the build rewrites that specifier to `.js` and rewrites no
 * other kind.
 */
export const commands: readonly Command[] = [
  {
    name: "boundaries",
    summary: "Fail on an import the layering rules forbid, in src and contract",
    load: () => import("../gates/boundaries.ts"),
  },
  {
    name: "contract",
    summary: "generate or check the files of contract/ built from kit.config.ts",
    load: () => import("../gates/contract.ts"),
  },
  {
    name: "contracts",
    summary:
      "check or live: hold the events this service reads and serves to the registered services",
    load: () => import("../gates/contracts.ts"),
  },
  {
    name: "check-fixtures",
    summary: "Fail unless each event fixture matches the published schema of its type and version",
    load: () => import("../gates/check-fixtures.ts"),
  },
  {
    name: "check-queues",
    summary: "Fail unless the queue of each subscriber exists in the Cloudflare account",
    load: () => import("../gates/check-queues.ts"),
  },
  {
    name: "bindings",
    summary: "check or generate the producer bindings and subscriptions.json from the registry",
    load: () => import("../ops/bindings.ts"),
  },
  {
    name: "db-drift",
    summary: "Fail when the Drizzle schemas and migrations/d1 or migrations/pg disagree",
    load: () => import("../gates/db-drift.ts"),
  },
  {
    name: "migration-gate",
    summary: "Fail on a migration file that git history already holds and that has changed",
    load: () => import("../gates/migration-gate.ts"),
  },
  {
    name: "portable-sql",
    summary: "Fail on SQL that SQLite has and Postgres does not",
    load: () => import("../gates/portable-sql.ts"),
  },
  {
    name: "schema-parity",
    summary: "Fail when a schema.pg.ts is not the mirror of the schema.ts beside it",
    load: () => import("../gates/schema-parity.ts"),
  },
  {
    name: "secrets-check",
    summary:
      "Fail when the secrets the Worker reads, secrets.json, wrangler.jsonc and the README disagree",
    load: () => import("../gates/secrets-check.ts"),
  },
  {
    name: "smoke",
    summary: "Build the Worker, run it with wrangler dev and call every route of the API table",
    load: () => import("../gates/smoke.ts"),
  },
  {
    name: "mutation",
    summary: "Run StrykerJS on the domain files this branch changed",
    load: () => import("../gates/mutation.ts"),
  },
  {
    name: "bootstrap",
    summary: "Create the D1 database, queues, ids and generated secrets a service needs, once",
    load: () => import("../ops/bootstrap.ts"),
  },
  {
    name: "migrate",
    summary: "Apply migrations/d1 to the D1 database, locally or with --remote",
    load: () => import("../ops/migrate.ts"),
  },
  {
    name: "admin",
    summary: "keys create, revoke or list: the operator's tool for API keys",
    load: () => import("../ops/admin.ts"),
  },
  {
    name: "rotate-contract-key",
    summary: "Write a new CONTRACT_READ_KEY to every registered service and its repository",
    load: () => import("../ops/rotate-contract-key.ts"),
  },
  {
    name: "refuse-unbootstrapped",
    summary: "Fail when wrangler.jsonc still holds the template's placeholder ids",
    load: () => import("../ops/refuse-unbootstrapped.ts"),
  },
  {
    name: "smoke-deployment",
    summary: "Call GET /health on the Worker a deploy just published, for its version",
    load: () => import("../ops/smoke-deployment.ts"),
  },
  {
    name: "serve-memory",
    summary: "Serve the app over the memory adapters on a real socket, for driving it with curl",
    load: () => import("../ops/serve-memory.ts"),
  },
];
