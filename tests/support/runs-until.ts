/**
 * How many times `step` ran, one run after the other, until `done` was true, and at most `limit`
 * times, so a step that never gets there ends the test with the count and not a timeout.
 */
export const runsUntil = async (
  done: () => boolean,
  step: () => Promise<void>,
  limit = 60,
  runs = 0,
): Promise<number> => {
  if (done() || runs >= limit) {
    return runs;
  }
  await step();
  return runsUntil(done, step, limit, runs + 1);
};
