import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** The fixture service's own table, which sits beside the kit's. */
export const items = sqliteTable("items", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  state: text("state").notNull(),
  seq: integer("seq").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});
