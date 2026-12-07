import { defineConfig } from "drizzle-kit";

/** The fixture service's Postgres migrations, generated from the mirrors of the same tables. */
export default defineConfig({
  dialect: "postgresql",
  schema: ["../../../src/core/adapters/d1/schema.pg.ts", "./src/adapters/d1/schema.pg.ts"],
  out: "./migrations/pg",
});
