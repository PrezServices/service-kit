import { describe, expect, it } from "vitest";
import { createMemoryOutbox } from "../src/core/adapters/memory/outbox.ts";
import type { EventDraft } from "../src/core/events/outbox.ts";
import { TimestampSchema, UlidSchema } from "../src/core/schemas/brands.ts";
import { testSource, unsubscribed } from "./support/outbox.ts";

const at = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

const draft = (position: number, type = "example.item.created"): EventDraft => ({
  id: UlidSchema.parse(`01JE${position.toString().padStart(22, "0")}`),
  type,
  version: 1,
  occurredAt: at,
  subject: {
    type: "item",
    id: UlidSchema.parse(`01JZ${position.toString().padStart(22, "0")}`),
    seq: 1,
  },
  data: { name: `Item ${position}`, tags: ["a"] },
});

const everything = { after: 0, types: undefined, limit: 100 } as const;

const v1 = (type: string) => ({ type, version: 1 });

describe("the outbox in memory", () => {
  it("gives each event the next pos, from 1, as the id column of D1 does", async () => {
    const outbox = createMemoryOutbox(unsubscribed);
    outbox.append(draft(1));
    outbox.append(draft(2));
    outbox.append(draft(3));
    expect((await outbox.read(everything)).map((event) => event.pos)).toEqual([1, 2, 3]);
    expect(outbox.all().map((event) => event.pos)).toEqual([1, 2, 3]);
  });

  it("refuses an event whose id is stored, and keeps what it holds", async () => {
    const outbox = createMemoryOutbox(unsubscribed);
    outbox.append(draft(1));
    expect(() => {
      outbox.append({ ...draft(2), id: draft(1).id });
    }).toThrow(`Event ${draft(1).id} is already stored.`);
    expect((await outbox.read(everything)).map((event) => event.subject.id)).toEqual([
      draft(1).subject.id,
    ]);
    outbox.append(draft(3));
    expect(outbox.all().map((event) => event.pos)).toEqual([1, 2]);
  });

  it("refuses an event that does not parse as one, and keeps what it holds", () => {
    const outbox = createMemoryOutbox(unsubscribed);
    expect(() => {
      outbox.append({ ...draft(1), version: 0 });
    }).toThrow();
    expect(outbox.all()).toEqual([]);
    outbox.append(draft(2));
    expect(outbox.all().map((event) => event.pos)).toEqual([1]);
  });

  it("hands back a copy of what was appended, so changing the draft later changes nothing stored", () => {
    const outbox = createMemoryOutbox(unsubscribed);
    const original = draft(1);
    outbox.append(original);
    const stored = outbox.all()[0];
    expect(stored).toEqual({ ...original, pos: 1, source: testSource });
    expect(stored).not.toBe(original);
    expect(stored?.data).not.toBe(original.data);
  });

  it("hands back its events in a list it does not keep, so adding to the list changes nothing stored", async () => {
    const outbox = createMemoryOutbox(unsubscribed);
    outbox.append(draft(1));
    const listed = [...outbox.all()];
    listed.pop();
    expect(outbox.all()).toHaveLength(1);
    const read = [...(await outbox.read(everything))];
    read.pop();
    expect(await outbox.read(everything)).toHaveLength(1);
  });

  it("reads the events after a pos, of the types asked, at most the limit, in pos order", async () => {
    const outbox = createMemoryOutbox(unsubscribed);
    outbox.append(draft(1, "example.item.created"));
    outbox.append(draft(2, "example.item.changed"));
    outbox.append(draft(3, "example.item.created"));
    outbox.append(draft(4, "example.item.changed"));
    outbox.append(draft(5, "example.item.changed"));
    const pos = async (query: Parameters<typeof outbox.read>[0]) =>
      (await outbox.read(query)).map((event) => event.pos);

    expect(await pos({ after: 0, types: undefined, limit: 100 })).toEqual([1, 2, 3, 4, 5]);
    expect(await pos({ after: 2, types: undefined, limit: 100 })).toEqual([3, 4, 5]);
    expect(await pos({ after: 5, types: undefined, limit: 100 })).toEqual([]);
    expect(await pos({ after: 0, types: [v1("example.item.changed")], limit: 100 })).toEqual([
      2, 4, 5,
    ]);
    expect(await pos({ after: 2, types: [v1("example.item.changed")], limit: 100 })).toEqual([
      4, 5,
    ]);
    expect(await pos({ after: 0, types: [], limit: 100 })).toEqual([]);
    expect(
      await pos({
        after: 0,
        types: [v1("example.item.created"), v1("example.item.changed")],
        limit: 100,
      }),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(await pos({ after: 0, types: undefined, limit: 2 })).toEqual([1, 2]);
    expect(await pos({ after: 1, types: [v1("example.item.changed")], limit: 2 })).toEqual([2, 4]);
    expect(await pos({ after: 0, types: undefined, limit: 0 })).toEqual([]);
  });

  it("forgets the deliveries of an event it prunes, so that id can be stored and delivered again as D1's key allows", async () => {
    const alpha = {
      subscriber: "alpha",
      types: ["example.item.created"],
      version: 1,
      transport: "queue",
      binding: "TO_ALPHA",
    } as const;
    const outbox = createMemoryOutbox({ source: testSource, subscriptions: [alpha] });
    const cutoff = TimestampSchema.parse("2026-12-01T00:00:00.000Z");
    const young = TimestampSchema.parse("2026-12-02T00:00:00.000Z");
    const now = TimestampSchema.parse("2026-12-05T00:00:00.000Z");
    const owed = async () =>
      (await outbox.due(now, ["alpha"], 10)).pending.map((delivery) => delivery.event.pos);
    outbox.append(draft(1));
    outbox.append({ ...draft(2), occurredAt: young });
    await outbox.markSent(draft(1).id, 1, "alpha");

    await outbox.prune(cutoff);
    expect(await owed()).toEqual([2]);

    outbox.append(draft(1));
    expect(await owed()).toEqual([2, 3]);
    await outbox.markSent(draft(1).id, 1, "alpha");
    expect(await owed()).toEqual([2]);
  });
});
