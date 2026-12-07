import { createHmac } from "node:crypto";
import { assert, asyncProperty, nat, property, string, uint8Array } from "fast-check";
import { describe, expect, it } from "vitest";
import { signBody, verifySignature } from "../../src/core/http/webhooks.ts";
import { sameText } from "../../src/core/shared/same-text.ts";

const secrets = string({ minLength: 1, maxLength: 40 });
const bodies = uint8Array({ maxLength: 200 }).map((bytes) => Uint8Array.from(bytes));

/** The signature the sender makes, by the standard library and not by the code under test. */
const oracle = (secret: string, body: Uint8Array): string =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

describe("the signature of a webhook body", () => {
  it("is the HMAC-SHA256 of the bytes under the secret, as sha256= and lowercase hex", async () => {
    const empty = new Uint8Array();
    expect(
      await signBody(
        "key",
        new TextEncoder().encode("The quick brown fox jumps over the lazy dog"),
      ),
    ).toBe("sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
    expect(await signBody("key", empty)).toBe(
      "sha256=5d5d139563c95b5967b9bd9a8c9b233a9dedb45072794cd232dc1b74832607d0",
    );
  });

  it("matches the standard library for any secret and any bytes", async () => {
    await assert(
      asyncProperty(secrets, bodies, async (secret, body) => {
        expect(await signBody(secret, body)).toBe(oracle(secret, body));
      }),
      { numRuns: 200 },
    );
  });

  it("verifies for the signature made with the secret over any bytes", async () => {
    await assert(
      asyncProperty(secrets, bodies, async (secret, body) => {
        expect(await verifySignature(secret, body, oracle(secret, body))).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("fails when any one byte of the body changes", async () => {
    await assert(
      asyncProperty(
        secrets,
        bodies.filter((body) => body.length > 0),
        nat(),
        nat({ max: 255 }),
        async (secret, body, where, delta) => {
          const header = oracle(secret, body);
          const changed = new Uint8Array(body);
          const index = where % changed.length;
          changed[index] = ((changed[index] ?? 0) + 1 + (delta % 255)) % 256;
          expect(await verifySignature(secret, changed, header)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("fails when bytes are added or removed", async () => {
    await assert(
      asyncProperty(secrets, bodies, async (secret, body) => {
        const header = oracle(secret, body);
        expect(await verifySignature(secret, new Uint8Array([...body, 0]), header)).toBe(false);
        if (body.length > 0) {
          expect(await verifySignature(secret, body.slice(1), header)).toBe(false);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("fails under any other secret", async () => {
    await assert(
      asyncProperty(secrets, secrets, bodies, async (secret, other, body) => {
        expect(await verifySignature(other, body, oracle(secret, body))).toBe(secret === other);
      }),
      { numRuns: 200 },
    );
  });

  it("fails when any one character of the header changes, or the header is cut or extended", async () => {
    await assert(
      asyncProperty(secrets, bodies, nat(), async (secret, body, where) => {
        const header = oracle(secret, body);
        const index = where % header.length;
        const swapped = header[index] === "x" ? "y" : "x";
        const changed = `${header.slice(0, index)}${swapped}${header.slice(index + 1)}`;
        expect(await verifySignature(secret, body, changed)).toBe(false);
        expect(await verifySignature(secret, body, header.slice(0, -1))).toBe(false);
        expect(await verifySignature(secret, body, `${header}0`)).toBe(false);
        expect(await verifySignature(secret, body, header.slice("sha256=".length))).toBe(false);
        expect(await verifySignature(secret, body, header.toUpperCase())).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it("fails when there is no header", async () => {
    expect(await verifySignature("key", new Uint8Array(), null)).toBe(false);
    expect(await verifySignature("key", new Uint8Array(), "")).toBe(false);
  });

  it("is written with 64 hex digits after the prefix", async () => {
    const signature = await signBody("key", new Uint8Array([1, 2, 3]));
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/u);
  });
});

describe("the comparison of two texts", () => {
  it.each([
    ["the same text", "sha256=abc", "sha256=abc", true],
    ["two empty texts", "", "", true],
    ["texts that differ in the last character", "sha256=abc", "sha256=abd", false],
    ["texts that differ in the first character", "xha256=abc", "sha256=abc", false],
    ["texts of different lengths", "sha256=abc", "sha256=abcd", false],
    ["a text and its prefix", "sha256=abc", "sha256=ab", false],
    ["an empty text and another", "", "a", false],
    ["texts of one letter that differ in case", "a", "A", false],
    ["texts with characters beyond one code unit", "𝒳y", "𝒳y", true],
    ["texts that differ beyond the first code unit", "𝒳y", "𝒴y", false],
  ])("answers %s", (_label, left, right, expected) => {
    expect(sameText(left, right)).toBe(expected);
  });

  it("agrees with ===, for any two texts", () => {
    assert(
      property(string(), string(), (left, right) => {
        expect(sameText(left, right)).toBe(left === right);
      }),
      { numRuns: 300 },
    );
  });
});
