import { describe, expect, it } from "vitest";
import {
  type EffectDraft,
  type EffectKey,
  type EffectStore,
  effectAttempts,
} from "../../src/core/events/effects.ts";
import type { RebuildInbox } from "../../src/core/events/inbox.ts";
import {
  type Timestamp,
  TimestampSchema,
  type Ulid,
  UlidSchema,
} from "../../src/core/schemas/brands.ts";
import { inOrder } from "../support/in-order.ts";

/** A row of the effects table, as a suite plants it and reads it back. */
export interface EffectRow {
  readonly source: string;
  readonly eventId: string;
  readonly effect: string;
  readonly target: string;
  readonly body: string;
  readonly status: string;
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly createdAt: string;
}

/**
 * How a suite reaches an adapter of the effects: the inbox that stores them with a claim, the store
 * the relay reads, and the table itself. The inbox writes to the table `probe`.
 */
export interface EffectsHarness {
  readonly inbox: RebuildInbox;
  readonly store: EffectStore;
  /** Every row of the table, in any order. */
  readonly rows: () => Promise<readonly EffectRow[]>;
  /** Stores `row` as it is, so a suite can plant a row the kit would never write. */
  readonly plant: (row: EffectRow) => Promise<void>;
}

const stamp = (text: string): Timestamp => TimestampSchema.parse(text);

const t0 = stamp("2026-11-27T12:00:00.000Z");
const t1 = stamp("2026-11-27T12:05:00.000Z");
const t2 = stamp("2026-11-27T12:10:00.000Z");
const later = stamp("2026-11-27T13:00:00.000Z");

const ulid = (prefix: string, position: number): Ulid =>
  UlidSchema.parse(`${prefix}${position.toString().padStart(26 - prefix.length, "0")}`);

let handlings = 0;

const claimOf = (eventNumber: number, claimedAt: Timestamp = t0, source = "alpha") => {
  handlings += 1;
  return {
    source,
    eventId: ulid("01JE", eventNumber),
    attempt: ulid("01JA", handlings),
    claimedAt,
  };
};

const write = (position: number, seq = 1) => ({
  table: "probe",
  id: ulid("01JZ", position),
  seq,
  deleted: false,
  fields: { name: "Ana", email: null, score: 1 },
});

const draft = (effect: string, target = "mail", body?: unknown): EffectDraft => ({
  effect,
  target,
  body: body ?? { n: effect },
});

const keyOf = (eventNumber: number, effect: string, source = "alpha"): EffectKey => ({
  source,
  eventId: ulid("01JE", eventNumber),
  effect,
});

const rowOf = (key: EffectKey, overrides: Partial<EffectRow> = {}): EffectRow => ({
  ...key,
  target: "mail",
  body: JSON.stringify({ n: key.effect }),
  status: "pending",
  attempts: 0,
  nextAttemptAt: t0,
  createdAt: t0,
  ...overrides,
});

const textOf = (row: EffectRow): string => `${row.source}|${row.eventId}|${row.effect}`;

const inKeyOrder = (rows: readonly EffectRow[]): EffectRow[] =>
  rows.toSorted((left, right) => {
    const [a, b] = [textOf(left), textOf(right)];
    if (a === b) {
      return 0;
    }
    return a < b ? -1 : 1;
  });

const taking = (
  { inbox }: EffectsHarness,
  eventNumber: number,
  drafts: readonly EffectDraft[],
  claimedAt: Timestamp = t0,
) => inbox.apply(claimOf(eventNumber, claimedAt), write(eventNumber), drafts);

/**
 * A harness with five events taken. Event 1 has two dead effects, `welcome` and `log`, events 2 and
 * 3 have a dead `welcome`, event 4 has a pending `alive` and event 5 has a sent `welcome`.
 */
const withDead = async (make: () => EffectsHarness): Promise<EffectsHarness> => {
  const harness = make();
  await taking(harness, 1, [draft("welcome"), draft("log")], t0);
  await taking(harness, 2, [draft("welcome")], t1);
  await taking(harness, 3, [draft("welcome")], t2);
  await taking(harness, 4, [draft("alive")], t0);
  await taking(harness, 5, [draft("welcome")], t0);
  await inOrder(
    [keyOf(1, "welcome"), keyOf(1, "log"), keyOf(2, "welcome"), keyOf(3, "welcome")],
    async (key) => {
      await harness.store.recordFailure(key, later, false);
      await harness.store.recordFailure(key, later, true);
    },
  );
  await harness.store.markSent(keyOf(5, "welcome"));
  return harness;
};

/** The status of each row, by the last digit of its event id and its effect name. */
const statuses = async (harness: EffectsHarness): Promise<Record<string, string>> =>
  Object.fromEntries(
    inKeyOrder(await harness.rows()).map((row) => [
      `${row.eventId.slice(-1)}/${row.effect}`,
      row.status,
    ]),
  );

export const effectsSuite = (name: string, make: () => EffectsHarness): void => {
  describe(`Effects stored by the inbox: ${name}`, () => {
    it("stores a pending row for each effect of a claimed event, due when it was claimed", async () => {
      const harness = make();
      const claimedAt = stamp("2026-11-27T12:34:56.789Z");
      expect(
        await taking(
          harness,
          1,
          [draft("welcome", "mail", { to: "ana" }), draft("log", "audit")],
          claimedAt,
        ),
      ).toBe("applied");
      expect(inKeyOrder(await harness.rows())).toEqual([
        rowOf(keyOf(1, "log"), {
          target: "audit",
          body: '{"n":"log"}',
          nextAttemptAt: claimedAt,
          createdAt: claimedAt,
        }),
        rowOf(keyOf(1, "welcome"), {
          body: '{"to":"ana"}',
          nextAttemptAt: claimedAt,
          createdAt: claimedAt,
        }),
      ]);
    });

    it("stores no row for an event with no effects, whether the argument is empty or left out", async () => {
      const harness = make();
      await taking(harness, 1, []);
      await harness.inbox.apply(claimOf(2), write(2));
      expect(await harness.rows()).toEqual([]);
    });

    it("keeps the first of two drafts of one event that have one name", async () => {
      const harness = make();
      await taking(harness, 1, [
        draft("welcome", "mail", "first"),
        draft("welcome", "other", "second"),
      ]);
      expect(await harness.rows()).toEqual([rowOf(keyOf(1, "welcome"), { body: '"first"' })]);
    });

    it("stores the effects of two events and two sources apart, one row for each key", async () => {
      const harness = make();
      await taking(harness, 1, [draft("welcome")]);
      await taking(harness, 2, [draft("welcome")]);
      await harness.inbox.apply(claimOf(1, t0, "beta"), write(3), [draft("welcome")]);
      expect(await harness.rows()).toHaveLength(3);
    });

    it("stores nothing more for an event it has claimed, whatever effects the second try brings", async () => {
      const harness = make();
      await taking(harness, 1, [draft("welcome")]);
      expect(await taking(harness, 1, [draft("welcome", "mail", "other"), draft("extra")])).toBe(
        "duplicate",
      );
      expect(await harness.rows()).toEqual([rowOf(keyOf(1, "welcome"))]);
    });

    it("stores the effects of an event whose projection write the seq guard left alone", async () => {
      const harness = make();
      await harness.inbox.apply(claimOf(1), write(1, 2));
      await harness.inbox.apply(claimOf(2), write(1, 1), [draft("welcome")]);
      expect(await harness.rows()).toEqual([rowOf(keyOf(2, "welcome"))]);
    });

    it("leaves the effects alone when the claims and the rows of the source are wiped", async () => {
      const harness = make();
      await taking(harness, 1, [draft("welcome")]);
      await harness.store.recordFailure(keyOf(1, "welcome"), later, false);
      await taking(harness, 2, [draft("other")]);
      await harness.store.markSent(keyOf(2, "other"));
      const before = inKeyOrder(await harness.rows());
      await harness.inbox.wipe("alpha", ["probe"]);
      expect(inKeyOrder(await harness.rows())).toEqual(before);
    });

    it("does not store an effect again, nor change its row, when the event is replayed after a wipe", async () => {
      const harness = make();
      await taking(harness, 1, [draft("welcome", "mail", "first")]);
      await harness.store.markSent(keyOf(1, "welcome"));
      await harness.inbox.wipe("alpha", ["probe"]);
      expect(
        await taking(harness, 1, [draft("welcome", "mail", "second"), draft("late")], t2),
      ).toBe("applied");
      expect(inKeyOrder(await harness.rows())).toEqual([
        rowOf(keyOf(1, "late"), { body: '{"n":"late"}', nextAttemptAt: t2, createdAt: t2 }),
        rowOf(keyOf(1, "welcome"), { body: '"first"', status: "sent" }),
      ]);
    });

    it("rejects an effect whose body has no JSON form, and stores nothing of the event", async () => {
      const harness = make();
      await expect(
        taking(harness, 1, [
          draft("welcome"),
          { effect: "broken", target: "mail", body: undefined },
        ]),
      ).rejects.toThrow();
      expect(await harness.rows()).toEqual([]);
      expect(await taking(harness, 1, [draft("welcome")])).toBe("applied");
    });
  });

  describe(`Effect store, due: ${name}`, () => {
    it("takes the pending rows whose time has come, and no sent, dead or later ones", async () => {
      const harness = make();
      await taking(harness, 1, [draft("pending")]);
      await taking(harness, 2, [draft("sent")]);
      await taking(harness, 3, [draft("dead")]);
      await taking(harness, 4, [draft("later")]);
      await harness.store.markSent(keyOf(2, "sent"));
      await harness.store.recordFailure(keyOf(3, "dead"), t0, true);
      await harness.store.recordFailure(keyOf(4, "later"), later, false);
      const due = await harness.store.due(t1, 50, 10);
      expect(due.pending.map((effect) => effect.key)).toEqual([keyOf(1, "pending")]);
      expect(due.unreadable).toEqual([]);
    });

    it("takes a row due at exactly now, and not one a millisecond after", async () => {
      const harness = make();
      await taking(harness, 1, [draft("exact")], t1);
      await taking(harness, 2, [draft("after")], stamp("2026-11-27T12:05:00.001Z"));
      const due = await harness.store.due(t1, 50, 10);
      expect(due.pending.map((effect) => effect.key.effect)).toEqual(["exact"]);
    });

    it("hands back the target, the parsed body and the attempts", async () => {
      const harness = make();
      await taking(harness, 1, [draft("welcome", "audit", { to: ["ana", 1], ok: true })]);
      await harness.store.recordFailure(keyOf(1, "welcome"), t0, false);
      await harness.store.recordFailure(keyOf(1, "welcome"), t0, false);
      expect((await harness.store.due(t1, 50, 10)).pending).toEqual([
        {
          key: keyOf(1, "welcome"),
          target: "audit",
          body: { to: ["ana", 1], ok: true },
          attempts: 2,
        },
      ]);
    });

    it("orders by the oldest time first and breaks a tie by source, event and effect", async () => {
      const harness = make();
      await taking(harness, 3, [draft("b"), draft("a")], t1);
      await taking(harness, 2, [draft("z")], t1);
      await taking(harness, 4, [draft("x")], t0);
      await harness.inbox.apply(claimOf(1, t1, "aaa"), write(9), [draft("y")]);
      const keys = (await harness.store.due(t2, 50, 10)).pending.map((effect) =>
        [effect.key.source, effect.key.eventId.slice(-1), effect.key.effect].join("/"),
      );
      expect(keys).toEqual(["alpha/4/x", "aaa/1/y", "alpha/2/z", "alpha/3/a", "alpha/3/b"]);
    });

    it("takes at most `limit` rows, the oldest", async () => {
      const harness = make();
      await taking(harness, 1, [draft("third")], t2);
      await taking(harness, 2, [draft("first")], t0);
      await taking(harness, 3, [draft("second")], t1);
      const due = await harness.store.due(later, 2, 10);
      expect(due.pending.map((effect) => effect.key.effect)).toEqual(["first", "second"]);
    });

    it("takes at most `perTarget` rows for one target, the oldest, and the others of other targets", async () => {
      const harness = make();
      await inOrder([1, 2, 3, 4, 5], (position) =>
        taking(harness, position, [draft(`a${position}`, "slow")], t0),
      );
      await taking(harness, 6, [draft("b1", "fast")], t2);
      await taking(harness, 7, [draft("b2", "fast")], t2);
      const due = await harness.store.due(later, 50, 3);
      expect(due.pending.map((effect) => effect.key.effect)).toEqual([
        "a1",
        "a2",
        "a3",
        "b1",
        "b2",
      ]);
    });

    it("applies the cap of a target before the limit, so a backlog does not push another target out", async () => {
      const harness = make();
      await inOrder([1, 2, 3, 4], (position) =>
        taking(harness, position, [draft(`a${position}`, "slow")], t0),
      );
      await taking(harness, 5, [draft("b1", "fast")], t1);
      const due = await harness.store.due(later, 3, 2);
      expect(due.pending.map((effect) => effect.key.effect)).toEqual(["a1", "a2", "b1"]);
    });

    it("hands back a row with a status it cannot read as unreadable, and never as pending", async () => {
      const harness = make();
      await harness.plant(rowOf(keyOf(1, "odd"), { status: "retrying" }));
      await taking(harness, 2, [draft("good")]);
      const due = await harness.store.due(t1, 50, 10);
      expect(due.pending.map((effect) => effect.key.effect)).toEqual(["good"]);
      expect(due.unreadable).toHaveLength(1);
      expect(due.unreadable[0]?.key).toEqual(keyOf(1, "odd"));
      expect(due.unreadable[0]?.problem).toContain("status");
    });

    it("hands back a row whose body is not JSON as unreadable, and names the body and not its text", async () => {
      const harness = make();
      await harness.plant(rowOf(keyOf(1, "broken"), { body: "{secret: not json" }));
      const due = await harness.store.due(t1, 50, 10);
      expect(due.pending).toEqual([]);
      expect(due.unreadable).toHaveLength(1);
      expect(due.unreadable[0]?.key).toEqual(keyOf(1, "broken"));
      expect(due.unreadable[0]?.problem).toBe("body: body is not JSON");
      expect(due.unreadable[0]?.problem).not.toContain("secret");
    });

    it("names every field that is wrong in a row, one after another, and no value", async () => {
      const harness = make();
      await harness.plant(
        rowOf(keyOf(1, "broken"), { status: "retrying", body: "{secret: not json" }),
      );
      const due = await harness.store.due(t1, 50, 10);
      expect(due.unreadable[0]?.problem).toMatch(/^status: .+; body: body is not JSON$/u);
      expect(due.unreadable[0]?.problem).not.toContain("secret");
      expect(due.unreadable[0]?.problem).not.toContain("retrying");
    });

    it("counts an unreadable row among the places of its target", async () => {
      const harness = make();
      await harness.plant(rowOf(keyOf(1, "odd"), { status: "retrying" }));
      await taking(harness, 2, [draft("good")], t1);
      const due = await harness.store.due(later, 50, 1);
      expect(due.pending).toEqual([]);
      expect(due.unreadable).toHaveLength(1);
    });

    it("does not take an unreadable row that is not due yet", async () => {
      const harness = make();
      await harness.plant(rowOf(keyOf(1, "odd"), { status: "retrying", nextAttemptAt: later }));
      const due = await harness.store.due(t1, 50, 10);
      expect(due).toEqual({ pending: [], unreadable: [] });
    });
  });

  describe(`Effect store, markSent and recordFailure: ${name}`, () => {
    it("marks a pending row sent, and only that row", async () => {
      const harness = make();
      await taking(harness, 1, [draft("one"), draft("two")]);
      await taking(harness, 2, [draft("one")]);
      await harness.store.markSent(keyOf(1, "one"));
      expect(inKeyOrder(await harness.rows())).toEqual([
        rowOf(keyOf(1, "one"), { status: "sent" }),
        rowOf(keyOf(1, "two")),
        rowOf(keyOf(2, "one")),
      ]);
    });

    it("does not take a sent row as one to send", async () => {
      const harness = make();
      await taking(harness, 1, [draft("one")]);
      await harness.store.markSent(keyOf(1, "one"));
      expect((await harness.store.due(later, 50, 10)).pending).toEqual([]);
    });

    it("leaves the row of another source with the same event and effect alone", async () => {
      const harness = make();
      await taking(harness, 1, [draft("one")]);
      await harness.inbox.apply(claimOf(1, t0, "beta"), write(2), [draft("one")]);
      await harness.store.markSent(keyOf(1, "one", "beta"));
      expect(inKeyOrder(await harness.rows())).toEqual([
        rowOf(keyOf(1, "one")),
        rowOf(keyOf(1, "one", "beta"), { status: "sent" }),
      ]);
    });

    it("marks nothing for a key that has no row", async () => {
      const harness = make();
      await taking(harness, 1, [draft("one")]);
      await harness.store.markSent(keyOf(9, "one"));
      await harness.store.recordFailure(keyOf(1, "nope"), later, true);
      expect(await harness.rows()).toEqual([rowOf(keyOf(1, "one"))]);
    });

    it("records a failure by adding one attempt and holding the row back, still pending", async () => {
      const harness = make();
      await taking(harness, 1, [draft("one")]);
      await harness.store.recordFailure(keyOf(1, "one"), t2, false);
      await harness.store.recordFailure(keyOf(1, "one"), later, false);
      expect(await harness.rows()).toEqual([
        rowOf(keyOf(1, "one"), { attempts: 2, nextAttemptAt: later }),
      ]);
      expect((await harness.store.due(t2, 50, 10)).pending).toEqual([]);
      expect((await harness.store.due(later, 50, 10)).pending).toHaveLength(1);
    });

    it("sets the row dead when the failure says so, and takes it out of the due rows", async () => {
      const harness = make();
      await taking(harness, 1, [draft("one")]);
      await harness.store.recordFailure(keyOf(1, "one"), t2, true);
      expect(await harness.rows()).toEqual([
        rowOf(keyOf(1, "one"), { status: "dead", attempts: 1, nextAttemptAt: t2 }),
      ]);
      expect((await harness.store.due(later, 50, 10)).pending).toEqual([]);
    });

    it("lets an answer that comes late change nothing in a row that is sent or dead", async () => {
      const harness = make();
      await taking(harness, 1, [draft("sent"), draft("dead")]);
      await harness.store.markSent(keyOf(1, "sent"));
      await harness.store.recordFailure(keyOf(1, "dead"), t1, true);
      const before = inKeyOrder(await harness.rows());
      await harness.store.recordFailure(keyOf(1, "sent"), later, false);
      await harness.store.recordFailure(keyOf(1, "sent"), later, true);
      await harness.store.markSent(keyOf(1, "dead"));
      await harness.store.recordFailure(keyOf(1, "dead"), later, false);
      expect(inKeyOrder(await harness.rows())).toEqual(before);
    });

    it("lets a row with a status it cannot read stay as it is", async () => {
      const harness = make();
      await harness.plant(rowOf(keyOf(1, "odd"), { status: "retrying" }));
      await harness.store.markSent(keyOf(1, "odd"));
      await harness.store.recordFailure(keyOf(1, "odd"), later, true);
      expect(await harness.rows()).toEqual([rowOf(keyOf(1, "odd"), { status: "retrying" })]);
    });

    it(`goes dead at the attempt number ${effectAttempts} when the caller says so, and holds until redriven`, async () => {
      const harness = make();
      await taking(harness, 1, [draft("one")]);
      await inOrder(Array.from({ length: effectAttempts - 1 }), () =>
        harness.store.recordFailure(keyOf(1, "one"), t0, false),
      );
      expect((await harness.rows())[0]).toMatchObject({
        status: "pending",
        attempts: effectAttempts - 1,
      });
      await harness.store.recordFailure(keyOf(1, "one"), t0, true);
      expect((await harness.rows())[0]).toMatchObject({ status: "dead", attempts: effectAttempts });
    });
  });

  describe(`Effect store, redrive: ${name}`, () => {
    it("sets every dead row back to pending with no failed attempts, due now, and counts them", async () => {
      const harness = await withDead(make);
      expect(await harness.store.redrive({}, t2)).toBe(4);
      expect(await statuses(harness)).toEqual({
        "1/log": "pending",
        "1/welcome": "pending",
        "2/welcome": "pending",
        "3/welcome": "pending",
        "4/alive": "pending",
        "5/welcome": "sent",
      });
      expect(
        (await harness.rows())
          .filter((row) => row.eventId.endsWith("1"))
          .map((row) => [row.attempts, row.nextAttemptAt]),
      ).toEqual([
        [0, t2],
        [0, t2],
      ]);
    });

    it("sets back only the effects with the name it is given", async () => {
      const harness = await withDead(make);
      expect(await harness.store.redrive({ effect: "welcome" }, t2)).toBe(3);
      expect(await statuses(harness)).toMatchObject({ "1/log": "dead", "1/welcome": "pending" });
    });

    it("sets back only the rows created at or after `since`", async () => {
      const harness = await withDead(make);
      expect(await harness.store.redrive({ since: t1 }, t2)).toBe(2);
      expect(await statuses(harness)).toMatchObject({
        "1/log": "dead",
        "1/welcome": "dead",
        "2/welcome": "pending",
        "3/welcome": "pending",
      });
    });

    it("sets back the rows that match both the name and `since`", async () => {
      const harness = await withDead(make);
      expect(await harness.store.redrive({ effect: "welcome", since: t2 }, t2)).toBe(1);
      expect(await statuses(harness)).toMatchObject({
        "1/welcome": "dead",
        "2/welcome": "dead",
        "3/welcome": "pending",
      });
    });

    it("answers 0 and changes nothing when no dead row matches", async () => {
      const harness = await withDead(make);
      const before = inKeyOrder(await harness.rows());
      expect(await harness.store.redrive({ effect: "nothing" }, t2)).toBe(0);
      expect(await harness.store.redrive({ since: later }, t2)).toBe(0);
      expect(inKeyOrder(await harness.rows())).toEqual(before);
    });

    it("takes a redriven row among the due ones and answers 0 the second time", async () => {
      const harness = await withDead(make);
      await harness.store.redrive({}, t2);
      expect(
        (await harness.store.due(t2, 50, 10)).pending.map((effect) => effect.attempts),
      ).toEqual([0, 0, 0, 0, 0]);
      expect(await harness.store.redrive({}, t2)).toBe(0);
    });
  });
};
