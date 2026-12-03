/**
 * Counts what one caller does and says when it has done too much. A context names its own limit by
 * augmenting `Ports` with a `RateLimit` from its `ports/` folder, so each limit is a port of its own.
 */
export interface RateLimit {
  /**
   * Counts one attempt under `key`. True when the attempt is within the limit. False when the
   * limit is used up, and the attempt must not go on.
   */
  allow(key: string): Promise<boolean>;
}
