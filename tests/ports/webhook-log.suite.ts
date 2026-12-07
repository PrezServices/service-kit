import { describe, expect, it } from "vitest";
import type { WebhookLog, WebhookLogEntry } from "../../src/core/http/webhooks.ts";
import { TimestampSchema, type Ulid, UlidSchema } from "../../src/core/schemas/brands.ts";
import { inOrder } from "../support/in-order.ts";

/** How a suite reaches an adapter of the log: the port, and a way to read back what it kept. */
export interface WebhookLogHarness {
  readonly log: WebhookLog;
  readonly readAll: () => Promise<readonly WebhookLogEntry[]>;
}

const idOf = (position: number): Ulid =>
  UlidSchema.parse(`01JW${position.toString().padStart(22, "0")}`);

const entry = (position: number, overrides: Partial<WebhookLogEntry> = {}): WebhookLogEntry => ({
  id: idOf(position),
  source: "example",
  receivedAt: TimestampSchema.parse("2026-11-27T12:00:00.000Z"),
  signatureOk: true,
  body: `{"id":"d${position}"}`,
  ...overrides,
});

const byId = (left: WebhookLogEntry, right: WebhookLogEntry): number =>
  left.id.localeCompare(right.id, "en");

/** What an adapter of `WebhookLog` has to do: keep every delivery it is given, signed or not. */
export const webhookLogSuite = (name: string, make: () => WebhookLogHarness): void => {
  describe(`WebhookLog: ${name}`, () => {
    it("holds nothing until a delivery is recorded", async () => {
      expect(await make().readAll()).toEqual([]);
    });

    it("keeps a signed delivery as it was recorded", async () => {
      const { log, readAll } = make();
      await log.record(entry(1));
      expect(await readAll()).toEqual([entry(1)]);
    });

    it("keeps a delivery whose signature did not hold, marked so", async () => {
      const { log, readAll } = make();
      await log.record(entry(1, { signatureOk: false }));
      expect(await readAll()).toEqual([entry(1, { signatureOk: false })]);
    });

    it("keeps the body exactly, whatever it holds", async () => {
      const { log, readAll } = make();
      const odd = entry(1, { body: ` {not json "quoted" \\ é 日本\n\t ` });
      const empty = entry(2, { body: "" });
      await log.record(odd);
      await log.record(empty);
      expect((await readAll()).toSorted(byId)).toEqual([odd, empty]);
    });

    it("keeps every delivery of one source, and each source apart", async () => {
      const { log, readAll } = make();
      const deliveries = [
        entry(1),
        entry(2),
        entry(3, { source: "other" }),
        entry(4, { signatureOk: false }),
      ];
      await inOrder(deliveries, (delivery) => log.record(delivery));
      expect((await readAll()).toSorted(byId)).toEqual(deliveries);
    });

    it("refuses a second delivery with an id it already holds, and keeps the first", async () => {
      const { log, readAll } = make();
      await log.record(entry(1));
      await expect(log.record(entry(1, { body: "other" }))).rejects.toThrow();
      expect(await readAll()).toEqual([entry(1)]);
    });
  });
};
