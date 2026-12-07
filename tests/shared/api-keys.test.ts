import {
  array,
  assert,
  asyncProperty,
  boolean,
  constantFrom,
  integer,
  property,
  string,
  stringMatching,
} from "fast-check";
import { describe, expect, it } from "vitest";
import { createMemoryApiKeys } from "../../src/core/adapters/memory/api-keys.ts";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { authenticate, mintApiKey, parseApiKey } from "../../src/core/http/api-keys.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { createIds } from "../../src/core/shared/ids.ts";

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

const setup = () => {
  const clock = createManualClock(start);
  let counter = 0;
  const randomBytes = (length: number): Uint8Array => {
    counter += 1;
    return Uint8Array.from({ length }, (_value, index) => (counter * 31 + index * 7) % 256);
  };
  const ids = createIds(clock, randomBytes);
  const keys = createMemoryApiKeys({ ids, clock, randomBytes });
  return { clock, ids, keys, randomBytes };
};

const bearer = (key: string): string => `Bearer ${key}`;

describe("authenticate, one row per key case", () => {
  it.each([
    ["no Authorization header", () => undefined],
    ["an empty header", () => ""],
    ["a scheme other than Bearer", (key: string) => `Basic ${key}`],
    ["a scheme with two spaces before the key", (key: string) => `Bearer  ${key}`],
    ["a scheme with a tab before the key", (key: string) => `Bearer\t${key}`],
    ["a scheme that only starts like Bearer", (key: string) => `Bearers ${key}`],
    ["a scheme that only ends like Bearer", (key: string) => `Not${bearer(key)}`],
    ["text before a Bearer header", (key: string) => `Basic abc ${bearer(key)}`],
    ["a key in the wrong letter case", (key: string) => bearer(key.toLowerCase())],
    ["the key without a scheme", (key: string) => key],
    ["Bearer with no key", () => "Bearer "],
    ["a malformed key", () => bearer("sk_not-a-ulid_short")],
    ["an unknown key id", (key: string) => bearer(`sk_${"1".repeat(26)}_${key.slice(-43)}`)],
    [
      "a wrong secret",
      (key: string) => bearer(`${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`),
    ],
    ["the key plus a trailing space", (key: string) => `${bearer(key)} `],
  ])("refuses %s", async (_label, header) => {
    const { keys } = setup();
    const key = await keys.issue("client");
    expect(await authenticate(keys, header(key))).toEqual({ ok: false, error: "unauthorized" });
  });

  it("refuses a revoked key", async () => {
    const { keys } = setup();
    const key = await keys.issue("client");
    const parsed = parseApiKey(key);
    expect(await authenticate(keys, bearer(key))).toMatchObject({ ok: true });
    if (parsed === undefined) {
      throw new Error("The issued key did not parse.");
    }
    keys.revoke(parsed.keyId);
    expect(await authenticate(keys, bearer(key))).toEqual({ ok: false, error: "unauthorized" });
  });

  it("passes a valid key and answers its key id", async () => {
    const { keys } = setup();
    const key = await keys.issue("client");
    expect(await authenticate(keys, bearer(key))).toEqual({
      ok: true,
      value: parseApiKey(key)?.keyId,
    });
  });

  it("tells keys apart, so one client's key does not open another's id", async () => {
    const { keys } = setup();
    const first = await keys.issue("first");
    const second = await keys.issue("second");
    const forged = `sk_${parseApiKey(first)?.keyId}_${parseApiKey(second)?.secret}`;
    expect(await authenticate(keys, bearer(forged))).toEqual({ ok: false, error: "unauthorized" });
  });
});

describe("authenticate, with the scheme in any letter case", () => {
  it.each(["Bearer", "bearer", "BEARER", "bEaReR", "BeArEr"])(
    "lets a valid key in under the scheme %s",
    async (scheme) => {
      const { keys } = setup();
      const key = await keys.issue("client");
      expect(await authenticate(keys, `${scheme} ${key}`)).toEqual({
        ok: true,
        value: parseApiKey(key)?.keyId,
      });
    },
  );

  it("lets a valid key in under every spelling of the scheme, and the key only as it was issued", async () => {
    const { keys } = setup();
    const key = await keys.issue("client");
    const keyId = parseApiKey(key)?.keyId;
    await assert(
      asyncProperty(array(boolean(), { minLength: 6, maxLength: 6 }), async (upper) => {
        const scheme = "bearer"
          .split("")
          .map((letter, index) => (upper[index] === true ? letter.toUpperCase() : letter))
          .join("");
        expect(await authenticate(keys, `${scheme} ${key}`)).toEqual({ ok: true, value: keyId });
        expect(await authenticate(keys, `${scheme} ${key.toUpperCase()}`)).toEqual({
          ok: false,
          error: "unauthorized",
        });
        expect(await authenticate(keys, `${scheme} ${key.toLowerCase()}`)).toEqual({
          ok: false,
          error: "unauthorized",
        });
      }),
    );
  });
});

describe("authenticate, against a stored hash of the wrong length", () => {
  it.each([
    ["the first half of the hash", (hash: string) => hash.slice(0, 32)],
    ["the hash with one character more", (hash: string) => `${hash}0`],
    ["an empty hash", () => ""],
  ])("refuses %s", async (_label, damage) => {
    const { keys } = setup();
    const key = await keys.issue("client");
    const parsed = parseApiKey(key);
    const stored = await keys.get(parsed?.keyId ?? UlidSchema.parse("0".repeat(26)));
    if (stored === undefined) {
      throw new Error("The store lost the key it issued.");
    }
    keys.seed({ ...stored, secretHash: damage(stored.secretHash) });
    expect(await authenticate(keys, bearer(key))).toEqual({ ok: false, error: "unauthorized" });
  });
});

describe("a minted key", () => {
  it("is sk_<keyId>_<secret> with a 43 character base64url secret", async () => {
    const { ids, clock, randomBytes } = setup();
    const minted = await mintApiKey({ ids, clock, randomBytes }, "client");
    expect(minted.key).toMatch(/^sk_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]{43}$/u);
    expect(minted.key.startsWith(`sk_${minted.stored.keyId}_`)).toBe(true);
  });

  it("is stored as the key id, the name, a SHA-256 hash of the secret, the time and no revocation", async () => {
    const { ids, clock, randomBytes } = setup();
    const minted = await mintApiKey({ ids, clock, randomBytes }, "billing job");
    const secret = minted.key.slice(minted.key.indexOf("_", 3) + 1);
    const digest = await globalThis.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(secret),
    );
    const hex = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    expect(minted.stored).toEqual({
      keyId: minted.stored.keyId,
      name: "billing job",
      secretHash: hex,
      createdAt: start,
      revokedAt: null,
    });
    expect(JSON.stringify(minted.stored)).not.toContain(secret);
  });

  it("uses 32 random bytes for the secret", async () => {
    const { ids, clock } = setup();
    const asked: number[] = [];
    const randomBytes = (length: number): Uint8Array => {
      asked.push(length);
      return new Uint8Array(length).fill(255);
    };
    await mintApiKey({ ids, clock, randomBytes }, "client");
    expect(asked).toContain(32);
  });
});

const base64Url = stringMatching(/^[A-Za-z0-9_-]{43}$/u);
const ulid = stringMatching(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u);

describe("parsing a key", () => {
  it("gives back the key id and secret of any well formed key", () => {
    assert(
      property(ulid, base64Url, (keyId, secret) => {
        expect(parseApiKey(`sk_${keyId}_${secret}`)).toEqual({ keyId, secret });
      }),
    );
  });

  it("refuses a key made by the kit once any one character is dropped, added or changed", async () => {
    const { keys } = setup();
    const key = await keys.issue("client");
    await assert(
      asyncProperty(
        integer({ min: 0, max: key.length - 1 }),
        constantFrom("", "!", " ", "a", "é", "_"),
        async (position, replacement) => {
          const mutated = `${key.slice(0, position)}${replacement}${key.slice(position + 1)}`;
          if (mutated === key) {
            return;
          }
          const header = bearer(mutated);
          const result = await authenticate(keys, header);
          expect(result).toEqual({ ok: false, error: "unauthorized" });
        },
      ),
      { numRuns: 200 },
    );
  });

  it("refuses any string that is not sk_<ULID>_<43 base64url characters>", () => {
    const wellFormed = /^sk_[0-9A-Z]{26}_[A-Za-z0-9_-]{43}$/u;
    assert(
      property(string({ maxLength: 120 }), (text) => {
        if (!wellFormed.test(text)) {
          expect(parseApiKey(text)).toBeUndefined();
        }
      }),
      { numRuns: 500 },
    );
    assert(
      property(
        string({ unit: "binary", maxLength: 80 }),
        ulid,
        base64Url,
        (noise, keyId, secret) => {
          expect(parseApiKey(`${noise}sk_${keyId}_${secret}`)).toEqual(
            noise === "" ? { keyId, secret } : undefined,
          );
          expect(parseApiKey(`sk_${keyId}_${secret}${noise}`)).toEqual(
            noise === "" ? { keyId, secret } : undefined,
          );
        },
      ),
    );
  });

  it.each([
    ["lowercase prefix", `SK_${"0".repeat(26)}_${"a".repeat(43)}`],
    ["a 25 character key id", `sk_${"0".repeat(25)}_${"a".repeat(43)}`],
    ["a 27 character key id", `sk_${"0".repeat(27)}_${"a".repeat(43)}`],
    ["a 42 character secret", `sk_${"0".repeat(26)}_${"a".repeat(42)}`],
    ["a 44 character secret", `sk_${"0".repeat(26)}_${"a".repeat(44)}`],
    ["a lowercase key id", `sk_${"a".repeat(26)}_${"a".repeat(43)}`],
    ["a key id with the letter U", `sk_${"U".repeat(26)}_${"a".repeat(43)}`],
    ["a key id with the letter I", `sk_${"0".repeat(25)}I_${"a".repeat(43)}`],
    ["a secret with a plus", `sk_${"0".repeat(26)}_${"a".repeat(42)}+`],
    ["a secret with padding", `sk_${"0".repeat(26)}_${"a".repeat(42)}=`],
    ["a second line", `sk_${"0".repeat(26)}_${"a".repeat(43)}\nx`],
  ])("refuses %s", (_label, text) => {
    expect(parseApiKey(text)).toBeUndefined();
  });
});
