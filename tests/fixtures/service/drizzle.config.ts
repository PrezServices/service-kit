import { defineConfig } from "drizzle-kit";

/** The fixture service's SQLite migrations, generated from the kit's own tables. */
export default defineConfig({
  dialect: "sqlite",
  schema: ["../../../src/core/d1/schema.ts"],
  out: "./migrations/d1",
});
