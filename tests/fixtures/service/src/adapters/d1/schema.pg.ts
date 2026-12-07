import { integer, pgTable, text } from "drizzle-orm/pg-core";

/** The Postgres mirror of `schema.ts`. See the kit's `core/adapters/d1/schema.pg.ts` for how the types map. */
export const items = pgTable("items", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  state: text("state").notNull(),
  seq: integer("seq").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});
