import type { EventDraft } from "../../events/outbox.ts";
import type { UnitOfWork, Write } from "../../shared/unit-of-work.ts";
import type { MemoryOutbox } from "./outbox.ts";

/** What a memory repository found when it checked a change, before anything was stored. */
export interface MemoryPlan<Value> {
  readonly value: Value;
  /** False when the change was refused or was a repeat, so it stores no event and `keep` is not called. */
  readonly stands: boolean;
  /** Stores the change. It cannot refuse, because `plan` checked everything. */
  readonly keep: () => void;
}

export interface MemoryWrite<Value> extends Write<Value> {
  readonly store: "memory";
  /** Checks everything that can refuse the change and stores nothing. A throw here stores nothing. */
  readonly plan: () => MemoryPlan<Value>;
}

export const memoryWrite = <Value>(plan: () => MemoryPlan<Value>): MemoryWrite<Value> => ({
  store: "memory",
  plan,
});

const isMemoryWrite = <Value>(write: Write<Value>): write is MemoryWrite<Value> =>
  write.store === "memory" && "plan" in write;

/** The outgoing events of a unit of work: where they are stored, and how a domain event becomes one. */
export interface MemoryEventsOut<Event> {
  readonly outbox: MemoryOutbox;
  readonly draft: (event: Event) => EventDraft;
}

/**
 * Stores a write and its events in one synchronous step: the events first, since an id the outbox
 * already holds refuses them, and then the change. A refused step has stored neither.
 */
export const createMemoryUnitOfWork = <Event>(
  eventsOut?: MemoryEventsOut<Event>,
): UnitOfWork<Event> => ({
  commit: (write, events) =>
    new Promise((resolve) => {
      if (!isMemoryWrite(write)) {
        throw new Error(`A memory unit of work cannot commit a write of the ${write.store} store.`);
      }
      const appends =
        eventsOut === undefined
          ? []
          : events.map((event) => {
              const draft = eventsOut.draft(event);
              return () => {
                eventsOut.outbox.append(draft);
              };
            });
      const plan = write.plan();
      if (plan.stands) {
        for (const append of appends) {
          append();
        }
        plan.keep();
      }
      resolve(plan.value);
    }),
});
