import { createMemoryApiKeys } from "../../src/core/adapters/memory/api-keys.ts";
import { type Clock, systemClock } from "../../src/core/jobs/clock.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import type { Wired } from "../../src/core/shared/ports.ts";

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
