/**
 * The part of `cloudflare:test`, which `@cloudflare/vitest-plugin` provides inside workerd, that
 * these tests use. The plugin's own declaration needs `@cloudflare/workers-types`, and that
 * package and `@types/node` cannot share one TypeScript program.
 */
declare module "cloudflare:test" {
  export interface D1Migration {
    name: string;
    queries: string[];
  }

  /** Applies the migrations that have not run on `db` yet, recording them in `d1_migrations`. */
  export function applyD1Migrations(
    db: unknown,
    migrations: D1Migration[],
    migrationsTableName?: string,
  ): Promise<void>;
}

/** The part of `cloudflare:workers` these tests use: the bindings of the test Worker, unchecked until a support file parses them. */
declare module "cloudflare:workers" {
  export const env: Readonly<Record<string, unknown>>;
}
