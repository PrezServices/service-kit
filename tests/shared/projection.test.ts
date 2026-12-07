import { describe, expect, it } from "vitest";
import { z } from "zod";
import { projectionWrite, subjectWrite } from "../../src/core/events/projection.ts";
import { defineProjection } from "../../src/core/schemas/projection.ts";
import { probeEvent, probeProjection } from "../support/probe.ts";

const subjectId = probeEvent({ number: 1, subject: 1, seq: 1 }).subject.id;

const written = (
  seq: number,
  deleted: boolean,
  fields: Readonly<Record<string, string | number | null>>,
) => ({ table: "probe", id: subjectId, seq, deleted, fields });

describe("projectionWrite, decision table over the event's data", () => {
  const cases = [
    [
      "readable data, no deletion",
      { name: "Ana", email: "a@x.test", score: 3 },
      written(4, false, { name: "Ana", email: "a@x.test", score: 3 }),
    ],
    [
      "readable data that says it is not deleted",
      { name: "Ana", email: "a@x.test", score: 3, deleted: false },
      written(4, false, { name: "Ana", email: "a@x.test", score: 3 }),
    ],
    [
      "readable data that says it is deleted",
      { name: "Ana", email: "a@x.test", score: 3, deleted: true },
      written(4, true, { name: null, email: null, score: 3 }),
    ],
    [
      "readable data with a field the projection does not name",
      { name: "Ana", email: null, score: 3, nickname: "A" },
      written(4, false, { name: "Ana", email: null, score: 3 }),
    ],
    [
      "data that says it is deleted and cannot be read",
      { deleted: true },
      written(4, true, { name: null, email: null, score: null }),
    ],
    [
      "data that says it is deleted, with fields of the wrong type",
      { name: 1, email: 2, score: "x", deleted: true },
      written(4, true, { name: null, email: null, score: null }),
    ],
    ["data that cannot be read and does not say it is deleted", { name: 5 }, undefined],
    ["data that says deleted in a way that is not true", { name: 5, deleted: "yes" }, undefined],
    ["data that is not an object", "gone", undefined],
    ["data that is null", null, undefined],
  ] as const;

  it.each(cases)("%s", (_name, data, expected) => {
    expect(
      projectionWrite(probeProjection, probeEvent({ number: 1, subject: 1, seq: 4, data })),
    ).toEqual(expected);
  });

  it("writes the fields in the order the projection declares its columns", () => {
    const write = projectionWrite(
      probeProjection,
      probeEvent({
        number: 1,
        subject: 1,
        seq: 4,
        data: { score: 3, email: "a@x.test", name: "Ana" },
      }),
    );
    expect(Object.keys(write?.fields ?? {})).toEqual(["name", "email", "score"]);
  });
});

describe("subjectWrite, a snapshot's entry written as the event it stands for", () => {
  const data = [
    { name: "Ana", email: "a@x.test", score: 3 },
    { name: "Ana", email: "a@x.test", score: 3, deleted: true },
    { name: "Ana", email: null, score: 3, id: "ignored", seq: 99, deleted: false },
    { deleted: true },
    { name: 5 },
    "gone",
    null,
  ];

  it.each(data)("writes %j as an event with that data does", (entry) => {
    expect(subjectWrite(probeProjection, { id: subjectId, seq: 4, data: entry })).toEqual(
      projectionWrite(probeProjection, probeEvent({ number: 1, subject: 1, seq: 4, data: entry })),
    );
  });

  it("takes the id and the seq of the state, not any the data carries", () => {
    expect(
      subjectWrite(probeProjection, {
        id: subjectId,
        seq: 4,
        data: { name: "Ana", email: null, score: 3, id: "other", seq: 99 },
      }),
    ).toEqual(written(4, false, { name: "Ana", email: null, score: 3 }));
  });
});

describe("defineProjection", () => {
  const spec = {
    table: "people",
    subjectType: "person",
    types: ["fixture.person.created"],
    columns: ["name", "email"],
    personal: ["name", "email"],
    schema: z.object({ name: z.string().nullable(), email: z.string().nullable() }),
  } as const;

  it("makes a projection that reads what its schema accepts, column by column", () => {
    const projection = defineProjection(spec);
    expect(projection.read({ name: "Ana", email: null, extra: 1 })).toEqual({
      name: "Ana",
      email: null,
    });
    expect(projection.read({ name: 1 })).toBeUndefined();
    expect(projection.table).toBe("people");
    expect(projection.subjectType).toBe("person");
    expect(projection.types).toEqual(["fixture.person.created"]);
    expect(projection.personal).toEqual(["name", "email"]);
  });

  it("reads a field the schema leaves out as null", () => {
    const projection = defineProjection({
      ...spec,
      schema: z.object({ name: z.string().optional(), email: z.string().nullable() }),
    });
    expect(projection.read({ email: "a@x.test" })).toEqual({ name: null, email: "a@x.test" });
  });

  it.each([
    [
      "a table name with an uppercase letter",
      { table: "People" },
      "People is not a lowercase identifier",
    ],
    ["a table name with a dash", { table: "my-people" }, "my-people is not a lowercase identifier"],
    [
      "a table name that starts with a digit",
      { table: "1people" },
      "1people is not a lowercase identifier",
    ],
    [
      "a table name with a quote",
      { table: 'people"; drop table x; --' },
      "is not a lowercase identifier",
    ],
    [
      "a column name with a space",
      { columns: ["name", "e mail"], personal: [] },
      "e mail is not a lowercase identifier",
    ],
    ["the column id", { columns: ["id", "name"], personal: [] }, "column id is written by the kit"],
    ["the column seq", { columns: ["seq"], personal: [] }, "column seq is written by the kit"],
    [
      "the column deleted",
      { columns: ["deleted"], personal: [] },
      "column deleted is written by the kit",
    ],
    ["a column twice", { columns: ["name", "name"], personal: [] }, "a column is declared twice"],
    [
      "a personal column that is not a column",
      { personal: ["phone"] },
      "personal column phone is not one of its columns",
    ],
    ["no event type", { types: [] }, "it reads no event type"],
  ] as const)("refuses %s", (_name, change, message) => {
    expect(() => defineProjection({ ...spec, ...change, schema: z.object({}) })).toThrow(message);
  });
});
