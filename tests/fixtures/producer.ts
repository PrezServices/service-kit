import type { StoredEvent } from "../../src/core/outbox.ts";
import { TimestampSchema } from "../../src/core/zod/brands.ts";
import { paddedUlid } from "../support/ulids.ts";

/** The `source` of the fixture producer's events, which no Worker of this repo is named. */
export const producerSource = "fixture-producer";

const personEventTypes = {
  created: "fixture.person.created",
  changed: "fixture.person.changed",
  deleted: "fixture.person.deleted",
} as const;

/** What the producer knows of a person that is personal: both fields are, and a deletion empties them. */
export interface PersonDetails {
  readonly name: string;
  readonly email: string;
}

const personId = (person: number) => paddedUlid("01JP", person);

/** What `created` and `changed` carry as their data. */
const dataOf = (person: number, { name, email }: PersonDetails): StoredEvent["data"] => ({
  id: personId(person),
  name,
  email,
});

const secondsAfterStart = (position: number): string =>
  new Date(Date.parse("2026-11-27T12:00:00.000Z") + position * 1000).toISOString();

/**
 * A producer of persons, for the tests of a subscriber. It is a helper and not a Worker: it builds
 * the envelopes a publisher's outbox would, and a test hands them to the subscriber.
 *
 * Each call makes the next event of the producer, so `pos` counts up from 1 and every event has an
 * id of its own, and the person's `seq` counts up from 1 for that person alone. A person is a
 * number, which `createFixtureProducer` turns into the subject's id, so two producers agree on who
 * person 3 is. The events are the ticket's: `fixture.person.created` and `fixture.person.changed`
 * carry `{id, name, email}`, and `fixture.person.deleted` carries `{id, name: null, email: null,
 * deleted: true}`.
 */
export const createFixtureProducer = (source: string = producerSource) => {
  let position = 0;
  const seqs = new Map<number, number>();
  const next = (person: number, type: string, data: StoredEvent["data"]): StoredEvent => {
    position += 1;
    const seq = (seqs.get(person) ?? 0) + 1;
    seqs.set(person, seq);
    return {
      pos: position,
      source,
      id: paddedUlid("01JE", position),
      type,
      version: 1,
      occurredAt: TimestampSchema.parse(secondsAfterStart(position)),
      subject: { type: "person", id: personId(person), seq },
      data,
    };
  };
  return {
    created: (person: number, details: PersonDetails): StoredEvent =>
      next(person, personEventTypes.created, dataOf(person, details)),
    changed: (person: number, details: PersonDetails): StoredEvent =>
      next(person, personEventTypes.changed, dataOf(person, details)),
    deleted: (person: number): StoredEvent =>
      next(person, personEventTypes.deleted, {
        id: personId(person),
        name: null,
        email: null,
        deleted: true,
      }),
  };
};

export type FixtureProducer = ReturnType<typeof createFixtureProducer>;
