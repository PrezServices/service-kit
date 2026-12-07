import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  deadLetterSuffix,
  isDeadLetterQueue,
  queueNameFor,
  subscriberOfQueue,
} from "../../src/core/events/queue-names.ts";

const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/u);
const subscriberName = name.filter((candidate) => !candidate.endsWith(deadLetterSuffix));

describe("queueNameFor", () => {
  it("is <publisher>-to-<subscriber>", () => {
    expect(queueNameFor("example-service", "calendar")).toBe("example-service-to-calendar");
  });
});

describe("isDeadLetterQueue", () => {
  it.each([
    ["example-service-to-calendar-dlq", true],
    ["example-service-to-calendar", false],
    ["-dlq", true],
    ["dlq", false],
    ["example-service-to-dlq-calendar", false],
  ])("says %s is a dead letter queue: %s", (queue, expected) => {
    expect(isDeadLetterQueue(queue)).toBe(expected);
  });
});

describe("subscriberOfQueue", () => {
  it.each([
    ["example-service", "example-service-to-calendar", "calendar"],
    ["example-service", "example-service-to-calendar-core", "calendar-core"],
    ["a", "a-to-b-to-c", "b-to-c"],
  ])("gives the subscriber of %s's queue %s: %s", (publisher, queue, subscriber) => {
    expect(subscriberOfQueue(publisher, queue)).toBe(subscriber);
  });

  it.each([
    ["a queue of another publisher", "example-service", "ledger-to-calendar"],
    [
      "a name that only starts like the publisher's",
      "example-service",
      "example-service-too-calendar",
    ],
    ["a queue with no subscriber", "example-service", "example-service-to-"],
    ["the publisher's name alone", "example-service", "example-service"],
    ["a dead letter queue", "example-service", "example-service-to-calendar-dlq"],
    [
      "a queue the publisher's name is in the middle of",
      "example-service",
      "x-example-service-to-calendar",
    ],
  ])("gives none for %s", (_label, publisher, queue) => {
    expect(subscriberOfQueue(publisher, queue)).toBeUndefined();
  });

  it("undoes queueNameFor for every publisher and every subscriber a subscription may name", () => {
    fc.assert(
      fc.property(name, subscriberName, (publisher, subscriber) => {
        expect(subscriberOfQueue(publisher, queueNameFor(publisher, subscriber))).toBe(subscriber);
      }),
    );
  });

  it("never takes a dead letter queue for a subscriber's queue", () => {
    fc.assert(
      fc.property(name, subscriberName, (publisher, subscriber) => {
        expect(
          subscriberOfQueue(publisher, `${queueNameFor(publisher, subscriber)}${deadLetterSuffix}`),
        ).toBeUndefined();
      }),
    );
  });
});
