import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildEventsSchema, buildPublishedSchemas } from "../src/core/schemas/events-schema.ts";

const title = "example-service events";

const publishedFolder = "contract/published";

describe("the generator of the event schemas", () => {
  const closedAtTop = { "example.thing.made": z.strictObject({ id: z.string() }) };
  const closedInside = {
    "example.thing.made": z.object({ data: z.strictObject({ id: z.string() }) }),
  };
  const closedInList = {
    "example.thing.made": z.object({ things: z.array(z.strictObject({ id: z.string() })) }),
  };
  const closedInOther = {
    "example.thing.made": z.object({ id: z.string() }),
    "example.thing.moved": z.object({ data: z.strictObject({ id: z.string() }) }),
  };

  const closedInChoice = {
    "example.thing.made": z.object({
      data: z.union([z.object({ id: z.string() }), z.strictObject({ name: z.string() })]),
    }),
  };

  it.each([
    ["at the top of an event", closedAtTop, "example.thing.made"],
    [
      "in the second branch of a choice",
      closedInChoice,
      "example.thing.made/properties/data/anyOf/1",
    ],
    ["inside an event", closedInside, "example.thing.made/properties/data"],
    ["inside a list", closedInList, "example.thing.made/properties/things/items"],
    ["in the second of two events", closedInOther, "example.thing.moved/properties/data"],
  ])("refuses a schema that closes an object %s, and says where", (_label, table, path) => {
    expect(() => buildEventsSchema(table, title)).toThrow(
      `${path} sets additionalProperties: false`,
    );
  });

  it("names every closed object it finds", () => {
    const both = {
      "example.thing.made": z.strictObject({ id: z.string() }),
      "example.thing.moved": z.strictObject({ id: z.string() }),
    };
    expect(() => buildEventsSchema(both, title)).toThrow(
      "example.thing.made sets additionalProperties: false; example.thing.moved sets additionalProperties: false",
    );
  });

  it("writes a schema that leaves objects open, with its keys in a fixed order and a final newline", () => {
    const text = buildEventsSchema(
      { "example.thing.made": z.object({ id: z.string(), a: z.number() }) },
      title,
    );
    expect(text.endsWith("}\n")).toBe(true);
    expect(JSON.parse(text)).toEqual({
      title,
      events: {
        "example.thing.made": {
          type: "object",
          properties: { a: { type: "number" }, id: { type: "string" } },
          required: ["id", "a"],
        },
      },
    });
    expect(text.indexOf('"a"')).toBeLessThan(text.indexOf('"id"'));
  });

  it("leaves open an object that holds a map, a default of false or a null, which close nothing", () => {
    const open = z.object({
      labels: z.record(z.string(), z.string()),
      archived: z.boolean().default(false),
      owner: z.string().nullable().default(null),
    });
    expect(() => buildEventsSchema({ "example.thing.made": open }, title)).not.toThrow();
    expect(() =>
      buildPublishedSchemas({ "example.thing.made": { 1: open } }, publishedFolder),
    ).not.toThrow();
  });

  it("describes an event as a reader sends it, so a field with a default is one it may leave out", () => {
    const sent = z.object({ id: z.string(), size: z.int().default(1) });
    expect(JSON.parse(buildEventsSchema({ "example.thing.made": sent }, title))).toMatchObject({
      events: { "example.thing.made": { required: ["id"] } },
    });
    const [file] = buildPublishedSchemas({ "example.thing.made": { 1: sent } }, publishedFolder);
    expect(file?.schema).toMatchObject({ required: ["id"] });
  });

  it("refuses a schema that JSON Schema cannot describe, rather than publish a guess", () => {
    expect(() =>
      buildEventsSchema({ "example.thing.made": z.object({ at: z.date() }) }, title),
    ).toThrow();
  });
});
