import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { classifySchema } from "../src/lib/classify-schema.ts";

/** The part of JSON Schema the generated schemas use. */
interface Schema {
  readonly type: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly items?: Schema;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly description?: string;
}

const fieldName = fc.stringMatching(/^[a-z]{1,3}$/u);

const leaf: fc.Arbitrary<Schema> = fc.oneof(
  fc.constant({ type: "string" }),
  fc.integer({ min: 0, max: 5 }).map((minimum) => ({ type: "integer", minimum })),
  fc
    .uniqueArray(fc.stringMatching(/^[a-z]{1,4}$/u), { minLength: 1, maxLength: 4 })
    .map((values) => ({ type: "string", enum: values })),
);

const { schema } = fc.letrec<{ schema: Schema; object: Schema; list: Schema }>((tie) => ({
  schema: fc.oneof({ depthSize: "small" }, leaf, tie("object"), tie("list")),
  object: fc
    .uniqueArray(fc.tuple(fieldName, tie("schema"), fc.boolean()), {
      selector: ([name]) => name,
      minLength: 1,
      maxLength: 4,
    })
    .map((fields) => ({
      type: "object",
      properties: Object.fromEntries(fields.map(([name, child]) => [name, child])),
      required: fields.filter(([, , needed]) => needed).map(([name]) => name),
    })),
  list: tie("schema").map((items) => ({ type: "array", items })),
}));

/** A place in a schema: where it is, as the classifier names it, and the schema with it replaced. */
interface Place {
  readonly at: string;
  readonly node: Schema;
  readonly replace: (next: Schema) => Schema;
}

const places = (node: Schema, at: string, rebuild: (next: Schema) => Schema): Place[] => {
  const here: Place = { at, node, replace: rebuild };
  if (node.type === "object") {
    const properties = node.properties ?? {};
    return [
      here,
      ...Object.entries(properties).flatMap(([name, child]) =>
        places(child, at === "" ? name : `${at}.${name}`, (next) =>
          rebuild({ ...node, properties: { ...properties, [name]: next } }),
        ),
      ),
    ];
  }
  if (node.type === "array" && node.items !== undefined) {
    const { items } = node;
    return [here, ...places(items, `${at}[]`, (next) => rebuild({ ...node, items: next }))];
  }
  return [here];
};

const everyPlace = (root: Schema): Place[] => places(root, "", (next) => next);

const named = (at: string, name: string): string => (at === "" ? name : `${at}.${name}`);

const objectsOf = (root: Schema): Place[] =>
  everyPlace(root).filter(({ node }) => node.type === "object");

/** A choice among `count` things, wrapped around so any number picks one. */
const pick = <Item>(items: readonly Item[], choice: number): Item | undefined =>
  items[choice % Math.max(items.length, 1)];

const runs = { numRuns: 200 };

describe("the change classifier over any schema (requirement 11)", () => {
  it("calls a schema identical to itself, however its keys are ordered", () => {
    fc.assert(
      fc.property(schema, (root) => {
        const reordered: unknown = JSON.parse(
          JSON.stringify(root, (_key, value: unknown) =>
            typeof value === "object" && value !== null && !Array.isArray(value)
              ? Object.fromEntries(Object.entries(value).toReversed())
              : value,
          ),
        );
        expect(classifySchema(root, root)).toEqual({ kind: "identical" });
        expect(classifySchema(root, reordered)).toEqual({ kind: "identical" });
      }),
      runs,
    );
  });

  it("calls an optional field added anywhere additive, and its removal breaking at that field", () => {
    fc.assert(
      fc.property(schema, fc.nat(), (root, choice) => {
        const place = pick(objectsOf(root), choice);
        if (place === undefined) {
          return;
        }
        const wider = place.replace({
          ...place.node,
          properties: { ...place.node.properties, ZZ: { type: "string" } },
        });
        expect(classifySchema(root, wider)).toEqual({ kind: "additive" });
        expect(classifySchema(wider, root)).toEqual({
          kind: "breaking",
          at: named(place.at, "ZZ"),
        });
      }),
      runs,
    );
  });

  it("calls a field added as required breaking at that field", () => {
    fc.assert(
      fc.property(schema, fc.nat(), (root, choice) => {
        const place = pick(objectsOf(root), choice);
        if (place === undefined) {
          return;
        }
        const stricter = place.replace({
          ...place.node,
          properties: { ...place.node.properties, ZZ: { type: "string" } },
          required: [...(place.node.required ?? []), "ZZ"],
        });
        expect(classifySchema(root, stricter)).toEqual({
          kind: "breaking",
          at: named(place.at, "ZZ"),
        });
      }),
      runs,
    );
  });

  it("calls a field that has gone breaking at that field", () => {
    fc.assert(
      fc.property(schema, fc.nat(), fc.nat(), (root, objectChoice, fieldChoice) => {
        const place = pick(objectsOf(root), objectChoice);
        const name = pick(Object.keys(place?.node.properties ?? {}), fieldChoice);
        if (place === undefined || name === undefined) {
          return;
        }
        const { [name]: _gone, ...rest } = place.node.properties ?? {};
        const smaller = place.replace({
          ...place.node,
          properties: rest,
          required: (place.node.required ?? []).filter((other) => other !== name),
        });
        expect(classifySchema(root, smaller)).toEqual({
          kind: "breaking",
          at: named(place.at, name),
        });
      }),
      runs,
    );
  });

  it("calls a field that went from optional to required, or back, breaking at that field", () => {
    fc.assert(
      fc.property(schema, fc.nat(), fc.nat(), (root, objectChoice, fieldChoice) => {
        const place = pick(objectsOf(root), objectChoice);
        const name = pick(Object.keys(place?.node.properties ?? {}), fieldChoice);
        if (place === undefined || name === undefined) {
          return;
        }
        const required = place.node.required ?? [];
        const flipped = place.replace({
          ...place.node,
          required: required.includes(name)
            ? required.filter((other) => other !== name)
            : [...required, name],
        });
        const expected = { kind: "breaking", at: named(place.at, name) };
        expect(classifySchema(root, flipped)).toEqual(expected);
        expect(classifySchema(flipped, root)).toEqual(expected);
      }),
      runs,
    );
  });

  it("calls a field of another type breaking at that field", () => {
    fc.assert(
      fc.property(schema, fc.nat(), (root, choice) => {
        const place = pick(everyPlace(root), choice);
        if (place === undefined) {
          return;
        }
        const changed = place.replace({ type: "boolean" });
        expect(classifySchema(root, changed)).toEqual({ kind: "breaking", at: place.at });
      }),
      runs,
    );
  });

  it("calls a new description anywhere additive", () => {
    fc.assert(
      fc.property(schema, fc.nat(), (root, choice) => {
        const place = pick(everyPlace(root), choice);
        if (place === undefined) {
          return;
        }
        const described = place.replace({ ...place.node, description: "Said later" });
        expect(classifySchema(root, described)).toEqual({ kind: "additive" });
      }),
      runs,
    );
  });
});
