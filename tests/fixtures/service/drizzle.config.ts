import { defineConfig } from "drizzle-kit";

/**
 * The fixture service's SQLite migrations. A real service names the kit's tables through its
 * installed copy, `./node_modules/@prez.services/service-kit/dist/core/adapters/d1/schema.js`, and the fixture
 * names the source in this repository.
 */
export default defineConfig({
  dialect: "sqlite",
  schema: ["../../../src/core/adapters/d1/schema.ts", "./src/adapters/d1/schema.ts"],
  out: "./migrations/d1",
});
