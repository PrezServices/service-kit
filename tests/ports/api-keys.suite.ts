import { describe, expect, it } from "vitest";
import { type ApiKeys, authenticate, parseApiKey } from "../../src/core/http/api-keys.ts";
import type { Ulid } from "../../src/core/schemas/brands.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";

/** How a suite reaches an adapter: its port, plus the two ways a test changes what it holds. */
export interface ApiKeysHarness {
  readonly port: ApiKeys;
  readonly issue: (name: string) => Promise<string>;
  readonly revoke: (keyId: Ulid) => Promise<void>;
}

const idOf = (key: string): Ulid => {
  const parsed = parseApiKey(key);
  if (parsed === undefined) {
    throw new Error("The adapter issued a key the kit cannot parse.");
  }
  return parsed.keyId;
};

export const apiKeysSuite = (name: string, make: () => ApiKeysHarness): void => {
  describe(`ApiKeys: ${name}`, () => {
    it("finds no key for an id it never stored", async () => {
      const { port } = make();
      expect(await port.get(UlidSchema.parse("01JZ0000000000000000000000"))).toBeUndefined();
    });

    it("finds an issued key by its id, with its name, a hash and no revocation", async () => {
      const harness = make();
      const key = await harness.issue("billing job");
      const stored = await harness.port.get(idOf(key));
      expect(stored).toMatchObject({ keyId: idOf(key), name: "billing job", revokedAt: null });
      expect(stored?.secretHash).toMatch(/^[0-9a-f]{64}$/u);
      expect(TimestampSchema.safeParse(stored?.createdAt).success).toBe(true);
    });

    it("never stores the secret itself", async () => {
      const harness = make();
      const key = await harness.issue("client");
      const secret = key.slice(key.indexOf("_", 3) + 1);
      expect(JSON.stringify(await harness.port.get(idOf(key)))).not.toContain(secret);
    });

    it("authenticates an issued key", async () => {
      const harness = make();
      const key = await harness.issue("client");
      expect(await authenticate(harness.port, `Bearer ${key}`)).toEqual({
        ok: true,
        value: idOf(key),
      });
    });

    it("does not authenticate a revoked key, and still authenticates the others", async () => {
      const harness = make();
      const revoked = await harness.issue("old");
      const kept = await harness.issue("current");
      await harness.revoke(idOf(revoked));
      expect((await harness.port.get(idOf(revoked)))?.revokedAt).not.toBeNull();
      expect(await authenticate(harness.port, `Bearer ${revoked}`)).toEqual({
        ok: false,
        error: "unauthorized",
      });
      expect(await authenticate(harness.port, `Bearer ${kept}`)).toMatchObject({ ok: true });
    });

    it("does not authenticate a key whose id is unknown", async () => {
      const harness = make();
      const key = await harness.issue("client");
      const secret = key.slice(key.indexOf("_", 3) + 1);
      const stranger = `sk_${"0".repeat(26)}_${secret}`;
      expect(await authenticate(harness.port, `Bearer ${stranger}`)).toEqual({
        ok: false,
        error: "unauthorized",
      });
    });
  });
};
