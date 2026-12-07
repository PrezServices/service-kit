import { describe, expect, it } from "vitest";
import { D1TimeoutError } from "../../src/core/adapters/d1/timeout.ts";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import type { Principal } from "../../src/core/http/principal.ts";
import { type App, serve } from "../../src/core/http/serve.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { createIds } from "../../src/core/shared/ids.ts";
import type { Level } from "../../src/core/shared/log/log.ts";
import { parseLine } from "../support/log.ts";

const ulid = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;

const setup = (app: App) => {
  const lines: { level: Level; entry: Record<string, unknown> }[] = [];
  const clock = createManualClock(TimestampSchema.parse("2026-11-27T12:00:00.000Z"));
  const deps = {
    app,
    ids: createIds(clock, (length) => crypto.getRandomValues(new Uint8Array(length))),
    sink: (level: Level, line: string) => {
      lines.push({ level, entry: parseLine(line) });
    },
  };
  return {
    lines,
    send: (request: Request, principal: Principal) => serve(deps, request, principal),
  };
};

const publicCaller: Principal = { kind: "public", ip: "198.51.100.9" };
const request = (path = "/health") => new Request(`http://example.test${path}`);

describe("serve", () => {
  it("hands the app the principal it was given and returns the app's answer", async () => {
    const seen: Principal[] = [];
    const { send } = setup({
      fetch: (_request, arrival) => {
        seen.push(arrival.principal);
        return new Response("hello", { status: 202 });
      },
    });
    const response = await send(request(), publicCaller);
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("hello");
    expect(seen).toEqual([publicCaller]);
  });

  it("logs that a request came and that it was answered, both with one ULID request id", async () => {
    const { lines, send } = setup({ fetch: () => new Response(null, { status: 201 }) });
    await send(new Request("http://example.test/items?x=1", { method: "POST" }), publicCaller);
    expect(lines.map(({ entry }) => entry["msg"])).toEqual([
      "request received",
      "request answered",
    ]);
    expect(lines[0]?.entry).toMatchObject({
      level: "info",
      method: "POST",
      path: "/items",
      via: "public",
    });
    expect(lines[1]?.entry).toMatchObject({ level: "info", status: 201 });
    const ids = lines.map(({ entry }) => entry["requestId"]);
    expect(ids[0]).toMatch(ulid);
    expect(ids[1]).toBe(ids[0]);
  });

  it("names the caller of an internal request in the line it logs, and never the end user", async () => {
    const { lines, send } = setup({ fetch: () => new Response(null) });
    await send(request(), { kind: "internal", caller: "web-app", endUser: "u-1" });
    expect(lines[0]?.entry).toMatchObject({ via: "internal", caller: "web-app" });
    expect(JSON.stringify(lines)).not.toContain("u-1");
  });

  it("gives each request its own request id, and the app's logger carries it", async () => {
    const fromApp: unknown[] = [];
    const { lines, send } = setup({
      fetch: (_request, { log }) => {
        log.info("inside the app");
        return new Response(null);
      },
    });
    await Promise.all([send(request(), publicCaller), send(request(), publicCaller)]);
    const inside = lines.filter(({ entry }) => entry["msg"] === "inside the app");
    fromApp.push(...inside.map(({ entry }) => entry["requestId"]));
    expect(new Set(fromApp).size).toBe(2);
    for (const id of fromApp) {
      expect(lines.filter(({ entry }) => entry["requestId"] === id)).toHaveLength(3);
    }
  });

  it("answers 500 and logs one error line with the request id when the app throws", async () => {
    const { lines, send } = setup({
      fetch: () => {
        throw new Error("the app broke");
      },
    });
    const response = await send(request(), publicCaller);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Internal Server Error");
    const failure = lines.find(({ level }) => level === "error");
    expect(failure?.entry).toMatchObject({
      msg: "request failed",
      error: "Error: the app broke",
    });
    expect(failure?.entry["requestId"]).toBe(lines[0]?.entry["requestId"]);
    expect(lines.some(({ entry }) => entry["msg"] === "request answered")).toBe(false);
  });

  it("answers 503 with no detail, and logs no statement, when a D1 call timed out", async () => {
    const { lines, send } = setup({
      fetch: () =>
        Promise.reject(
          new Error("Failed query: select * from items\nparams: Secret", {
            cause: new D1TimeoutError(5000),
          }),
        ),
    });
    const response = await send(request(), publicCaller);
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("Service Unavailable");
    expect(lines.at(-1)).toMatchObject({ level: "error", entry: { msg: "d1 timed out" } });
    expect(JSON.stringify(lines)).not.toContain("Failed query");
    expect(JSON.stringify(lines)).not.toContain("Secret");
  });

  it("answers 500 when the app's promise rejects", async () => {
    const { lines, send } = setup({ fetch: () => Promise.reject(new Error("later")) });
    expect((await send(request(), publicCaller)).status).toBe(500);
    expect(lines.at(-1)?.entry).toMatchObject({ msg: "request failed", error: "Error: later" });
  });
});
