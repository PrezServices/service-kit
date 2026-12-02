import { join } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const shared = {
  globals: false,
  restoreMocks: true,
  unstubEnvs: true,
  unstubGlobals: true,
  // A test that builds a git repo runs dozens of git commands, so it takes seconds when the
  // machine is busy. Vitest's 5 s default fails it for the load, not for a bug.
  testTimeout: 30_000,
} as const;

/** The migrations the workerd tests apply to their D1 database, read the way Wrangler reads them. */
const migrations = await readD1Migrations(
  join(import.meta.dirname, "tests/fixtures/service/migrations/d1"),
);

/** The migrations of the fixture subscriber's own database: the kit's tables and its two projections. */
const subscriberMigrations = await readD1Migrations(
  join(import.meta.dirname, "tests/fixtures/subscriber/migrations"),
);

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          ...shared,
          name: "node",
          environment: "node",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/workers/**", "**/node_modules/**"],
        },
      },
      {
        // These run in workerd, with the D1 database and the rate-limit binding that
        // tests/workers/wrangler.jsonc declares.
        plugins: [
          cloudflareTest({
            main: "./tests/workers/support/worker.ts",
            wrangler: { configPath: "./tests/workers/wrangler.jsonc" },
            miniflare: {
              bindings: {
                TEST_MIGRATIONS: migrations,
                SUBSCRIBER_MIGRATIONS: subscriberMigrations,
              },
              d1Databases: { SUBSCRIBER_DB: "fixture-subscriber" },
            },
          }),
        ],
        test: {
          ...shared,
          name: "workerd",
          include: ["tests/workers/**/*.test.ts"],
        },
      },
    ],
  },
});
