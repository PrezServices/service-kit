import { describe, expect, it } from "vitest";
import type { Subscription } from "../src/core/events/delivery.ts";
import type { PublishedSchema } from "../src/core/schemas/events-schema.ts";
import { planPublished, subscriptionProblems } from "../src/lib/published-contract.ts";

const at = (version: number) => `contract/published/thing.made.v${version}.json`;

/** One published version, written the way `make contract` writes it. */
const published = (version: number, schema: unknown): PublishedSchema => ({
  type: "thing.made",
  version,
  path: at(version),
  schema,
  text: `${JSON.stringify(schema, null, 2)}\n`,
});

const base = {
  type: "object",
  properties: { id: { type: "string" }, name: { type: "string" } },
  required: ["id", "name"],
};
const withNote = {
  ...base,
  properties: { ...base.properties, note: { type: "string" } },
};
const withoutName = {
  ...base,
  properties: { id: { type: "string" } },
  required: ["id"],
};

const disk = (...files: [number, unknown][]): Map<string, string> =>
  new Map(files.map(([version, schema]) => [at(version), published(version, schema).text]));

describe("planPublished, row by row", () => {
  it.each([
    {
      row: "no change: identical",
      versions: [published(1, base)],
      files: disk([1, base]),
      refused: [],
      writes: [],
    },
    {
      row: "a new optional field: additive, rewritten",
      versions: [published(1, withNote)],
      files: disk([1, base]),
      refused: [],
      writes: [{ path: at(1), because: "differs" }],
    },
    {
      row: "a version with no file yet: new, written",
      versions: [published(1, base)],
      files: disk(),
      refused: [],
      writes: [{ path: at(1), because: "new" }],
    },
    {
      row: "the changed schema added as v2, with the v1 file kept: new version",
      versions: [published(1, base), published(2, withoutName)],
      files: disk([1, base]),
      refused: [],
      writes: [{ path: at(2), because: "new" }],
    },
    {
      row: "a removed field",
      versions: [published(1, withoutName)],
      files: disk([1, base]),
      refused: ["thing.made v1: breaking change at name. Publish it as v2."],
      writes: [],
    },
    {
      row: "a changed v2 asks for v3",
      versions: [published(1, base), published(2, withoutName)],
      files: disk([1, base], [2, base]),
      refused: ["thing.made v2: breaking change at name. Publish it as v3."],
      writes: [],
    },
    {
      row: "a breaking change and, beside it, an additive one on another version",
      versions: [published(1, withoutName), published(2, withNote)],
      files: disk([1, base], [2, base]),
      refused: ["thing.made v1: breaking change at name. Publish it as v2."],
      writes: [{ path: at(2), because: "differs" }],
    },
    {
      row: "a published version the contract dropped",
      versions: [published(2, base)],
      files: disk([1, base], [2, base]),
      refused: [
        `${at(1)} is published, and contract/events.ts no longer serves that version. Delete the file to remove the version.`,
      ],
      writes: [],
    },
    {
      row: "a published file that is not JSON",
      versions: [published(1, base)],
      files: new Map([[at(1), "{"]]),
      refused: [`${at(1)} is not JSON.`],
      writes: [],
    },
    {
      row: "a published file that is not a schema at all",
      versions: [published(1, base)],
      files: new Map([[at(1), "[]"]]),
      refused: ["thing.made v1: breaking change at the event. Publish it as v2."],
      writes: [],
    },
  ])("$row", ({ versions, files, refused, writes }) => {
    const plan = planPublished(versions, files);
    expect(plan.refused).toEqual(refused);
    expect(plan.writes.map(({ path, because }) => ({ path, because }))).toEqual(writes);
  });

  it("carries the text to write, which is the text of the version", () => {
    const plan = planPublished([published(1, withNote)], disk([1, base]));
    expect(plan.writes).toEqual([
      { path: at(1), because: "differs", text: published(1, withNote).text },
    ]);
  });
});

const subscription = (subscriber: string, types: readonly string[]): Subscription => ({
  subscriber,
  types,
  transport: "queue",
  binding: "TO_ANY",
});

const publishes = (type: string): boolean => ["thing.made", "thing.lost"].includes(type);

describe("subscriptionProblems, row by row", () => {
  it.each([
    { row: "no subscriptions", subscriptions: [], problems: [] },
    {
      row: "a subscription that sends types the service publishes",
      subscriptions: [subscription("alpha", ["thing.made", "thing.lost"])],
      problems: [],
    },
    {
      row: "a type nobody publishes",
      subscriptions: [subscription("alpha", ["thing.gone"])],
      problems: ["Subscription alpha reads thing.gone, which the service does not publish."],
    },
    {
      row: "a type nobody publishes among types that are published",
      subscriptions: [subscription("alpha", ["thing.made", "thing.gone", "thing.lost"])],
      problems: ["Subscription alpha reads thing.gone, which the service does not publish."],
    },
    {
      row: "each type nobody publishes, in the order of the file",
      subscriptions: [
        subscription("alpha", ["thing.gone"]),
        subscription("beta", ["thing.made"]),
        subscription("gamma", ["thing.lost", "thing.never", "thing.gone"]),
      ],
      problems: [
        "Subscription alpha reads thing.gone, which the service does not publish.",
        "Subscription gamma reads thing.never, which the service does not publish.",
        "Subscription gamma reads thing.gone, which the service does not publish.",
      ],
    },
  ])("$row", ({ subscriptions, problems }) => {
    expect(subscriptionProblems(subscriptions, publishes)).toEqual(problems);
  });
});
