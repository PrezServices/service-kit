import { describe, expect, it } from "vitest";
import { createMemoryInbox } from "../../src/core/adapters/memory/inbox.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { probeProjection } from "../support/probe.ts";

const claim = {
  source: "example-service",
  eventId: UlidSchema.parse("01JD0000000000000000000001"),
  attempt: UlidSchema.parse("01JZ0000000000000000000001"),
  claimedAt: TimestampSchema.parse("2026-11-27T12:00:00.000Z"),
};

describe("the memory inbox, over a table no projection names", () => {
  it("holds no rows of it", () => {
    expect(createMemoryInbox([probeProjection]).rows("nothing")).toEqual([]);
  });

  it("refuses a write to it, naming the table, and claims nothing", async () => {
    const inbox = createMemoryInbox([probeProjection]);
    await expect(
      inbox.apply(claim, {
        table: "nothing",
        id: UlidSchema.parse("01JZ0000000000000000000002"),
        seq: 1,
        deleted: false,
        fields: {},
      }),
    ).rejects.toThrow("No such table: nothing.");
    expect(inbox.claimed()).toBe(0);
  });
});

describe("the memory inbox, wiped or loaded over a table no projection names", () => {
  const row = {
    table: "probe",
    id: UlidSchema.parse("01JZ0000000000000000000003"),
    seq: 1,
    deleted: false,
    fields: { name: "Ana", email: null, score: 1 },
  };

  it("refuses a wipe naming it, and wipes nothing", async () => {
    const inbox = createMemoryInbox([probeProjection]);
    await inbox.apply(claim, row);
    await expect(inbox.wipe(claim.source, ["probe", "ghost"])).rejects.toThrow(
      "No such table: ghost.",
    );
    expect(inbox.rows("probe")).toHaveLength(1);
    expect(inbox.claimed()).toBe(1);
  });

  it("refuses a load naming it, and loads nothing", async () => {
    const inbox = createMemoryInbox([probeProjection]);
    await expect(inbox.load([row, { ...row, table: "ghost" }])).rejects.toThrow(
      "No such table: ghost.",
    );
    expect(inbox.rows("probe")).toEqual([]);
  });
});
