import {
  type EffectDraft,
  type EffectKey,
  type EffectStore,
  effectBodyText,
  type PendingEffect,
  type UnreadableEffect,
} from "../../events/effects.ts";
import type { Timestamp } from "../../schemas/brands.ts";
import { readEffect } from "../../schemas/effect-row.ts";

/** A row of the effects table, as the table holds it: `body` is the JSON text and `status` any text. */
export interface MemoryEffectRow {
  readonly source: string;
  readonly eventId: string;
  readonly effect: string;
  readonly target: string;
  readonly body: string;
  status: string;
  attempts: number;
  nextAttemptAt: string;
  readonly createdAt: string;
}

export interface MemoryEffects extends EffectStore {
  /**
   * Stores a `pending` row for each of `drafts` that has no row yet, due and created at `at`, as the
   * inbox does in the step that claims an event. A draft whose key is stored, or that an earlier
   * draft of the same call has the key of, changes nothing. It throws, and stores nothing, when a
   * body has no JSON form.
   */
  insert(source: string, eventId: string, drafts: readonly EffectDraft[], at: Timestamp): void;
  /** Stores `row` as it is, so a test can plant a row the kit would never write. A row with the key of a stored one replaces it. */
  plant(row: MemoryEffectRow): void;
  /** Every row, in the order the keys were first stored. */
  all(): readonly MemoryEffectRow[];
}

const mapKey = ({ source, eventId, effect }: EffectKey): string =>
  JSON.stringify([source, eventId, effect]);

const keyOf = (row: MemoryEffectRow): EffectKey => ({
  source: row.source,
  eventId: row.eventId,
  effect: row.effect,
});

const compare = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const dueOrder = (left: MemoryEffectRow, right: MemoryEffectRow): number =>
  compare(left.nextAttemptAt, right.nextAttemptAt) ||
  compare(left.source, right.source) ||
  compare(left.eventId, right.eventId) ||
  compare(left.effect, right.effect);

/**
 * The effects table in memory, which the memory inbox writes to and the relay reads from, so a test
 * that shares one `MemoryEffects` between them runs the same steps the D1 adapter does. A row is
 * kept as the table keeps it, the body as JSON text and the status as any text, so a planted row that
 * the kit cannot read is read as unreadable here as it is there.
 */
export const createMemoryEffects = (): MemoryEffects => {
  const rows = new Map<string, MemoryEffectRow>();
  const pendingRow = (key: EffectKey): MemoryEffectRow | undefined => {
    const row = rows.get(mapKey(key));
    return row?.status === "pending" ? row : undefined;
  };
  return {
    insert: (source, eventId, drafts, at) => {
      const made = drafts.map(
        (draft): MemoryEffectRow => ({
          source,
          eventId,
          effect: draft.effect,
          target: draft.target,
          body: effectBodyText(draft.body),
          status: "pending",
          attempts: 0,
          nextAttemptAt: at,
          createdAt: at,
        }),
      );
      for (const row of made) {
        const key = mapKey(keyOf(row));
        if (!rows.has(key)) {
          rows.set(key, row);
        }
      }
    },
    plant: (row) => {
      rows.set(mapKey(keyOf(row)), { ...row });
    },
    all: () => [...rows.values()].map((row) => Object.assign({}, row)),
    due: (now, limit, perTarget) => {
      const placed = new Map<string, number>();
      const taken = [...rows.values()]
        .filter((row) => row.status !== "sent" && row.status !== "dead" && row.nextAttemptAt <= now)
        .toSorted(dueOrder)
        .filter((row) => {
          const place = (placed.get(row.target) ?? 0) + 1;
          placed.set(row.target, place);
          return place <= perTarget;
        })
        .slice(0, limit);
      const pending: PendingEffect[] = [];
      const unreadable: UnreadableEffect[] = [];
      for (const row of taken) {
        const read = readEffect(keyOf(row), row);
        if (read.ok) {
          pending.push(read.value);
        } else {
          unreadable.push({ key: keyOf(row), problem: read.error });
        }
      }
      return Promise.resolve({ pending, unreadable });
    },
    markSent: (key) => {
      const row = pendingRow(key);
      if (row !== undefined) {
        row.status = "sent";
      }
      return Promise.resolve();
    },
    recordFailure: (key, nextAttemptAt, dead) => {
      const row = pendingRow(key);
      if (row !== undefined) {
        row.attempts += 1;
        row.nextAttemptAt = nextAttemptAt;
        row.status = dead ? "dead" : "pending";
      }
      return Promise.resolve();
    },
    redrive: ({ effect, since }, now) => {
      const doomed = [...rows.values()].filter(
        (row) =>
          row.status === "dead" &&
          (effect === undefined || row.effect === effect) &&
          (since === undefined || row.createdAt >= since),
      );
      for (const row of doomed) {
        row.status = "pending";
        row.attempts = 0;
        row.nextAttemptAt = now;
      }
      return Promise.resolve(doomed.length);
    },
  };
};
