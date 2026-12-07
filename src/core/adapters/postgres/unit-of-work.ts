import type { UnitOfWork, Write } from "../../shared/unit-of-work.ts";
import type { Postgres, PostgresTransaction } from "./database.ts";

/** A repository's change as a function that runs inside a transaction and answers the write's value. */
export interface PostgresWrite<Value> extends Write<Value> {
  readonly store: "postgres";
  readonly run: (tx: PostgresTransaction) => Promise<{ value: Value }>;
}

export const postgresWrite = <Value>(run: PostgresWrite<Value>["run"]): PostgresWrite<Value> => ({
  store: "postgres",
  run,
});

const isPostgresWrite = <Value>(write: Write<Value>): write is PostgresWrite<Value> =>
  write.store === "postgres" && "run" in write;

/**
 * One transaction around the write, so a throw anywhere stores nothing. A service on Postgres has
 * no outgoing events: a service that publishes events keeps its data in D1, where the outbox is.
 * The events a change raised are dropped here.
 */
export const createPostgresUnitOfWork = <Event>(db: Postgres): UnitOfWork<Event> => ({
  commit: (write) => {
    if (!isPostgresWrite(write)) {
      return Promise.reject(
        new Error(`A Postgres unit of work cannot commit a write of the ${write.store} store.`),
      );
    }
    return db.transaction(async (tx) => (await write.run(tx)).value);
  },
});
