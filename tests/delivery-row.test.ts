import { describe, expect, it } from "vitest";
import { readDelivery } from "../src/core/schemas/delivery-row.ts";

const row = {
  status: "pending",
  attempts: 2,
  subscriber: "billing",
  event: {
    pos: 7,
    source: "example-service",
    id: "01JE0000000000000000000007",
    type: "example.item.created",
    version: 1,
    occurredAt: "2026-11-27T12:00:00.000Z",
    subject: { type: "item", id: "01JZ0000000000000000000007", seq: 1 },
    data: JSON.stringify({ name: "Seven", tags: ["a"] }),
  },
};

const problem = (value: unknown): string => {
  const read = readDelivery(value);
  if (read.ok) {
    throw new Error("The row was read, and should not have been.");
  }
  return read.error;
};

describe("readDelivery, decision table over a delivery row joined to its event", () => {
  it("reads a pending row, with the event whole and its data parsed from the JSON text", () => {
    expect(readDelivery(row)).toEqual({
      ok: true,
      value: {
        event: { ...row.event, data: { name: "Seven", tags: ["a"] } },
        subscriber: "billing",
        attempts: 2,
      },
    });
  });

  it("reads a row that has had no attempt", () => {
    const read = readDelivery({ ...row, attempts: 0 });
    expect(read.ok && read.value.attempts).toBe(0);
  });

  it.each([
    ["sent", "status: "],
    ["failed", "status: "],
    ["", "status: "],
    [null, "status: "],
  ])("refuses a status of %j and names the column", (status, start) => {
    expect(problem({ ...row, status }).startsWith(start)).toBe(true);
  });

  it("refuses a delivery whose event row is gone, which a left join hands back as nulls", () => {
    const orphan = {
      ...row,
      event: {
        pos: null,
        source: "example-service",
        id: null,
        type: null,
        version: null,
        occurredAt: null,
        subject: { type: null, id: null, seq: null },
        data: null,
      },
    };
    const found = problem(orphan);
    expect(found).toContain("event.pos: ");
    expect(found).toContain("event.id: ");
    expect(found).toContain("event.data: ");
  });

  it("refuses data that is not JSON text, and names it", () => {
    expect(problem({ ...row, event: { ...row.event, data: "{not json" } })).toBe(
      "event.data: data is not JSON",
    );
  });

  it("refuses an event that does not have the shape of one", () => {
    expect(problem({ ...row, event: { ...row.event, version: 0 } })).toContain("event.version: ");
    expect(problem({ ...row, event: { ...row.event, id: "not-a-ulid" } })).toContain("event.id: ");
    expect(problem({ ...row, event: { ...row.event, source: "" } })).toContain("event.source: ");
  });

  it("refuses a negative or fractional attempt count, and a missing subscriber", () => {
    expect(problem({ ...row, attempts: -1 })).toContain("attempts: ");
    expect(problem({ ...row, attempts: 1.5 })).toContain("attempts: ");
    expect(problem({ ...row, subscriber: "" })).toContain("subscriber: ");
  });

  it("names every problem of a row, so the log says all that is wrong with it", () => {
    const found = problem({ ...row, status: "failed", attempts: -1 });
    expect(found).toContain("status: ");
    expect(found).toContain("attempts: ");
    expect(found).toContain("; ");
  });
});
