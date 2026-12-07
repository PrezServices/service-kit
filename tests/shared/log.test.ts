import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consoleSink,
  createLogger,
  errorFields,
  type Level,
  type Sink,
} from "../../src/core/shared/log/log.ts";
import { parseLine } from "../support/log.ts";

const requestId = "01JZ0000000000000000000001";

const capture = () => {
  const lines: { level: Level; line: string }[] = [];
  const sink: Sink = (level, line) => {
    lines.push({ level, line });
  };
  return { lines, log: createLogger(sink, requestId) };
};

describe("a log line", () => {
  it("is one JSON object with the level, the message, the request id and the fields", () => {
    const { lines, log } = capture();
    log.info("item created", { itemId: "abc", count: 2 });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.line).not.toContain("\n");
    expect(parseLine(lines[0]?.line ?? "")).toEqual({
      level: "info",
      msg: "item created",
      requestId,
      itemId: "abc",
      count: 2,
    });
  });

  it("puts level, msg and requestId first, in that order", () => {
    const { lines, log } = capture();
    log.warn("slow", { took: 5 });
    expect(Object.keys(parseLine(lines[0]?.line ?? ""))).toEqual([
      "level",
      "msg",
      "requestId",
      "took",
    ]);
  });

  it.each(["debug", "info", "warn", "error"] as const)("carries the level %s", (level) => {
    const { lines, log } = capture();
    log[level]("hello");
    expect(lines[0]?.level).toBe(level);
    expect(parseLine(lines[0]?.line ?? "")).toEqual({ level, msg: "hello", requestId });
  });

  it("cannot have level, msg or requestId replaced by a field", () => {
    const { lines, log } = capture();
    log.info("real", { level: "error", msg: "forged", requestId: "forged", other: 1 });
    expect(parseLine(lines[0]?.line ?? "")).toEqual({
      level: "info",
      msg: "real",
      requestId,
      other: 1,
    });
  });

  it("keeps the request id in every line of one logger", () => {
    const { lines, log } = capture();
    log.info("one");
    log.error("two", { a: 1 });
    expect(lines.map(({ line }) => parseLine(line)["requestId"])).toEqual([requestId, requestId]);
  });

  it("is still one JSON object, without the fields, when a field cannot be written", () => {
    const { lines, log } = capture();
    log.info("circular", {
      loop: (() => {
        const cycle: Record<string, unknown> = {};
        cycle["self"] = cycle;
        return cycle;
      })(),
    });
    log.info("big", { number: 10n });
    for (const { line } of lines) {
      expect(parseLine(line)).toMatchObject({
        level: "info",
        requestId,
        logError: "The fields of this entry cannot be written as JSON.",
      });
    }
    expect(lines).toHaveLength(2);
  });
});

describe("the fields of a caught error", () => {
  it("holds the name, the message and the stack of an Error", () => {
    const error = new TypeError("bad input");
    expect(errorFields(error)).toEqual({ error: "TypeError: bad input", stack: error.stack });
  });

  it("holds no stack when the Error has none", () => {
    const error = new Error("no stack");
    Reflect.deleteProperty(error, "stack");
    expect(errorFields(error)).toStrictEqual({ error: "Error: no stack" });
  });

  it.each([
    ["a string", "plain", "plain"],
    ["a number", 42, "42"],
    ["null", null, "null"],
  ])("holds %s as text", (_label, thrown, text) => {
    expect(errorFields(thrown)).toEqual({ error: text });
  });
});

describe("the console sink", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes each level to its own console method, the line unchanged", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    consoleSink("debug", "d");
    consoleSink("info", "i");
    consoleSink("warn", "w");
    consoleSink("error", "e");
    expect(debug).toHaveBeenCalledExactlyOnceWith("d");
    expect(log).toHaveBeenCalledExactlyOnceWith("i");
    expect(warn).toHaveBeenCalledExactlyOnceWith("w");
    expect(error).toHaveBeenCalledExactlyOnceWith("e");
  });
});
