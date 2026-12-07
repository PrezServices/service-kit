import { describe, expect, it } from "vitest";
import { parseSubscriptions } from "../src/core/schemas/subscriptions.ts";
import subscriptionsFile from "./fixtures/subscriptions.json";

const service = "the-service";

const entry = {
  subscriber: "billing",
  types: ["example.item.created"],
  transport: "queue",
  binding: "TO_BILLING",
};

const read = { publisher: "ledger", type: "ledger.entry.posted", version: 1 };

const none = { subscriptions: [], reads: [] };

const parse = (json: unknown) => parseSubscriptions(json, service);

const problems = (json: unknown): readonly string[] => {
  const parsed = parse(json);
  if (parsed.ok) {
    throw new Error("The file was read, and should not have been.");
  }
  return parsed.error;
};

describe("parseSubscriptions, decision table over the file", () => {
  it("reads the fixture subscriber of the tests", () => {
    expect(parse(subscriptionsFile)).toEqual({
      ok: true,
      value: {
        subscriptions: [
          {
            subscriber: "fixture-subscriber",
            types: ["example.item.created", "example.item.changed"],
            transport: "queue",
            binding: "TO_FIXTURE_SUBSCRIBER",
          },
        ],
        reads: [],
      },
    });
  });

  it("reads two subscribers, each with its own binding", () => {
    const other = { ...entry, subscriber: "search", binding: "TO_SEARCH" };
    expect(parse({ subscriptions: [entry, other], reads: [] })).toEqual({
      ok: true,
      value: { subscriptions: [entry, other], reads: [] },
    });
  });

  it("names a transport the kit has no adapter for, and the subscriber that asked for it", () => {
    expect(problems({ ...none, subscriptions: [{ ...entry, transport: "http" }] })).toEqual([
      "Unknown transport http for subscriber billing.",
    ]);
    expect(problems({ ...none, subscriptions: [{ ...entry, transport: "" }] })).toEqual([
      "Unknown transport  for subscriber billing.",
    ]);
  });

  it("names a subscriber listed twice, and a binding listed twice", () => {
    const sameName = { ...entry, binding: "TO_OTHER" };
    expect(problems({ ...none, subscriptions: [entry, sameName] })).toEqual([
      "Subscriber billing is listed more than once.",
    ]);
    const sameBinding = { ...entry, subscriber: "search" };
    expect(problems({ ...none, subscriptions: [entry, sameBinding] })).toEqual([
      "Binding TO_BILLING is listed more than once.",
    ]);
    expect(problems({ ...none, subscriptions: [entry, entry] })).toEqual([
      "Subscriber billing is listed more than once.",
      "Binding TO_BILLING is listed more than once.",
    ]);
  });

  it("refuses a subscriber whose name ends in -dlq, because its queue would be taken for a dead letter queue", () => {
    expect(problems({ ...none, subscriptions: [{ ...entry, subscriber: "billing-dlq" }] })).toEqual(
      [
        "Subscriber billing-dlq may not end in -dlq: its queue would be taken for a dead letter queue.",
      ],
    );
  });

  it.each(["dlq-billing", "billing-dlqs", "billing-dlq-two", "dlq"])(
    "reads a subscriber named %s, which does not end in -dlq",
    (subscriber) => {
      expect(parse({ ...none, subscriptions: [{ ...entry, subscriber }] })).toEqual({
        ok: true,
        value: { subscriptions: [{ ...entry, subscriber }], reads: [] },
      });
    },
  );

  it("names every unknown transport, one per entry", () => {
    const second = { ...entry, subscriber: "search", binding: "TO_SEARCH", transport: "kafka" };
    expect(problems({ ...none, subscriptions: [{ ...entry, transport: "http" }, second] })).toEqual(
      [
        "Unknown transport http for subscriber billing.",
        "Unknown transport kafka for subscriber search.",
      ],
    );
  });

  it.each([
    ["a file that is not an object", "[]", "subscriptions.json: the file: "],
    ["no subscriptions", { reads: [] }, "subscriptions.json: subscriptions: "],
    ["no reads", { subscriptions: [] }, "subscriptions.json: reads: "],
    ["a field the file does not know", { ...none, extra: 1 }, "subscriptions.json: the file: "],
    [
      "an entry that is not an object",
      { ...none, subscriptions: [1] },
      "subscriptions.json: subscriptions.0: ",
    ],
    [
      "a subscriber name in capitals",
      { ...none, subscriptions: [{ ...entry, subscriber: "Billing" }] },
      "subscriptions.json: subscriptions.0.subscriber: ",
    ],
    [
      "no types",
      { ...none, subscriptions: [{ ...entry, types: [] }] },
      "subscriptions.json: subscriptions.0.types: ",
    ],
    [
      "an empty type",
      { ...none, subscriptions: [{ ...entry, types: [""] }] },
      "subscriptions.json: subscriptions.0.types.0: ",
    ],
    [
      "a version, which a subscription no longer has",
      { ...none, subscriptions: [{ ...entry, version: 1 }] },
      "subscriptions.json: subscriptions.0: ",
    ],
    [
      "a binding in lower case",
      { ...none, subscriptions: [{ ...entry, binding: "to_billing" }] },
      "subscriptions.json: subscriptions.0.binding: ",
    ],
    [
      "an entry with a field it does not know",
      { ...none, subscriptions: [{ ...entry, queue: "q" }] },
      "subscriptions.json: subscriptions.0: ",
    ],
  ])("names %s", (_label, json, start) => {
    const found = problems(json);
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]?.startsWith(start)).toBe(true);
  });
});

describe("parseSubscriptions, decision table over reads", () => {
  it("reads one type at one version for each entry, in the order of the file", () => {
    const second = { publisher: "billing", type: "billing.invoice.paid", version: 3 };
    expect(parse({ subscriptions: [], reads: [read, second] })).toEqual({
      ok: true,
      value: { subscriptions: [], reads: [read, second] },
    });
  });

  it("reads two types of one publisher", () => {
    const sibling = { ...read, type: "ledger.entry.voided" };
    expect(parse({ subscriptions: [], reads: [read, sibling] })).toMatchObject({ ok: true });
  });

  it("stops when a type is read twice, at the same version or at two, and names the service", () => {
    expect(problems({ subscriptions: [], reads: [read, read] })).toEqual([
      "subscriptions.json: the-service reads ledger.entry.posted twice.",
    ]);
    expect(problems({ subscriptions: [], reads: [read, { ...read, version: 2 }] })).toEqual([
      "subscriptions.json: the-service reads ledger.entry.posted twice.",
    ]);
  });

  it("stops when two publishers are read for one type, because a type is read once", () => {
    expect(problems({ subscriptions: [], reads: [read, { ...read, publisher: "other" }] })).toEqual(
      ["subscriptions.json: the-service reads ledger.entry.posted twice."],
    );
  });

  it("names each repeated type once, however often it repeats, and in the order it first repeats", () => {
    const other = { ...read, type: "billing.invoice.paid" };
    expect(problems({ subscriptions: [], reads: [read, other, read, other, read] })).toEqual([
      "subscriptions.json: the-service reads ledger.entry.posted twice.",
      "subscriptions.json: the-service reads billing.invoice.paid twice.",
    ]);
  });

  it("words the problem with the service name it was given", () => {
    expect(
      parseSubscriptions({ subscriptions: [], reads: [read, read] }, "another-service"),
    ).toEqual({
      ok: false,
      error: ["subscriptions.json: another-service reads ledger.entry.posted twice."],
    });
  });

  it("names a repeated read together with another problem of the file", () => {
    expect(
      problems({ subscriptions: [{ ...entry, transport: "http" }], reads: [read, read] }),
    ).toEqual([
      "Unknown transport http for subscriber billing.",
      "subscriptions.json: the-service reads ledger.entry.posted twice.",
    ]);
  });

  it.each([
    ["a read that is not an object", [1], "subscriptions.json: reads.0: "],
    ["no publisher", [{ type: read.type, version: 1 }], "subscriptions.json: reads.0.publisher: "],
    ["an empty publisher", [{ ...read, publisher: "" }], "subscriptions.json: reads.0.publisher: "],
    ["no type", [{ publisher: read.publisher, version: 1 }], "subscriptions.json: reads.0.type: "],
    ["an empty type", [{ ...read, type: "" }], "subscriptions.json: reads.0.type: "],
    [
      "no version",
      [{ publisher: read.publisher, type: read.type }],
      "subscriptions.json: reads.0.version: ",
    ],
    ["a version of 0", [{ ...read, version: 0 }], "subscriptions.json: reads.0.version: "],
    [
      "a version that is not a whole number",
      [{ ...read, version: 1.5 }],
      "subscriptions.json: reads.0.version: ",
    ],
    [
      "a version that is text",
      [{ ...read, version: "1" }],
      "subscriptions.json: reads.0.version: ",
    ],
    ["a field it does not know", [{ ...read, types: [] }], "subscriptions.json: reads.0: "],
    [
      "several versions of one read",
      [{ ...read, versions: [1, 2] }],
      "subscriptions.json: reads.0: ",
    ],
  ])("names %s", (_label, reads, start) => {
    const found = problems({ subscriptions: [], reads });
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]?.startsWith(start)).toBe(true);
  });
});
