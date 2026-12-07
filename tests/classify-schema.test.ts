import { describe, expect, it } from "vitest";
import { z } from "zod";
import { jsonSchema } from "../src/core/schemas/json-schema.ts";
import { classifySchema, type SchemaChange } from "../src/lib/classify-schema.ts";

const identical: SchemaChange = { kind: "identical" };
const additive: SchemaChange = { kind: "additive" };
const breakingAt = (at: string): SchemaChange => ({ kind: "breaking", at });

/** An event the way a reader gets it: an envelope with a `pos` and a `data` of the given fields. */
const event = (data: Record<string, z.ZodType>, top: Record<string, z.ZodType> = {}) =>
  z.object({ pos: z.int().min(1), ...top, data: z.object(data) });

const item = {
  id: z.string(),
  name: z.string(),
  state: z.enum(["open", "closed"]),
};

/** A schema with one field, `a`, shaped as given. */
const withField = (schema: unknown) => ({ type: "object", properties: { a: schema } });

/** A schema with one string field, `a`, that allows `values`. */
const enumField = (values: unknown) => withField({ type: "string", enum: values });

/** A schema with one field, `a`, that is an enum of the text "open", beside the keywords in `extra`. */
const openEnum = (extra: Record<string, unknown>) =>
  withField({ type: "string", enum: "open", ...extra });

/** A schema with one field, `a`, that is a `keyword` of two entries, the first a string and the second as given. */
const entriesField = (keyword: string, second: unknown) =>
  withField({ [keyword]: [{ type: "string" }, second] });

/** A schema with one field, `a`, that is a choice between the `kinds`. */
const choiceOf = (...kinds: string[]) => withField({ anyOf: kinds.map((type) => ({ type })) });

/** A schema with one field, `a`, whose `type` is the list `type`. */
const typesField = (type: string[]) => withField({ type });

const classify = (published: z.ZodType, current: z.ZodType): SchemaChange =>
  classifySchema(jsonSchema(published, "input"), jsonSchema(current, "input"));

describe("the change classifier, row by row (requirement 11)", () => {
  it.each([
    ["no change", event(item), event(item), identical],
    [
      "the same fields written in another order",
      event(item),
      event({ state: item.state, name: item.name, id: item.id }),
      additive,
    ],
  ])("class: %s", (_label, published, current, expected) => {
    expect(classify(published, current)).toEqual(expected);
  });

  it.each([
    ["a new optional field in data", event(item), event({ ...item, note: z.string().optional() })],
    [
      "a new optional field beside data",
      event(item),
      event(item, { trace: z.string().optional() }),
    ],
    [
      "a new optional field inside the items of a list",
      event({ ...item, tags: z.array(z.object({ label: z.string() })) }),
      event({
        ...item,
        tags: z.array(z.object({ label: z.string(), colour: z.string().optional() })),
      }),
    ],
    [
      "a new optional field inside an object that may be null",
      event({ ...item, owner: z.object({ id: z.string() }).nullable() }),
      event({
        ...item,
        owner: z.object({ id: z.string(), email: z.string().optional() }).nullable(),
      }),
    ],
    [
      "a new optional field with a type of its own",
      event(item),
      event({ ...item, size: z.int().min(0).max(9).optional() }),
    ],
    [
      "a new description on a field, which a reader does not see",
      event(item),
      event({ ...item, name: z.string().describe("What the item is called") }),
    ],
    [
      "an enum written with its values in another order",
      event(item),
      event({ ...item, state: z.enum(["closed", "open"]) }),
    ],
  ])("additive: %s", (_label, published, current) => {
    expect(classify(published, current)).toEqual(additive);
  });

  it.each([
    ["a removed field", event(item), event({ id: item.id, state: item.state }), "data.name"],
    ["a removed field beside data", event(item, { trace: z.string() }), event(item), "trace"],
    [
      "a removed optional field",
      event({ ...item, note: z.string().optional() }),
      event(item),
      "data.note",
    ],
    [
      "a removed field inside the items of a list",
      event({ ...item, tags: z.array(z.object({ label: z.string(), colour: z.string() })) }),
      event({ ...item, tags: z.array(z.object({ label: z.string() })) }),
      "data.tags[].colour",
    ],
    ["a changed type", event(item), event({ ...item, name: z.number() }), "data.name"],
    [
      "a changed type of a list's items",
      event({ ...item, tags: z.array(z.string()) }),
      event({ ...item, tags: z.array(z.number()) }),
      "data.tags[]",
    ],
    [
      "an optional field made required",
      event({ ...item, note: z.string().optional() }),
      event({ ...item, note: z.string() }),
      "data.note",
    ],
    [
      "a required field made optional",
      event(item),
      event({ ...item, name: z.string().optional() }),
      "data.name",
    ],
    ["a new required field", event(item), event({ ...item, owner: z.string() }), "data.owner"],
    [
      "an enum with a new value",
      event(item),
      event({ ...item, state: z.enum(["open", "closed", "lost"]) }),
      "data.state",
    ],
    [
      "an enum that lost a value",
      event(item),
      event({ ...item, state: z.enum(["open"]) }),
      "data.state",
    ],
    [
      "a field that may no longer be null",
      event({ ...item, owner: z.string().nullable() }),
      event({ ...item, owner: z.string() }),
      "data.owner",
    ],
    [
      "a field that may now be null",
      event({ ...item, owner: z.string() }),
      event({ ...item, owner: z.string().nullable() }),
      "data.owner",
    ],
    [
      "a field that lost a branch it could be",
      event({ ...item, owner: z.union([z.string(), z.number()]) }),
      event({ ...item, owner: z.union([z.string()]) }),
      "data.owner",
    ],
    [
      "a limit that moved",
      event({ ...item, name: z.string().max(10) }),
      event({ ...item, name: z.string().max(20) }),
      "data.name",
    ],
    [
      "a limit that was added",
      event(item),
      event({ ...item, name: z.string().min(1) }),
      "data.name",
    ],
    [
      "a pattern that changed",
      event({ ...item, id: z.string().regex(/^a/u) }),
      event({ ...item, id: z.string().regex(/^b/u) }),
      "data.id",
    ],
    [
      "a field renamed, which is a removed field and a new one",
      event(item),
      event({ id: item.id, title: item.name, state: item.state }),
      "data.name",
    ],
    [
      "a values-of-a-map type that changed",
      event({ ...item, labels: z.record(z.string(), z.string()) }),
      event({ ...item, labels: z.record(z.string(), z.number()) }),
      "data.labels.*",
    ],
    [
      "a field inside a field that changed",
      event({ ...item, owner: z.object({ id: z.string(), age: z.number() }) }),
      event({ ...item, owner: z.object({ id: z.string(), age: z.string() }) }),
      "data.owner.age",
    ],
  ])("breaking: %s", (_label, published, current, at) => {
    expect(classify(published, current)).toEqual(breakingAt(at));
  });

  it("names the schema as a whole when that is where the difference is", () => {
    expect(classifySchema({ type: "object" }, { type: "array" })).toEqual(breakingAt(""));
  });

  it.each([
    ["a type that is not a schema", { type: "object", properties: { a: true } }],
    ["a field that is no longer a schema", { type: "object", properties: { a: "text" } }],
  ])("calls %s breaking, as it would any other difference it cannot read", (_label, current) => {
    expect(
      classifySchema({ type: "object", properties: { a: { type: "string" } } }, current),
    ).toEqual(breakingAt("a"));
  });

  it("is not moved by what a schema says about itself", () => {
    expect(
      classifySchema(
        { type: "string", description: "Before", title: "A", examples: ["x"], $comment: "c" },
        { type: "string", description: "After", title: "B", examples: ["y"], $comment: "d" },
      ),
    ).toEqual(additive);
  });

  it.each([
    ["an empty schema made a boolean", {}, true],
    ["an empty schema made a list", {}, []],
    ["an empty schema made text", {}, "text"],
    ["an empty schema made null", {}, null],
    ["a list made an empty schema", [], {}],
    ["null made an empty schema", null, {}],
    ["one boolean made the other", true, false],
    ["text made other text", "a", "b"],
  ])(
    "calls a field that is %s breaking, because a boolean, a list or text is no schema",
    (_label, before, after) => {
      expect(classifySchema(withField(before), withField(after))).toEqual(breakingAt("a"));
    },
  );

  it("calls a field that is no schema on both sides, and the same, as it was", () => {
    const published = withField(true);
    const current = { ...withField(true), properties: { a: true, b: { type: "string" } } };
    expect(classifySchema(published, current)).toEqual(additive);
  });

  it("names the schema as a whole, not a field inside it, when the type changed beside a field", () => {
    const before = { type: "object", properties: { a: { type: "string" } } };
    const after = { type: "array", properties: { a: { type: "number" } } };
    expect(classifySchema(before, after)).toEqual(breakingAt(""));
    expect(
      classifySchema(
        { properties: before.properties, type: "object" },
        { properties: after.properties, type: "array" },
      ),
    ).toEqual(breakingAt(""));
  });

  it("looks at the keywords in alphabetical order after type, whatever order they were written in", () => {
    const written = {
      type: "object",
      required: ["a"],
      properties: { a: { type: "string" } },
      items: { type: "string" },
    };
    const changed = {
      type: "object",
      required: [],
      properties: { a: { type: "number" } },
      items: { type: "number" },
    };
    expect(classifySchema(written, changed)).toEqual(breakingAt("[]"));
    expect(
      classifySchema(
        { items: written.items, properties: written.properties, required: written.required },
        { items: changed.items, properties: changed.properties, required: changed.required },
      ),
    ).toEqual(breakingAt("[]"));
  });

  it("names the field that comes first by name when several changed, however they were written", () => {
    const published = {
      type: "object",
      properties: { z: { type: "string" }, a: { type: "string" } },
    };
    const current = {
      type: "object",
      properties: { z: { type: "number" }, a: { type: "number" } },
    };
    expect(classifySchema(published, current)).toEqual(breakingAt("a"));
  });

  it("names the field that comes first by name when several became required, however they were written", () => {
    const fields = { type: "object", properties: { z: { type: "string" }, a: { type: "string" } } };
    expect(classifySchema(fields, { ...fields, required: ["z", "a"] })).toEqual(breakingAt("a"));
    expect(classifySchema({ ...fields, required: ["z", "a"] }, fields)).toEqual(breakingAt("a"));
  });

  it("reads a required that is not a list as no field being required, and a name that is not text as no name", () => {
    const fields = { type: "object", properties: { a: { type: "string" } } };
    expect(classifySchema(fields, { ...fields, required: ["a"] })).toEqual(breakingAt("a"));
    expect(classifySchema({ ...fields, required: ["a"] }, fields)).toEqual(breakingAt("a"));
    expect(classifySchema({ ...fields, required: "a" }, { ...fields, required: ["a"] })).toEqual(
      breakingAt("a"),
    );
    expect(
      classifySchema({ ...fields, required: ["a", 1] }, { ...fields, required: ["a"] }),
    ).toEqual(additive);
  });

  it("names a field that sorts late when a required that is no list drops or gives its requirement", () => {
    const fields = { type: "object", properties: { z: { type: "string" } } };
    expect(classifySchema({ ...fields, required: ["z"] }, { ...fields, required: "z" })).toEqual(
      breakingAt("z"),
    );
    expect(classifySchema({ ...fields, required: "z" }, { ...fields, required: ["z"] })).toEqual(
      breakingAt("z"),
    );
  });

  it.each([
    ["a value replaced by another", ["open", "closed"], ["open", "lost"]],
    [
      "a value replaced by another, written the other way round",
      ["lost", "open"],
      ["open", "closed"],
    ],
    ["a list that is no longer a list", ["open"], "open"],
    ["text that became a list", "open", ["open"]],
    ["an enum that was dropped", ["open"], undefined],
    ["an enum that was added", undefined, ["open"]],
  ])("calls an enum with %s breaking, though it has as many values", (_label, before, after) => {
    expect(classifySchema(enumField(before), enumField(after))).toEqual(breakingAt("a"));
  });

  it("calls an enum that is not a list, and is unchanged, as it was", () => {
    expect(classifySchema(openEnum({}), openEnum({ description: "A state." }))).toEqual(additive);
  });

  it.each(["anyOf", "oneOf", "allOf", "prefixItems"])(
    "reads each entry of %s in its own place, and names the one that broke by its index",
    (keyword) => {
      const field = (second: unknown) => entriesField(keyword, second);
      const wider = { type: "object", properties: { id: { type: "string" } } };
      const widest = { ...wider, properties: { ...wider.properties, note: { type: "string" } } };
      expect(classifySchema(field(wider), field(widest))).toEqual(additive);
      expect(classifySchema(field(wider), field({ ...wider, type: "array" }))).toEqual(
        breakingAt(`a.${keyword}[1]`),
      );
      expect(
        classifySchema(field(wider), field({ ...wider, properties: { id: { type: "number" } } })),
      ).toEqual(breakingAt(`a.${keyword}[1].id`));
    },
  );

  it("calls a choice with a branch more or fewer breaking, at the choice itself", () => {
    expect(
      classifySchema(choiceOf("string", "number"), choiceOf("string", "number", "null")),
    ).toEqual(breakingAt("a"));
    expect(
      classifySchema(choiceOf("string", "number", "null"), choiceOf("string", "number")),
    ).toEqual(breakingAt("a"));
  });

  it("calls a choice that appeared or went, with nothing beside it that changed, breaking at its field", () => {
    const choice = { anyOf: [{ type: "string" }] };
    expect(classifySchema(withField({}), withField(choice))).toEqual(breakingAt("a"));
    expect(classifySchema(withField(choice), withField({}))).toEqual(breakingAt("a"));
  });

  it("calls a type that is a list of types breaking at the field, not at one of its entries", () => {
    expect(classifySchema(typesField(["string"]), typesField(["number"]))).toEqual(breakingAt("a"));
    expect(
      classifySchema(typesField(["string", "null"]), typesField(["string", "number"])),
    ).toEqual(breakingAt("a"));
  });

  it.each([
    ["added", {}, { not: { const: "x" } }],
    ["removed", { not: { const: "x" } }, {}],
    ["changed", { not: { const: "x" } }, { not: { const: "y" } }],
  ])(
    "calls a keyword the classifier has no row for, %s, breaking at its field and not inside it",
    (_label, before, after) => {
      expect(classifySchema(withField(before), withField(after))).toEqual(breakingAt("a"));
    },
  );

  it("finds the first difference in a fixed order when there are several", () => {
    const published = jsonSchema(event(item), "input");
    const current = jsonSchema(event({ id: z.number(), state: z.number() }), "input");
    expect(classifySchema(published, current)).toEqual(breakingAt("data.id"));
  });
});
