import type { SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { EventDraft } from "../../events/outbox.ts";
import { RowsSchema } from "../../schemas/rows.ts";
import type { UnitOfWork, Write } from "../../shared/unit-of-work.ts";
import type { Database } from "./database.ts";
import type { D1Outbox } from "./outbox.ts";

type Statement = BatchItem<"sqlite">;

/** A repository's change as D1 batch statements. `read` turns what they returned into the write's answer. */
export interface D1Write<Value> extends Write<Value> {
  readonly store: "d1";
  /** Runs before the batch. A throw here stores nothing. */
  readonly before?: () => Promise<void>;
  /** The statements that store the change, first in the batch. */
  readonly statements: readonly [Statement, ...Statement[]];
  /**
   * What an event of this change is stored under. An event is stored only while the gate holds, so a
   * change that lost leaves no event. Without a gate every event is stored.
   */
  readonly gate?: (event: EventDraft) => SQL;
  /** Statements that run after the events, so the batch reads what the whole change left. */
  readonly after?: readonly Statement[];
  /** Takes the results of `statements`, then of `after`, in order. */
  readonly read: (results: readonly unknown[]) => Value;
}

export const d1Write = <Value>(write: Omit<D1Write<Value>, "store">): D1Write<Value> => ({
  store: "d1",
  ...write,
});

const isD1Write = <Value>(write: Write<Value>): write is D1Write<Value> =>
  write.store === "d1" && "statements" in write;

/** The rows a statement that returns rows answered. An answer that is no list of rows is a fault, not an empty list. */
export const rowsOf = (result: unknown): readonly unknown[] => RowsSchema.parse(result);

/** The outgoing events of a unit of work: where they are stored, and how a domain event becomes one. */
export interface D1EventsOut<Event> {
  readonly outbox: D1Outbox;
  readonly draft: (event: Event) => EventDraft;
}

/**
 * One `db.batch`, which D1 runs as a unit: the write's statements, then for each event its two
 * outbox statements, then the write's `after`. The batch has no recorder to ask without `eventsOut`,
 * and then it holds the write's statements alone.
 */
export const createD1UnitOfWork = <Event>(
  db: Database,
  eventsOut?: D1EventsOut<Event>,
): UnitOfWork<Event> => ({
  commit: async (write, events) => {
    if (!isD1Write(write)) {
      throw new Error(`A D1 unit of work cannot commit a write of the ${write.store} store.`);
    }
    await write.before?.();
    const recorded =
      eventsOut === undefined
        ? []
        : events.flatMap((event) => {
            const draft = eventsOut.draft(event);
            return write.gate === undefined
              ? eventsOut.outbox.insert(draft)
              : eventsOut.outbox.insertWhen(draft, write.gate(draft));
          });
    const after = write.after ?? [];
    const results: readonly unknown[] = await db.batch([
      ...write.statements,
      ...recorded,
      ...after,
    ]);
    return write.read([
      ...results.slice(0, write.statements.length),
      ...results.slice(results.length - after.length),
    ]);
  },
});
