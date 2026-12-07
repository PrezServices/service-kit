const backoffBaseSeconds = 30;
const backoffCapSeconds = 3600;

/**
 * How long a send is held back after it failed, given how many sends had failed before that one:
 * 30 s, then 60 s, 120 s, and so on, never more than an hour. The relay holds a delivery back by
 * this, and the queue consumer asks the queue to redeliver a message after it.
 */
export const backoffSeconds = (failures: number): number =>
  Math.min(backoffBaseSeconds * 2 ** failures, backoffCapSeconds);
