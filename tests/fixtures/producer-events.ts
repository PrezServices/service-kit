import { z } from "zod";
import { ulidPattern } from "../../src/core/zod/brands.ts";
import type { EventSchemas } from "../../src/core/zod/events-schema.ts";

/** The envelope of a person event: the fields every published event has, as `contract/events.ts` writes them. */
const personEnvelope = <Type extends string, Data extends z.ZodType>(type: Type, data: Data) =>
  z.object({
    pos: z.int().min(1),
    source: z.string().min(1),
    id: z.string().regex(ulidPattern),
    type: z.literal(type),
    version: z.literal(1),
    occurredAt: z.iso.datetime(),
    subject: z.object({
      type: z.literal("person"),
      id: z.string().regex(ulidPattern),
      seq: z.int().min(1),
    }),
    data,
  });

const Person = z.object({
  id: z.string().regex(ulidPattern),
  name: z.string(),
  email: z.string(),
});

/** What a deletion keeps of a person: who it was, and that it is gone. */
const DeletedPerson = z.object({
  id: z.string().regex(ulidPattern),
  name: z.null(),
  email: z.null(),
  deleted: z.literal(true),
});

/**
 * The events the fixture producer publishes, as a service that publishes them would write them in
 * its own `contract/events.ts`: every version of every type, as the envelope a reader gets. The
 * fixture producer is another service, so these are not in this service's contract and no published
 * file holds them. A test builds the published files in memory from this table, and holds what the
 * producer makes, and what the fixture subscriber reads, to them.
 */
export const fixtureEventVersions = {
  "fixture.person.created": { 1: personEnvelope("fixture.person.created", Person) },
  "fixture.person.changed": { 1: personEnvelope("fixture.person.changed", Person) },
  "fixture.person.deleted": { 1: personEnvelope("fixture.person.deleted", DeletedPerson) },
} as const satisfies EventSchemas;
