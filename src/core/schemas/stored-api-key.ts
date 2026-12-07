import { z } from "zod";
import type { StoredApiKey } from "../http/api-keys.ts";
import { TimestampSchema, UlidSchema } from "./brands.ts";

const StoredApiKeySchema = z.object({
  keyId: UlidSchema,
  name: z.string(),
  secretHash: z.string(),
  createdAt: TimestampSchema,
  revokedAt: TimestampSchema.nullable(),
});

/** An adapter reads a row through this, so a row that is not a `StoredApiKey` throws where it is read. */
export const parseStoredApiKey = (row: unknown): StoredApiKey => StoredApiKeySchema.parse(row);
