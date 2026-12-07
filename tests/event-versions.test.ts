import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  eventVersionsOf,
  newestOf,
  type OlderData,
  selectTypes,
  servedOf,
  versionProblems,
  windowProblem,
} from "../src/core/events/event-versions.ts";
import type { Json } from "../src/core/events/outbox.ts";

/** A table of served versions, by type, each version a placeholder, as the checks read only the numbers. */
const table = (served: Readonly<Record<string, readonly number[]>>) =>
  Object.fromEntries(
    Object.entries(served).map(([type, numbers]) => [
      type,
      Object.fromEntries(numbers.map((version) => [version, true])),
    ]),
  );

const keep = (data: Json): Json => data;

const ok = (...selectors: readonly (readonly [string, number])[]) => ({
  ok: true,
  selectors: selectors.map(([type, version]) => ({ type, version })),
});

const refused = (message: string) => ({ ok: false, message });

describe("windowProblem, decision table over the versions one type serves", () => {
  it.each([
    ["none", [], "thing.made serves no version."],
    ["one", [1], undefined],
    ["one, not v1", [7], undefined],
    ["two consecutive", [1, 2], undefined],
    ["two consecutive, higher", [9, 10], undefined],
    [
      "two with a gap",
      [1, 3],
      "thing.made serves v1, v3. Two served versions must be consecutive.",
    ],
    ["three consecutive", [1, 2, 3], "thing.made serves v1, v2, v3. Remove v1 before adding v3."],
    ["three with a gap", [1, 2, 4], "thing.made serves v1, v2, v4. Remove v1 before adding v4."],
    ["four", [3, 4, 5, 6], "thing.made serves v3, v4, v5, v6. Remove v3 before adding v6."],
  ] as const)("%s", (_name, served, problem) => {
    expect(windowProblem("thing.made", served)).toBe(problem);
  });
});

describe("versionProblems, decision table over what a service serves and derives", () => {
  const older: OlderData = { "thing.made": { 1: keep } };

  it.each([
    ["nothing", {}, {}, []],
    ["one version of one type", table({ "thing.made": [1] }), {}, []],
    ["two consecutive versions that derive the older", table({ "thing.made": [1, 2] }), older, []],
    [
      "two consecutive versions that derive nothing",
      table({ "thing.made": [1, 2] }),
      {},
      [
        "thing.made serves v1, v2 but derives no data for v1. Add it to olderData in contract/events.ts.",
      ],
    ],
    [
      "two versions that derive the newer, not the older",
      table({ "thing.made": [1, 2] }),
      { "thing.made": { 2: keep } },
      [
        "thing.made serves v1, v2 but derives no data for v1. Add it to olderData in contract/events.ts.",
        "thing.made derives data for v2, which it does not serve as the older of two versions.",
      ],
    ],
    [
      "one version that derives a version",
      table({ "thing.made": [1] }),
      older,
      ["thing.made derives data for v1, which it does not serve as the older of two versions."],
    ],
    [
      "a derive for a type that is not published",
      table({ "thing.made": [1] }),
      { "thing.gone": { 1: keep } },
      ["olderData has an entry for thing.gone, which the service does not publish."],
    ],
    [
      "three versions, which derive nothing more to say",
      table({ "thing.made": [1, 2, 3] }),
      older,
      ["thing.made serves v1, v2, v3. Remove v1 before adding v3."],
    ],
    [
      "a gap, which derive nothing more to say",
      table({ "thing.made": [1, 3] }),
      {},
      ["thing.made serves v1, v3. Two served versions must be consecutive."],
    ],
    [
      "two types, one of each kind, in the order of the table",
      table({ "thing.lost": [1, 2, 3], "thing.made": [1, 2] }),
      older,
      ["thing.lost serves v1, v2, v3. Remove v1 before adding v3."],
    ],
  ] as const)("%s", (_name, versions, derived, problems) => {
    expect(versionProblems(versions, derived)).toEqual(problems);
  });
});

describe("servedOf and newestOf", () => {
  it("list the numbers in ascending order, whatever the order of the table", () => {
    const versions = table({ "thing.made": [10, 2, 9] });
    expect(servedOf(versions, "thing.made")).toEqual([2, 9, 10]);
    expect(newestOf(versions, "thing.made")).toBe(10);
  });

  it("list them ascending for a table written newest first", () => {
    const versions = { "thing.made": { 2: true, 1: true } };
    expect(servedOf(versions, "thing.made")).toEqual([1, 2]);
    expect(newestOf(versions, "thing.made")).toBe(2);
  });

  it("say nothing of a type that is not in the table", () => {
    expect(servedOf({}, "thing.made")).toEqual([]);
    expect(newestOf({}, "thing.made")).toBeUndefined();
  });
});

describe("selectTypes, decision table over what the feed is asked for in `types`", () => {
  const versions = table({ "thing.made": [1, 2], "thing.lost": [1] });
  const select = (types: string | undefined) => selectTypes(versions, types);

  it.each([
    [
      "no types: every type at its newest version",
      undefined,
      ok(["thing.made", 2], ["thing.lost", 1]),
    ],
    ["a type: its newest version", "thing.made", ok(["thing.made", 2])],
    ["a type at the newest version", "thing.made@2", ok(["thing.made", 2])],
    ["a type at the older version", "thing.made@1", ok(["thing.made", 1])],
    ["a type that serves one version, bare", "thing.lost", ok(["thing.lost", 1])],
    ["a type that serves one version, at it", "thing.lost@1", ok(["thing.lost", 1])],
    [
      "both versions of a type",
      "thing.made@1,thing.made@2",
      ok(["thing.made", 1], ["thing.made", 2]),
    ],
    [
      "the entries in the order given",
      "thing.lost,thing.made@1",
      ok(["thing.lost", 1], ["thing.made", 1]),
    ],
    [
      "a type twice, once bare and once at its newest",
      "thing.made,thing.made@2",
      ok(["thing.made", 2]),
    ],
    ["a type twice, bare", "thing.lost,thing.lost", ok(["thing.lost", 1])],
    [
      "a version that is not served",
      "thing.made@3",
      refused("Unknown event version: thing.made@3."),
    ],
    ["version 0", "thing.made@0", refused("Unknown event version: thing.made@0.")],
    ["a negative version", "thing.made@-1", refused("Unknown event version: thing.made@-1.")],
    ["a version with a sign", "thing.made@+1", refused("Unknown event version: thing.made@+1.")],
    [
      "a version with a leading zero",
      "thing.made@01",
      refused("Unknown event version: thing.made@01."),
    ],
    [
      "a version that is not a number",
      "thing.made@one",
      refused("Unknown event version: thing.made@one."),
    ],
    [
      "a version that is a decimal",
      "thing.made@1.0",
      refused("Unknown event version: thing.made@1.0."),
    ],
    [
      "a version that is huge",
      "thing.made@99999999999",
      refused("Unknown event version: thing.made@99999999999."),
    ],
    ["an empty version", "thing.made@", refused("Unknown event version: thing.made@.")],
    ["two versions given", "thing.made@1@2", refused("Unknown event version: thing.made@1@2.")],
    ["a type that is not served", "thing.gone", refused("Unknown event type: thing.gone.")],
    [
      "a type that is not served, with a version",
      "thing.gone@1",
      refused("Unknown event type: thing.gone."),
    ],
    ["an empty entry", "", refused("Unknown event type: .")],
    ["an empty entry between two", "thing.made,,thing.lost", refused("Unknown event type: .")],
    ["an @ with no type", "@1", refused("Unknown event type: .")],
    [
      "the first refusal, when two entries are wrong",
      "thing.gone,thing.made@9",
      refused("Unknown event type: thing.gone."),
    ],
    [
      "a refused entry after good ones",
      "thing.made@1,thing.made@3",
      refused("Unknown event version: thing.made@3."),
    ],
  ] as const)("%s", (_name, types, expected) => {
    expect(select(types)).toEqual(expected);
  });

  it("leaves out a type whose table holds no version, when it reads every type", () => {
    expect(selectTypes({ "thing.made": { 1: true }, "thing.empty": {} })).toEqual(
      ok(["thing.made", 1]),
    );
  });

  it("refuses a type whose table holds no version, by its version", () => {
    expect(selectTypes({ "thing.empty": {} }, "thing.empty")).toEqual(
      refused("Unknown event version: thing.empty."),
    );
  });
});

describe("eventVersionsOf, what the outbox reads of the versions a service serves", () => {
  const versions = eventVersionsOf(
    { "thing.made": { 2: true, 1: true }, "thing.lost": { 1: true } },
    {
      "thing.made": {
        1: (newest) => ({ name: z.object({ name: z.string() }).parse(newest).name }),
      },
    },
  );

  it("lists the versions of a type oldest first, and none for a type it does not serve", () => {
    expect(versions.served("thing.made")).toEqual([1, 2]);
    expect(versions.served("thing.lost")).toEqual([1]);
    expect(versions.served("thing.gone")).toEqual([]);
  });

  it("derives the older data from the newest", () => {
    expect(versions.derive("thing.made", 1, { name: "A", label: "B" })).toEqual({ name: "A" });
  });

  it.each([
    ["a version with no function", "thing.made", 2],
    ["a type with no function", "thing.lost", 1],
    ["a type it does not serve", "thing.gone", 1],
  ] as const)("throws for %s, naming the type and the version", (_name, type, version) => {
    expect(() => versions.derive(type, version, { name: "A" })).toThrow(
      `${type} v${version} has no function that derives its data.`,
    );
  });
});
