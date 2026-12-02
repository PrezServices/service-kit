import { z } from "zod";
import { defineProjection } from "../../../src/core/zod/projection.ts";

/**
 * The example service's items, as the subscriber keeps them. An item holds nothing personal, so a
 * deletion would empty none of its columns. The schema reads the two fields it keeps and ignores the
 * rest of the item, as a reader of an event must: the publisher may add a field without a new version.
 */
export const itemsProjection = defineProjection({
  table: "items",
  subjectType: "item",
  types: ["example.item.created", "example.item.changed"],
  columns: ["name", "state"],
  personal: [],
  schema: z.object({ name: z.string(), state: z.enum(["open", "closed"]) }),
});

/**
 * The fixture producer's persons. `name` and `email` are personal, so a deletion empties them. A
 * deletion carries `null` for each, and the schema reads either that or a name and an address.
 */
export const peopleProjection = defineProjection({
  table: "people",
  subjectType: "person",
  types: ["fixture.person.created", "fixture.person.changed", "fixture.person.deleted"],
  columns: ["name", "email"],
  personal: ["name", "email"],
  schema: z.object({ name: z.string().nullable(), email: z.string().nullable() }),
});

export const projections = [itemsProjection, peopleProjection];
