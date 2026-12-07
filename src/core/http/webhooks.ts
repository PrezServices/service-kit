import type { Timestamp, Ulid } from "../schemas/brands.ts";
import { sameText } from "../shared/same-text.ts";

/** One delivery that reached a webhook route, kept whether or not its signature held. */
export interface WebhookLogEntry {
  readonly id: Ulid;
  readonly source: string;
  readonly receivedAt: Timestamp;
  readonly signatureOk: boolean;
  /** The body as it arrived, decoded as UTF-8. */
  readonly body: string;
}

export interface WebhookLog {
  record(entry: WebhookLogEntry): Promise<void>;
}

const encoder = new TextEncoder();

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** `sha256=<hex>`, the HMAC-SHA256 of the raw bytes of a body under a secret. */
export const signBody = async (secret: string, body: Uint8Array<ArrayBuffer>): Promise<string> => {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await globalThis.crypto.subtle.sign("HMAC", key, body);
  return `sha256=${toHex(new Uint8Array(mac))}`;
};

/**
 * Whether `header` is the signature of exactly these bytes under `secret`. The bytes are the ones
 * that arrived, not a parse of them, so a body that means the same but differs in one byte fails.
 */
export const verifySignature = async (
  secret: string,
  body: Uint8Array<ArrayBuffer>,
  header: string | null,
): Promise<boolean> => header !== null && sameText(await signBody(secret, body), header);
