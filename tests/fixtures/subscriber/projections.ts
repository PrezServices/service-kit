import { z } from "zod";
import { defineProjection } from "../../../src/core/schemas/projection.ts";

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
