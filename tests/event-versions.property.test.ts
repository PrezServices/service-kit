import {
  type Arbitrary,
  array,
  assert,
  constant,
  date,
  integer,
  property,
  record,
  string,
  stringMatching,
} from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  eventVersionsOf,
  expandVersions,
  type OlderData,
} from "../src/core/events/event-versions.ts";
import type { EventDraft, Json } from "../src/core/events/outbox.ts";
import { TimestampSchema, UlidSchema, ulidPattern } from "../src/core/schemas/brands.ts";
import { buildPublishedSchemas, type EventSchemas } from "../src/core/schemas/events-schema.ts";

/** A JSON Schema document, which `z.fromJSONSchema` reads. Anything but an object is not one. */
const SchemaDocument = z.custom<z.core.JSONSchema.JSONSchema>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value),
);

/**
 * Holds what a service derives for the older version of an event to what it published for that
 * version. For each type in `older`, an event the arbitrary of that type builds at the newest version
 * is expanded the way the outbox expands it, and every row that comes out, the newest and each older
 * one, must validate against the published schema of its own version, as a reader of that version
 * validates it. The rows get a `source` and a `pos` as the outbox gives them.
 */
const olderVersionsValidate = (
  table: EventSchemas,
  older: OlderData,
  newestEvents: Readonly<Record<string, Arbitrary<EventDraft>>>,
): void => {
  const readers = new Map(
    buildPublishedSchemas(table, "published").map(({ type, version, schema }) => [
      `${type}@${version}`,
      z.fromJSONSchema(SchemaDocument.parse(schema)),
    ]),
  );
  const versions = eventVersionsOf(table, older);
  for (const [type, newestEvent] of Object.entries(newestEvents)) {
    assert(
      property(newestEvent, (draft) => {
        const rows = expandVersions(versions, draft);
        expect(rows.map((row) => row.version)).toEqual(versions.served(type));
        expect(rows.at(-1)).toBe(draft);
        for (const row of rows) {
          expect({ id: row.id, at: row.occurredAt, subject: row.subject }).toEqual({
            id: draft.id,
            at: draft.occurredAt,
            subject: draft.subject,
          });
          const wire: unknown = JSON.parse(JSON.stringify({ ...row, source: "fixture", pos: 1 }));
          const reader = readers.get(`${type}@${row.version}`);
          expect(reader, `${type}@${row.version} is published`).toBeDefined();
          expect(reader?.safeParse(wire).success, JSON.stringify(wire)).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  }
};

/** The type the fixtures serve at two versions: v2 splits the name that v1 holds whole. */
const made = "thing.made";

const Ulid = z.string().regex(ulidPattern);

const envelope = <Version extends number, Data extends z.ZodType>(version: Version, data: Data) =>
  z.object({
    pos: z.int().min(1),
    source: z.string().min(1),
    id: Ulid,
    type: z.literal(made),
    version: z.literal(version),
    occurredAt: z.iso.datetime(),
    subject: z.object({ type: z.literal("thing"), id: Ulid, seq: z.int().min(1) }),
    data,
  });

const NewestData = z.object({
  id: Ulid,
  first: z.string().min(1),
  last: z.string().min(1),
  tags: z.array(z.string()),
});

/** v1 asks for a name of three characters at least, so `a` and `b` joined bare would not do. */
const fixture = {
  [made]: {
    1: envelope(1, z.object({ id: Ulid, name: z.string().min(3) })),
    2: envelope(2, NewestData),
  },
} as const satisfies EventSchemas;

const joinName = (newest: Json): Json => {
  const { id, first, last } = NewestData.parse(newest);
  return { id, name: `${first} ${last}` };
};

const fixtureOlder: OlderData = { [made]: { 1: joinName } };

/** The newest event of `made`, whose `first` and `last` are drawn from `parts`. */
const newestMadeOf = (parts: Arbitrary<string>): Arbitrary<EventDraft> =>
  record({
    id: stringMatching(ulidPattern).map((id) => UlidSchema.parse(id)),
    occurredAt: date({
      min: new Date("2020-01-01T00:00:00.000Z"),
      max: new Date("2040-01-01T00:00:00.000Z"),
      noInvalidDate: true,
    }).map((when) => TimestampSchema.parse(when.toISOString())),
    subject: record({
      type: constant("thing"),
      id: stringMatching(ulidPattern).map((id) => UlidSchema.parse(id)),
      seq: integer({ min: 1, max: 100_000 }),
    }),
    data: record({
      id: stringMatching(ulidPattern),
      first: parts,
      last: parts,
      tags: array(string(), { maxLength: 4 }),
    }),
  }).map((drawn): EventDraft => Object.assign({}, drawn, { type: made, version: 2 }));

const newestMade = newestMadeOf(string({ minLength: 1 }));

describe("the older version of an event a service derives, held to its published schema", () => {
  it("validates for any event of the newest version, as every reader of the older version reads it", () => {
    olderVersionsValidate(fixture, fixtureOlder, { [made]: newestMade });
  });

  it("is caught when the derived data breaks the older schema: a name too short joins the two parts bare", () => {
    expect(() => {
      olderVersionsValidate(
        fixture,
        {
          [made]: {
            1: (newest) => {
              const { id, first, last } = NewestData.parse(newest);
              return { id, name: `${first}${last}` };
            },
          },
        },
        // Parts of one character each, so every event joins to two characters, and no run depends on luck.
        { [made]: newestMadeOf(string({ minLength: 1, maxLength: 1 })) },
      );
    }).toThrow();
  });

  it("is caught when the derived data drops a field the older schema requires", () => {
    expect(() => {
      olderVersionsValidate(
        fixture,
        { [made]: { 1: (newest) => ({ name: `${NewestData.parse(newest).first} x` }) } },
        { [made]: newestMade },
      );
    }).toThrow();
  });

  it("validates the newest version beside it, which is the event as the handler built it", () => {
    const published = buildPublishedSchemas(fixture, "published").map(
      ({ type, version }) => `${type}@${version}`,
    );
    expect(published).toEqual([`${made}@1`, `${made}@2`]);
  });
});
