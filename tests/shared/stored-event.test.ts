import { describe, expect, it } from "vitest";
import { readEnvelope } from "../../src/core/schemas/stored-event.ts";
import { probeEvent } from "../support/probe.ts";

const event = probeEvent({ number: 1, subject: 1, seq: 1 });

describe("readEnvelope", () => {
  it("answers the event a valid body is", () => {
    expect(readEnvelope(JSON.parse(JSON.stringify(event)))).toEqual({ ok: true, value: event });
  });

  it.each([
    ["a body that is not an object", "secret-value", ["(body): invalid_type"]],
    ["a missing field", { ...event, source: undefined }, ["source: invalid_type"]],
    [
      "a field of the wrong kind, named by its path",
      { ...event, subject: { ...event.subject, seq: "secret-value" } },
      ["subject.seq: invalid_type"],
    ],
    ["a rule a field breaks", { ...event, version: 0 }, ["version: too_small"]],
    [
      "several problems, in the order the schema reads them",
      { ...event, pos: 0, source: "" },
      ["pos: too_small", "source: too_small"],
    ],
  ])("names where %s went wrong, and never the value", (_name, body, problems) => {
    const read = readEnvelope(body);
    expect(read).toEqual({ ok: false, error: problems });
    expect(JSON.stringify(read)).not.toContain("secret-value");
  });
});
