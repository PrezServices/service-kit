import { type ApiKeys, mintApiKey, type StoredApiKey } from "../api-keys.ts";
import type { Clock } from "../clock.ts";
import type { Ids, RandomBytes } from "../ids.ts";
import type { Ulid } from "../zod/brands.ts";

export interface MemoryApiKeys extends ApiKeys {
  seed(stored: StoredApiKey): void;
  issue(name: string): Promise<string>;
  revoke(keyId: Ulid): void;
}

export const createMemoryApiKeys = (deps: {
  readonly ids: Ids;
  readonly clock: Clock;
  readonly randomBytes: RandomBytes;
}): MemoryApiKeys => {
  const keys = new Map<Ulid, StoredApiKey>();
  return {
    get: (keyId) => Promise.resolve(keys.get(keyId)),
    seed: (stored) => {
      keys.set(stored.keyId, stored);
    },
    issue: async (name) => {
      const minted = await mintApiKey(deps, name);
      keys.set(minted.stored.keyId, minted.stored);
      return minted.key;
    },
    revoke: (keyId) => {
      const stored = keys.get(keyId);
      if (stored !== undefined) {
        keys.set(keyId, { ...stored, revokedAt: deps.clock.now() });
      }
    },
  };
};
