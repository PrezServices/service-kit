import { drizzle } from "drizzle-orm/d1";

/**
 * What Drizzle calls on a D1 binding and on a D1 session alike. It is declared here, not taken
 * from `@cloudflare/workers-types`, because that package and `@types/node` cannot share one program.
 */
export interface D1Queryable {
  prepare(query: string): unknown;
  batch(statements: readonly unknown[]): Promise<unknown>;
}

/**
 * A D1 session, which keeps the reads of one request in order: each read sees every write the
 * session made, and no read sees older data than the one before it. `getBookmark()` is `null` until
 * the session has run a query, and after that it names the point in the database's history that the
 * session has seen, which another session can start from.
 */
export interface D1Session extends D1Queryable {
  getBookmark(): string | null;
}

/** How a session starts when no bookmark says where: on the primary, or on the nearest replica. */
export type D1Constraint = "first-primary" | "first-unconstrained";

/** The part of a Workers D1 binding that this service uses. */
export interface D1Binding extends D1Queryable {
  /**
   * Starts a session from a `D1Constraint`, or from a bookmark an earlier session gave, which is any
   * other string. With no argument it starts like `"first-unconstrained"`.
   */
  withSession(constraintOrBookmark?: string): D1Session;
}

/**
 * The one way an adapter reaches D1: Drizzle's query builder over a binding or a session, so the
 * adapters read the same whichever they are given.
 */
export const openDatabase = (source: D1Binding | D1Session) => drizzle(source);

export type Database = ReturnType<typeof openDatabase>;
