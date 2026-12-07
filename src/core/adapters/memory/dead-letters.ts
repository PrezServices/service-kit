import type { DeadLetter, DeadLetters } from "../../events/dead-letters.ts";

export interface MemoryDeadLetters extends DeadLetters {
  /** What has been recorded, in the order it was recorded. */
  letters(): readonly DeadLetter[];
}

/** The dead letters in memory, for the tests that run in Node. */
export const createMemoryDeadLetters = (): MemoryDeadLetters => {
  const recorded = new Map<string, DeadLetter>();
  return {
    letters: () => [...recorded.values()],
    record: (letter) => {
      const key = JSON.stringify([letter.source, letter.eventId]);
      if (recorded.has(key)) {
        return Promise.resolve("known");
      }
      recorded.set(key, letter);
      return Promise.resolve("recorded");
    },
  };
};
