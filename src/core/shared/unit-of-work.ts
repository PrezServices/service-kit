/**
 * A change a repository prepared and has not stored yet. A repository method answers one, and only
 * a unit of work of the same store runs it, so a use case holds a `Write` and cannot tell how it is stored.
 */
export interface Write<Value> {
  /** The store that made it. A unit of work refuses a write from another store. */
  readonly store: string;
  /** Never set. It keeps `Value` in the type. */
  readonly produces?: () => Value;
}

/**
 * Stores a repository's write together with the events the change raised, or neither. A wiring
 * without outgoing events drops the events, and the write is stored all the same. It answers what
 * the write answers.
 */
export interface UnitOfWork<Event> {
  commit<Value>(write: Write<Value>, events: readonly Event[]): Promise<Value>;
}
