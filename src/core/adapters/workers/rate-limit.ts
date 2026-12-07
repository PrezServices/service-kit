import type { RateLimit } from "../../http/rate-limit.ts";

/**
 * The part of a Workers rate-limit binding (`ratelimits` in `wrangler.jsonc`) the adapter uses.
 * The binding counts per Cloudflare location, so the limit it keeps is approximate.
 */
export interface RateLimitBinding {
  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>;
}

export const createWorkersRateLimit = (binding: RateLimitBinding): RateLimit => ({
  allow: async (key) => (await binding.limit({ key })).success,
});
