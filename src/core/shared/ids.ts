import type { Clock } from "../jobs/clock.ts";
import { type Ulid, UlidSchema } from "../schemas/brands.ts";

export interface Ids {
  next(): Ulid;
}

export type RandomBytes = (length: number) => Uint8Array;

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const randomByteCount = 10;
const randomLimit = 1n << 80n;
const timeLength = 10;
const randomLength = 16;

const encode = (value: bigint, length: number): string => {
  let rest = value;
  let text = "";
  for (let place = 0; place < length; place += 1) {
    text = `${alphabet.charAt(Number(rest % 32n))}${text}`;
    rest /= 32n;
  }
  return text;
};

const bytesToBigInt = (bytes: Uint8Array): bigint =>
  bytes.reduce((total, byte) => (total << 8n) | BigInt(byte), 0n);

/**
 * The ULID for a millisecond and 80 random bits. Ids made in the same millisecond, or after the
 * clock stepped back, count up from the last one, so they sort in the order they were made.
 */
export const createIds = (clock: Clock, randomBytes: RandomBytes): Ids => {
  let lastTime = -1;
  let lastRandom = 0n;
  return {
    next: () => {
      const now = Date.parse(clock.now());
      if (now > lastTime) {
        lastTime = now;
        lastRandom = bytesToBigInt(randomBytes(randomByteCount));
      } else {
        lastRandom += 1n;
        if (lastRandom >= randomLimit) {
          throw new RangeError("More than 2^80 ids in one millisecond.");
        }
      }
      return UlidSchema.parse(
        `${encode(BigInt(lastTime), timeLength)}${encode(lastRandom, randomLength)}`,
      );
    },
  };
};

export const systemRandomBytes: RandomBytes = (length) =>
  globalThis.crypto.getRandomValues(new Uint8Array(length));
