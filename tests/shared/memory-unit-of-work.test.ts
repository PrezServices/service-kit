import { describe, expect, it } from "vitest";
import { createMemoryOutbox } from "../../src/core/adapters/memory/outbox.ts";
import {
  createMemoryUnitOfWork,
  memoryWrite,
} from "../../src/core/adapters/memory/unit-of-work.ts";
import type { EventDraft } from "../../src/core/events/outbox.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";

const at = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

/** What the writes below change: one item, at the `seq` it reached. */
interface Change {
  readonly seq: number;
}

const draftOf = (change: Change): EventDraft => ({
  id: UlidSchema.parse(`01JD${change.seq.toString().padStart(22, "0")}`),
  type: "example.item.created",
  version: 1,
  occurredAt: at,
  subject: { type: "item", id: UlidSchema.parse("01JZ0000000000000000000001"), seq: change.seq },
  data: {},
});

const build = () => {
  const outbox = createMemoryOutbox({
    source: "example-service",
    subscriptions: [
      {
        subscriber: "alpha",
        types: ["example.item.created"],
        transport: "queue",
        binding: "TO_ALPHA",
      },
    ],
  });
  const drafted: Change[] = [];
  const unitOfWork = createMemoryUnitOfWork<Change>({
    outbox,
    draft: (change) => {
      drafted.push(change);
      return draftOf(change);
    },
  });
  return { outbox, unitOfWork, drafted };
};

/** A write whose plan stands, that records what ran and what the outbox held when `keep` ran. */
const standing = (steps: string[], outbox?: { readonly all: () => readonly unknown[] }) =>
  memoryWrite(() => {
    steps.push("plan");
    return {
      value: "answer",
      stands: true,
      keep: () => {
        steps.push(`keep after ${outbox?.all().length ?? 0} events`);
      },
    };
  });

describe("the memory unit of work", () => {
  it("plans the change, stores its events and then the change, and answers the value of the plan", async () => {
    const { outbox, unitOfWork } = build();
    const steps: string[] = [];
    const answer = await unitOfWork.commit(standing(steps, outbox), [{ seq: 1 }, { seq: 2 }]);
    expect(answer).toBe("answer");
    expect(steps).toEqual(["plan", "keep after 2 events"]);
    expect(outbox.all().map((event) => [event.pos, event.subject.seq])).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  it("drafts each event of the change, in order", async () => {
    const { unitOfWork, drafted } = build();
    await unitOfWork.commit(standing([]), [{ seq: 3 }, { seq: 1 }, { seq: 2 }]);
    expect(drafted).toEqual([{ seq: 3 }, { seq: 1 }, { seq: 2 }]);
  });

  it("stores no event and does not keep the change when the plan does not stand, and still answers", async () => {
    const { outbox, unitOfWork } = build();
    const steps: string[] = [];
    const answer = await unitOfWork.commit(
      memoryWrite(() => ({
        value: "refused",
        stands: false,
        keep: () => {
          steps.push("keep");
        },
      })),
      [{ seq: 1 }],
    );
    expect(answer).toBe("refused");
    expect(steps).toEqual([]);
    expect(outbox.all()).toEqual([]);
  });

  it("stores nothing, and rejects with what the plan threw", async () => {
    const { outbox, unitOfWork } = build();
    const failure = new Error("the plan failed");
    await expect(
      unitOfWork.commit(
        memoryWrite(() => {
          throw failure;
        }),
        [{ seq: 1 }],
      ),
    ).rejects.toBe(failure);
    expect(outbox.all()).toEqual([]);
  });

  it("does not keep the change when the outbox refuses its event, and rejects", async () => {
    const { outbox, unitOfWork } = build();
    await unitOfWork.commit(standing([]), [{ seq: 1 }]);
    const steps: string[] = [];
    await expect(unitOfWork.commit(standing(steps, outbox), [{ seq: 1 }])).rejects.toThrow(
      `Event ${draftOf({ seq: 1 }).id} is already stored.`,
    );
    expect(steps).toEqual(["plan"]);
    expect(outbox.all().length).toBe(1);
  });

  it("keeps the change and drops the events when it has no outbox to store them in", async () => {
    const steps: string[] = [];
    const answer = await createMemoryUnitOfWork<Change>().commit(standing(steps), [{ seq: 1 }]);
    expect(answer).toBe("answer");
    expect(steps).toEqual(["plan", "keep after 0 events"]);
  });

  it("refuses a write that another store made, as a rejection that names the store, and keeps nothing", async () => {
    const { outbox, unitOfWork } = build();
    await expect(unitOfWork.commit({ store: "d1" }, [{ seq: 1 }])).rejects.toThrow(
      "A memory unit of work cannot commit a write of the d1 store.",
    );
    await expect(unitOfWork.commit({ store: "postgres" }, [])).rejects.toThrow(
      "A memory unit of work cannot commit a write of the postgres store.",
    );
    expect(outbox.all()).toEqual([]);
  });

  it("refuses a write of another store even when it carries a plan, and runs nothing of it", async () => {
    const { outbox, unitOfWork } = build();
    const steps: string[] = [];
    const planned = {
      store: "d1",
      plan: () => {
        steps.push("plan");
        return { value: 1, stands: true, keep: () => steps.push("keep") };
      },
    } as const;
    await expect(unitOfWork.commit(planned, [{ seq: 1 }])).rejects.toThrow(
      "A memory unit of work cannot commit a write of the d1 store.",
    );
    expect(steps).toEqual([]);
    expect(outbox.all()).toEqual([]);
  });

  it("refuses a write that claims to be memory and has no plan", async () => {
    const { unitOfWork } = build();
    await expect(unitOfWork.commit({ store: "memory" }, [])).rejects.toThrow(
      "A memory unit of work cannot commit a write of the memory store.",
    );
  });
});

const standingPlan = () => ({ value: 1, stands: true, keep: () => undefined });

describe("a memory write", () => {
  it("is made for the memory store and holds the plan it was given", () => {
    expect(memoryWrite(standingPlan)).toEqual({ store: "memory", plan: standingPlan });
  });
});
