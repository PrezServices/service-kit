import { defineConfig } from "drizzle-kit";

/** The fixture service's Postgres migrations, generated from the mirror of the kit's own tables. */
export default defineConfig({
  dialect: "postgresql",
  schema: ["../../../src/core/d1/schema.pg.ts"],
  out: "./migrations/pg",
});
