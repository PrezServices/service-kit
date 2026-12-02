import { describe, expect, it } from "vitest";
import { judge } from "../src/lib/smoke-check.ts";

const answered = (status: number): Response => new Response("", { status });

describe("the verdict on one smoke answer", () => {
  it("passes an answer with the status expected, and no failure", () => {
    expect(judge("GET /health", answered(200), "{}", 200)).toEqual({
      line: "PASS GET /health answered 200, expected 200",
      failure: undefined,
    });
  });

  it("fails an answer with another status, and reports the text it came with", () => {
    expect(judge("GET /health", answered(500), "boom", 200)).toEqual({
      line: "FAIL GET /health answered 500, expected 200",
      failure: "GET /health answered 500: boom",
    });
  });

  it("says a 404 is a route missing from the built worker, unless a 404 was expected", () => {
    expect(judge("GET /items", answered(404), "no", 200)).toEqual({
      line: "FAIL GET /items answered 404, missing from the built worker, expected 200",
      failure: "GET /items answered 404, missing from the built worker: no",
    });
    expect(judge("GET /items/x", answered(404), "{}", 404)).toEqual({
      line: "PASS GET /items/x answered 404, expected 404",
      failure: undefined,
    });
  });

  it("passes a body the check accepts, handing it the parsed JSON", () => {
    const seen: unknown[] = [];
    const verdict = judge("GET /health", answered(200), '{"status":"ok"}', 200, (body) => {
      seen.push(body);
      return true;
    });
    expect(verdict.failure).toBeUndefined();
    expect(seen).toEqual([{ status: "ok" }]);
  });

  it("fails a body the check refuses, and reports it", () => {
    expect(judge("GET /health", answered(200), '{"status":"no"}', 200, () => false)).toEqual({
      line: "PASS GET /health answered 200, expected 200",
      failure: 'GET /health answered a body the contract refuses: {"status":"no"}',
    });
  });

  it("does not read the body of an answer with the wrong status", () => {
    let read = false;
    const verdict = judge("GET /health", answered(500), "not json", 200, () => {
      read = true;
      return true;
    });
    expect(read).toBe(false);
    expect(verdict.failure).toBe("GET /health answered 500: not json");
  });
});
