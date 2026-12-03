import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { frontConfig } from "../src/lib/built-worker.ts";

const smokeDirectory = join(import.meta.dirname, "smoke");
const smokeConfig = readFileSync(join(smokeDirectory, "wrangler.jsonc"), "utf8");

const read = (text: string): unknown => JSON.parse(text);

describe("frontConfig", () => {
  it("is the smoke's own config but for each service name and the path of main", () => {
    expect(read(frontConfig(smokeConfig, smokeDirectory, "calendar"))).toEqual({
      $schema: "../../node_modules/wrangler/config-schema.json",
      name: "smoke-caller",
      main: resolve(smokeDirectory, "caller.ts"),
      compatibility_date: "2026-10-01",
      services: [
        {
          binding: "INTERNAL",
          service: "calendar",
          entrypoint: "Internal",
          props: { caller: "smoke" },
        },
        { binding: "PUBLIC", service: "calendar" },
      ],
    });
  });

  it("makes main absolute from the folder the config was read from, so it works from any folder", () => {
    const text = '{ "main": "../caller.ts", "services": [{ "binding": "A", "service": "x" }] }';
    expect(read(frontConfig(text, "/work/tests/smoke", "billing"))).toMatchObject({
      main: "/work/tests/caller.ts",
    });
    expect(read(frontConfig(text, "/elsewhere", "billing"))).toMatchObject({
      main: "/caller.ts",
    });
  });

  it("keeps an absolute main as it is", () => {
    const text = '{ "main": "/abs/caller.ts", "services": [] }';
    expect(read(frontConfig(text, "/work", "billing"))).toMatchObject({ main: "/abs/caller.ts" });
  });

  it("reads comments and trailing commas, as wrangler does", () => {
    const text = `{
  // the caller
  "main": "caller.ts",
  "services": [{ "binding": "A", "service": "example-service", }, ],
}`;
    expect(read(frontConfig(text, "/work", "billing"))).toEqual({
      main: "/work/caller.ts",
      services: [{ binding: "A", service: "billing" }],
    });
  });

  it("changes nothing about a service name that is already the one built", () => {
    const once = frontConfig(smokeConfig, smokeDirectory, "example-service");
    expect(frontConfig(once, smokeDirectory, "example-service")).toBe(once);
  });

  it.each([
    { says: "no main", text: '{ "services": [] }' },
    { says: "no services", text: '{ "main": "caller.ts" }' },
    { says: "a service binding without a service", text: '{ "main": "m.ts", "services": [{}] }' },
    { says: "text that is not JSON", text: "not json" },
  ])("refuses a config with $says", ({ text }) => {
    expect(() => frontConfig(text, "/work", "billing")).toThrow();
  });
});
