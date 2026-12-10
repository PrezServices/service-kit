import type { RebuildInbox } from "../../events/inbox.ts";
import type { Fields, Projection, ProjectionWrite } from "../../events/projection.ts";
import { createMemoryEffects, type MemoryEffects } from "./effects.ts";

/** A row of a projection table, as the subscriber reads it back. */
export interface ProjectionRow {
  readonly id: string;
  readonly seq: number;
  readonly deleted: boolean;
  readonly fields: Fields;
}

export interface MemoryInbox extends RebuildInbox {
  /** The rows of `table`, in the order their subjects were first written. */
  rows(table: string): readonly ProjectionRow[];
  /** How many events the inbox has claimed. */
  claimed(): number;
}

/** A step that has finished by the time it returns, as a promise: it rejects with what it threw. */
const settled = (step: () => void): Promise<void> =>
  new Promise((resolve) => {
    step();
    resolve();
  });

/**
 * The inbox and the projection tables in memory. `apply`, `wipe` and `load` run to their end before
 * another starts, so each is one step without further care; the D1 adapter earns that with a batch.
 * A table that no projection names does not exist, so writing to it throws and claims nothing, and
 * a `wipe` or a `load` that names one changes nothing. The effects of an event are stored in
 * `effects` in the same step as its claim, and only when the claim is new and the key is not stored.
 * `wipe` leaves them alone. Pass the `MemoryEffects` the relay reads, so the two share one table.
 */
export const createMemoryInbox = (
  projections: readonly Projection[],
  effects: MemoryEffects = createMemoryEffects(),
): MemoryInbox => {
  const claims = new Map<string, Set<string>>();
  const tables = new Map<string, Map<string, ProjectionRow>>(
    projections.map((projection) => [projection.table, new Map()]),
  );
  const tableOf = (name: string): Map<string, ProjectionRow> => {
    const table = tables.get(name);
    if (table === undefined) {
      throw new Error(`No such table: ${name}.`);
    }
    return table;
  };
  const store = (table: Map<string, ProjectionRow>, write: ProjectionWrite): void => {
    const row = table.get(write.id);
    if (row === undefined || write.seq > row.seq) {
      table.set(write.id, {
        id: write.id,
        seq: write.seq,
        deleted: write.deleted,
        fields: write.fields,
      });
    }
  };
  return {
    rows: (table) => [...(tables.get(table)?.values() ?? [])],
    claimed: () => [...claims.values()].reduce((sum, eventIds) => sum + eventIds.size, 0),
    apply: (claim, write, drafts = []) =>
      new Promise((resolve) => {
        const table = tableOf(write.table);
        const eventIds = claims.get(claim.source) ?? new Set<string>();
        if (eventIds.has(claim.eventId)) {
          resolve("duplicate");
          return;
        }
        effects.insert(claim.source, claim.eventId, drafts, claim.claimedAt);
        claims.set(claim.source, eventIds.add(claim.eventId));
        store(table, write);
        resolve("applied");
      }),
    wipe: (source, names) =>
      settled(() => {
        const doomed = names.map((name) => tableOf(name));
        claims.delete(source);
        for (const table of doomed) {
          table.clear();
        }
      }),
    load: (writes) =>
      settled(() => {
        const targets = writes.map((write) => [tableOf(write.table), write] as const);
        for (const [table, write] of targets) {
          store(table, write);
        }
      }),
  };
};
