/** The error at the end of a chain of `cause`s, which is `error` itself when it has none. */
export const rootCause = (error: unknown): unknown =>
  error instanceof Error && error.cause !== undefined ? rootCause(error.cause) : error;

/**
 * Why a store or a read failed, as a line a log may hold. A query error from the database layer
 * carries the statement and the values bound to it, which are an event's personal data, so only the
 * error underneath is named, and without its stack.
 */
export const reasonOfFailure = (error: unknown): string => {
  const cause = rootCause(error);
  return cause instanceof Error
    ? `${cause.name}: ${cause.message}`
    : "Something that is not an Error was thrown.";
};
