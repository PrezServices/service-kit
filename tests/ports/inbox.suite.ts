import { describe, expect, it } from "vitest";
import type { ProjectionRow } from "../../src/core/adapters/memory/inbox.ts";
import type { RebuildInbox } from "../../src/core/events/inbox.ts";
import type { Fields } from "../../src/core/events/projection.ts";
import { TimestampSchema, type Ulid, UlidSchema } from "../../src/core/schemas/brands.ts";

/**
 * How a suite reaches an adapter of the inbox: the inbox, and a read of what it stored. The suite
 * writes to the table `probe`, which has the columns `id`, `seq`, `deleted`, `name`, `email` and
 * `score`.
 */
export interface InboxHarness {
  readonly inbox: RebuildInbox;
  readonly rows: () => Promise<readonly ProjectionRow[]>;
  readonly claimed: () => Promise<number>;
}

const at = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

const ulid = (prefix: string, position: number): Ulid =>
  UlidSchema.parse(`${prefix}${position.toString().padStart(26 - prefix.length, "0")}`);

let handlings = 0;

/** A claim no other handling of this run has, because each handling carries its own attempt. */
const claimOf = (source: string, eventNumber: number) => {
  handlings += 1;
  return {
    source,
    eventId: ulid("01JE", eventNumber),
    attempt: ulid("01JA", handlings),
    claimedAt: at,
  };
};

const subject = (position: number): Ulid => ulid("01JZ", position);

const ana: Fields = { name: "Ana", email: "ana@example.test", score: 7 };

const person = (position: number, seq: number, fields: Fields = ana, deleted = false) => ({
  table: "probe",
  id: subject(position),
  seq,
  deleted,
  fields,
});

const tombstone = (position: number, seq: number) =>
  person(position, seq, { name: null, email: null, score: 7 }, true);

const row = (
  position: number,
  seq: number,
  fields: Fields = ana,
  deleted = false,
): ProjectionRow => ({ id: subject(position), seq, deleted, fields });

export const inboxSuite = (name: string, make: () => InboxHarness): void => {
  describe(`Inbox: ${name}`, () => {
    it("claims an event and writes its row, columns of every kind included", async () => {
      const { inbox, rows, claimed } = make();
      expect(await inbox.apply(claimOf("alpha", 1), person(1, 1))).toBe("applied");
      expect(await rows()).toEqual([row(1, 1)]);
      expect(await claimed()).toBe(1);
    });

    it("stores null for a field that has no value", async () => {
      const { inbox, rows } = make();
      await inbox.apply(
        claimOf("alpha", 1),
        person(1, 1, { name: null, email: null, score: null }),
      );
      expect(await rows()).toEqual([row(1, 1, { name: null, email: null, score: null })]);
    });

    it("answers duplicate and writes nothing for an event it has claimed", async () => {
      const { inbox, rows, claimed } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, 1));
      const different = person(1, 5, { name: "Eve", email: "eve@example.test", score: 1 });
      expect(await inbox.apply(claimOf("alpha", 1), different)).toBe("duplicate");
      expect(await rows()).toEqual([row(1, 1)]);
      expect(await claimed()).toBe(1);
    });

    it("keeps the claim of an event whose write the seq guard left alone", async () => {
      const { inbox, rows, claimed } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, 2));
      expect(
        await inbox.apply(
          claimOf("alpha", 2),
          person(1, 1, { name: "Old", email: null, score: 0 }),
        ),
      ).toBe("applied");
      expect(await rows()).toEqual([row(1, 2)]);
      expect(await claimed()).toBe(2);
      expect(await inbox.apply(claimOf("alpha", 2), person(1, 1))).toBe("duplicate");
    });

    it.each([
      [
        "a higher seq replaces the row",
        2,
        3,
        { name: "New", email: "new@example.test", score: 9 },
        3,
        "New",
      ],
      [
        "a lower seq leaves the row",
        3,
        2,
        { name: "Old", email: "old@example.test", score: 1 },
        3,
        "Ana",
      ],
      [
        "an equal seq leaves the row",
        3,
        3,
        { name: "Twin", email: "twin@example.test", score: 2 },
        3,
        "Ana",
      ],
    ] as const)("%s", async (_name, firstSeq, secondSeq, fields, seqAfter, nameAfter) => {
      const { inbox, rows } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, firstSeq));
      await inbox.apply(claimOf("alpha", 2), person(1, secondSeq, fields));
      const [stored] = await rows();
      expect(stored?.seq).toBe(seqAfter);
      expect(stored?.fields["name"]).toBe(nameAfter);
    });

    it("leaves a subject deleted, with its personal fields empty, when an older event arrives after", async () => {
      const { inbox, rows } = make();
      await inbox.apply(claimOf("alpha", 3), tombstone(1, 3));
      await inbox.apply(claimOf("alpha", 1), person(1, 1));
      await inbox.apply(claimOf("alpha", 2), person(1, 2));
      expect(await rows()).toEqual([row(1, 3, { name: null, email: null, score: 7 }, true)]);
    });

    it("replaces a live row with a tombstone, and keeps the tombstone's seq", async () => {
      const { inbox, rows } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, 1));
      await inbox.apply(claimOf("alpha", 2), tombstone(1, 2));
      expect(await rows()).toEqual([row(1, 2, { name: null, email: null, score: 7 }, true)]);
    });

    it("keeps a row for each subject", async () => {
      const { inbox, rows } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, 1));
      await inbox.apply(claimOf("alpha", 2), person(2, 1, { name: "Bo", email: null, score: 1 }));
      expect(await rows()).toEqual([row(1, 1), row(2, 1, { name: "Bo", email: null, score: 1 })]);
    });

    it("tells the same event id from two sources apart", async () => {
      const { inbox, rows, claimed } = make();
      expect(await inbox.apply(claimOf("alpha", 1), person(1, 1))).toBe("applied");
      expect(await inbox.apply(claimOf("beta", 1), person(2, 1))).toBe("applied");
      expect(await inbox.apply(claimOf("beta", 1), person(2, 1))).toBe("duplicate");
      expect(await rows()).toEqual([row(1, 1), row(2, 1)]);
      expect(await claimed()).toBe(2);
    });

    it("applies an event once when many handlings of it run at once", async () => {
      const { inbox, rows, claimed } = make();
      const answers = await Promise.all(
        [1, 2, 3, 4, 5, 6].map(() => inbox.apply(claimOf("alpha", 1), person(1, 1))),
      );
      expect(answers.filter((answer) => answer === "applied")).toHaveLength(1);
      expect(answers.filter((answer) => answer === "duplicate")).toHaveLength(5);
      expect(await rows()).toEqual([row(1, 1)]);
      expect(await claimed()).toBe(1);
    });

    it.each([
      ["the older first", [1, 2]],
      ["the newer first", [2, 1]],
    ] as const)(
      "leaves the newer of two events of one subject handled at once, %s",
      async (_order, seqs) => {
        const { inbox, rows } = make();
        await Promise.all(
          seqs.map((seq) =>
            inbox.apply(
              claimOf("alpha", seq),
              person(1, seq, { name: `At ${seq}`, email: null, score: seq }),
            ),
          ),
        );
        expect(await rows()).toEqual([row(1, 2, { name: "At 2", email: null, score: 2 })]);
      },
    );

    it("stores nothing, claim included, when the write cannot be made, and takes the event when it is sent again", async () => {
      const { inbox, rows, claimed } = make();
      await expect(
        inbox.apply(claimOf("alpha", 1), { ...person(1, 1), table: "missing" }),
      ).rejects.toThrow();
      expect(await claimed()).toBe(0);
      expect(await rows()).toEqual([]);
      expect(await inbox.apply(claimOf("alpha", 1), person(1, 1))).toBe("applied");
      expect(await claimed()).toBe(1);
    });
  });

  describe(`Inbox, wipe and load: ${name}`, () => {
    it("deletes every claim of the source and every row of the table, in one step", async () => {
      const { inbox, rows, claimed } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, 1));
      await inbox.apply(claimOf("alpha", 2), person(2, 1));
      await inbox.wipe("alpha", ["probe"]);
      expect(await rows()).toEqual([]);
      expect(await claimed()).toBe(0);
    });

    it("takes an event of the source again after it, because its claim went with its row", async () => {
      const { inbox, rows } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, 1));
      await inbox.wipe("alpha", ["probe"]);
      expect(await inbox.apply(claimOf("alpha", 1), person(1, 1))).toBe("applied");
      expect(await rows()).toEqual([row(1, 1)]);
    });

    it("keeps the claims of another source", async () => {
      const { inbox, claimed } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, 1));
      await inbox.apply(claimOf("beta", 1), person(2, 1));
      await inbox.wipe("alpha", ["probe"]);
      expect(await claimed()).toBe(1);
      expect(await inbox.apply(claimOf("beta", 1), person(2, 1))).toBe("duplicate");
      expect(await inbox.apply(claimOf("alpha", 1), person(1, 1))).toBe("applied");
    });

    it("deletes only the claims when it names no table", async () => {
      const { inbox, rows, claimed } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, 1));
      await inbox.wipe("alpha", []);
      expect(await claimed()).toBe(0);
      expect(await rows()).toEqual([row(1, 1)]);
    });

    it("deletes nothing, claims included, when it names a table the inbox does not keep", async () => {
      const { inbox, rows, claimed } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, 1));
      await expect(inbox.wipe("alpha", ["probe", "missing"])).rejects.toThrow();
      expect(await rows()).toEqual([row(1, 1)]);
      expect(await claimed()).toBe(1);
    });

    it("is a no-op on an inbox with nothing in it", async () => {
      const { inbox, rows, claimed } = make();
      await inbox.wipe("alpha", ["probe"]);
      expect(await rows()).toEqual([]);
      expect(await claimed()).toBe(0);
    });

    it("loads rows, and claims no event", async () => {
      const { inbox, rows, claimed } = make();
      await inbox.load([person(1, 2), person(2, 1, { name: "Bo", email: null, score: 1 })]);
      expect(await rows()).toEqual([row(1, 2), row(2, 1, { name: "Bo", email: null, score: 1 })]);
      expect(await claimed()).toBe(0);
    });

    it("loads nothing when it is given nothing", async () => {
      const { inbox, rows } = make();
      await inbox.load([]);
      expect(await rows()).toEqual([]);
    });

    it.each([
      ["a higher seq replaces the row", 2, 3, "New", 3],
      ["a lower seq leaves the row", 3, 2, "Ana", 3],
      ["an equal seq leaves the row", 3, 3, "Ana", 3],
    ] as const)(
      "loads over a row as an event would: %s",
      async (_name, rowSeq, loadSeq, nameAfter, seqAfter) => {
        const { inbox, rows } = make();
        await inbox.apply(claimOf("alpha", 1), person(1, rowSeq));
        await inbox.load([person(1, loadSeq, { name: "New", email: null, score: 9 })]);
        const [stored] = await rows();
        expect(stored?.seq).toBe(seqAfter);
        expect(stored?.fields["name"]).toBe(nameAfter);
      },
    );

    it("loads a tombstone over a live row, and a live entry never over a tombstone of the same seq or newer", async () => {
      const { inbox, rows } = make();
      await inbox.apply(claimOf("alpha", 1), person(1, 1));
      await inbox.load([tombstone(1, 2)]);
      expect(await rows()).toEqual([row(1, 2, { name: null, email: null, score: 7 }, true)]);
      await inbox.load([person(1, 2), person(1, 1)]);
      expect(await rows()).toEqual([row(1, 2, { name: null, email: null, score: 7 }, true)]);
    });

    it("leaves a row an event wrote above the snapshot's seq, and takes the event's next change over the load", async () => {
      const { inbox, rows } = make();
      await inbox.load([person(1, 2, { name: "Snap", email: null, score: 2 })]);
      await inbox.apply(claimOf("alpha", 3), person(1, 3, { name: "Live", email: null, score: 3 }));
      await inbox.load([person(1, 2, { name: "Snap", email: null, score: 2 })]);
      expect(await rows()).toEqual([row(1, 3, { name: "Live", email: null, score: 3 })]);
    });

    it("loads more writes than one batch holds", async () => {
      const { inbox, rows } = make();
      const writes = Array.from({ length: 250 }, (_unused, index) => person(index + 1, 1));
      await inbox.load(writes);
      expect(await rows()).toHaveLength(250);
    });

    it("finishes a load that stopped part way when the same writes are loaded again", async () => {
      const { inbox, rows } = make();
      const good = Array.from({ length: 150 }, (_unused, index) => person(index + 1, 1));
      await expect(
        inbox.load([...good, { ...person(151, 1), table: "missing" }]),
      ).rejects.toThrow();
      await inbox.load(good);
      expect(await rows()).toHaveLength(150);
    });
  });
};
