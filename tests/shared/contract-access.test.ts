import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { mayReadContract } from "../../src/core/http/contract-access.ts";
import {
  internalPrincipal,
  type Principal,
  publicPrincipal,
} from "../../src/core/http/principal.ts";
import * as sameTextModule from "../../src/core/shared/same-text.ts";

const outside: Principal = publicPrincipal(new Headers());
const inside: Principal = internalPrincipal(new Headers(), { caller: "reader" });

const key = "dev-contract-read-key";

describe("mayReadContract, decision table over who calls, what the Worker holds and what is sent", () => {
  it.each([
    { row: "an internal caller that shows no key", who: inside, held: key, sent: undefined },
    { row: "an internal caller that shows a wrong key", who: inside, held: key, sent: "Bearer no" },
    { row: "an internal caller on a Worker with no key", who: inside, held: undefined, sent: "" },
    { row: "an internal caller on a Worker with an empty key", who: inside, held: "", sent: "" },
  ])("lets in $row", async ({ who, held, sent }) => {
    expect(await mayReadContract(who, held, sent)).toBe(true);
  });

  it.each([
    { row: "the key", sent: `Bearer ${key}` },
    { row: "the key, with the scheme in lower case", sent: `bearer ${key}` },
    { row: "the key, with the scheme in capitals", sent: `BEARER ${key}` },
  ])("lets in a public caller that shows $row", async ({ sent }) => {
    expect(await mayReadContract(outside, key, sent)).toBe(true);
  });

  it.each([
    { row: "no header", sent: undefined },
    { row: "an empty header", sent: "" },
    { row: "the key with no scheme", sent: key },
    { row: "another scheme", sent: `Basic ${key}` },
    { row: "the scheme with no key", sent: "Bearer" },
    { row: "the scheme and a space with no key", sent: "Bearer " },
    { row: "a scheme that only starts with Bearer", sent: `Bearers ${key}` },
    { row: "something before the scheme", sent: `x Bearer ${key}` },
    { row: "two spaces before the key", sent: `Bearer  ${key}` },
    { row: "a tab before the key", sent: `Bearer\t${key}` },
    { row: "a space after the key", sent: `Bearer ${key} ` },
    { row: "a line break after the key", sent: `Bearer ${key}\nmore` },
    { row: "a wrong key", sent: "Bearer dev-contract-read-kex" },
    { row: "the key in another case", sent: `Bearer ${key.toUpperCase()}` },
    { row: "the start of the key", sent: `Bearer ${key.slice(0, -1)}` },
    { row: "the key and one more character", sent: `Bearer ${key}x` },
    { row: "the key twice", sent: `Bearer ${key}${key}` },
  ])("refuses a public caller that shows $row", async ({ sent }) => {
    expect(await mayReadContract(outside, key, sent)).toBe(false);
  });

  it.each([
    { row: "no key", held: undefined },
    { row: "an empty key", held: "" },
  ])("refuses every public caller when the Worker holds $row", async ({ held }) => {
    const sent = [
      undefined,
      "",
      "Bearer",
      "Bearer ",
      "Bearer undefined",
      "Bearer null",
      "Bearer x",
      `Bearer ${key}`,
    ];
    const answers = await Promise.all(
      sent.map(
        async (header): Promise<[string, boolean]> => [
          String(header),
          await mayReadContract(outside, held, header),
        ],
      ),
    );
    expect(answers.filter(([, letIn]) => letIn)).toEqual([]);
  });
});

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * A unit test cannot measure a time, so these pin what makes the time the same: the comparison is
 * made once, on the two hashes, which are 64 digits whatever the keys are. A comparison of the keys
 * themselves, with `===` or with `sameText`, which answers at once when the lengths differ, would
 * leave the length of the held key to the clock, and fails here.
 */
describe("mayReadContract, the comparison of the shown key with the held one", () => {
  it.each([
    { row: "the key", held: key, shown: key },
    { row: "a shorter wrong key", held: key, shown: "no" },
    { row: "a longer wrong key", held: key, shown: `${key}${key}` },
    { row: "a wrong key of the same length", held: key, shown: "dev-contract-read-kex" },
    { row: "a key one character longer", held: key, shown: `${key}x` },
    { row: "a key one character shorter", held: key, shown: key.slice(0, -1) },
    { row: "a key on a Worker that holds a short one", held: "k", shown: key },
    { row: "a short key on a Worker that holds a long one", held: key.repeat(8), shown: "k" },
    { row: "a key of one character on a Worker that holds an empty one", held: "", shown: "k" },
  ])("compares the hashes of both keys once when a public caller shows $row", async (row) => {
    const compare = vi.spyOn(sameTextModule, "sameText");
    await mayReadContract(outside, row.held, `Bearer ${row.shown}`);
    expect(compare.mock.calls).toEqual([[sha256(row.shown), sha256(row.held)]]);
    expect(sha256(row.shown)).toHaveLength(64);
    expect(sha256(row.held)).toHaveLength(64);
  });

  it.each([
    { row: "an internal caller", who: inside, held: key, sent: `Bearer ${key}` },
    {
      row: "a public caller on a Worker with no key",
      who: outside,
      held: undefined,
      sent: `Bearer ${key}`,
    },
    { row: "a public caller that sends no header", who: outside, held: key, sent: undefined },
    { row: "a public caller that sends no key", who: outside, held: key, sent: "Bearer " },
    {
      row: "a public caller that sends another scheme",
      who: outside,
      held: key,
      sent: `Basic ${key}`,
    },
  ])(
    "compares nothing for $row, whose answer does not depend on the key",
    async ({ who, held, sent }) => {
      const compare = vi.spyOn(sameTextModule, "sameText");
      await mayReadContract(who, held, sent);
      expect(compare).not.toHaveBeenCalled();
    },
  );
});
