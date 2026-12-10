import { describe, expect, it } from "vitest";
import { effectBodyText } from "../../src/core/events/effects.ts";

describe("effectBodyText", () => {
  it.each([
    [{ to: "ana@example.test", n: 2 }, '{"to":"ana@example.test","n":2}'],
    ["text", '"text"'],
    [null, "null"],
    [[], "[]"],
  ])("is the JSON text of %j", (body, text) => {
    expect(effectBodyText(body)).toBe(text);
  });

  it.each([undefined, () => 1, Symbol("body")])(
    "throws a TypeError that names the rule for a body with no JSON form, %s",
    (body) => {
      expect(() => effectBodyText(body)).toThrow(
        new TypeError("An effect body must be a value JSON can hold."),
      );
    },
  );

  it("lets the error of JSON.stringify through for a body that holds itself", () => {
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;

    expect(() => effectBodyText(cycle)).toThrow(TypeError);
  });
});
