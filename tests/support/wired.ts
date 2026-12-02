import { type Clock, systemClock } from "../../src/core/clock.ts";
import { createIds, systemRandomBytes } from "../../src/core/ids.ts";
import { createMemoryApiKeys } from "../../src/core/memory/api-keys.ts";
import type { Wired } from "../../src/core/ports.ts";

/**
 * What a job or a feature is handed, over the memory adapters of the kit and with no use case: the
 * kit names none, so a test that needs one adds its own where it calls.
 */
export const wiredOf = (clock: Clock = systemClock): Wired => {
  const ids = createIds(clock, systemRandomBytes);
  return {
    useCases: {},
    ports: {
      clock,
      ids,
      apiKeys: createMemoryApiKeys({ ids, clock, randomBytes: systemRandomBytes }),
    },
  };
};
