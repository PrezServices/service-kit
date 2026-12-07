import { eq } from "drizzle-orm";
import type { ApiKeys } from "../../http/api-keys.ts";
import { parseStoredApiKey } from "../../schemas/stored-api-key.ts";
import type { Database } from "./database.ts";
import { apiKeys } from "./schema.ts";

/** Reads the `api_keys` table. A row that does not match `StoredApiKey` throws, it is not skipped. */
export const createD1ApiKeys = (db: Database): ApiKeys => ({
  get: async (keyId) => {
    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.keyId, keyId)).limit(1);
    return row === undefined ? undefined : parseStoredApiKey(row);
  },
});
