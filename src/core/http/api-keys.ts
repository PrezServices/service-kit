import type { Clock } from "../jobs/clock.ts";
import { type Timestamp, type Ulid, UlidSchema } from "../schemas/brands.ts";
import type { Ids, RandomBytes } from "../shared/ids.ts";
import { fail, ok, type Result } from "../shared/result.ts";
import { sameText, sha256Hex } from "../shared/same-text.ts";

export interface StoredApiKey {
  readonly keyId: Ulid;
  readonly name: string;
  readonly secretHash: string;
  readonly createdAt: Timestamp;
  readonly revokedAt: Timestamp | null;
}

export interface ApiKeys {
  get(keyId: Ulid): Promise<StoredApiKey | undefined>;
}

export interface ParsedApiKey {
  readonly keyId: Ulid;
  readonly secret: string;
}

export interface MintedApiKey {
  readonly key: string;
  readonly stored: StoredApiKey;
}

const keyPattern = /^sk_([0-9A-Z]{26})_([A-Za-z0-9_-]{43})$/u;
/** The scheme is case-insensitive (RFC 9110 section 11.1). The key after it is not. */
const bearerHeader = /^bearer (.*)$/isu;
const secretBytes = 32;

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCodePoint(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");

export const parseApiKey = (text: string): ParsedApiKey | undefined => {
  const match = keyPattern.exec(text);
  const keyId = UlidSchema.safeParse(match?.[1]);
  const secret = match?.[2];
  return keyId.success && secret !== undefined ? { keyId: keyId.data, secret } : undefined;
};

export const mintApiKey = async (
  deps: { readonly ids: Ids; readonly clock: Clock; readonly randomBytes: RandomBytes },
  name: string,
): Promise<MintedApiKey> => {
  const keyId = deps.ids.next();
  const secret = toBase64Url(deps.randomBytes(secretBytes));
  return {
    key: `sk_${keyId}_${secret}`,
    stored: {
      keyId,
      name,
      secretHash: await sha256Hex(secret),
      createdAt: deps.clock.now(),
      revokedAt: null,
    },
  };
};

/** The key id behind an `Authorization: Bearer <key>` header, or `unauthorized`. */
export const authenticate = async (
  apiKeys: ApiKeys,
  authorization: string | undefined,
): Promise<Result<Ulid, "unauthorized">> => {
  const keyText = bearerHeader.exec(authorization ?? "")?.[1];
  const parsed = keyText === undefined ? undefined : parseApiKey(keyText);
  if (parsed === undefined) {
    return fail("unauthorized");
  }
  const stored = await apiKeys.get(parsed.keyId);
  if (
    stored === undefined ||
    stored.revokedAt !== null ||
    !sameText(stored.secretHash, await sha256Hex(parsed.secret))
  ) {
    return fail("unauthorized");
  }
  return ok(stored.keyId);
};
