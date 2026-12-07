import { assert, property, string } from "fast-check";
import { describe, expect, it } from "vitest";
import {
  claimSource,
  internalPrincipal,
  needsApiKey,
  type Principal,
  publicPrincipal,
  rateLimitKey,
} from "../../src/core/http/principal.ts";
import { UlidSchema } from "../../src/core/schemas/brands.ts";

const publicAt = (ip: string): Principal => ({ kind: "public", ip });

const internal = (caller: string, endUser?: string): Principal => ({
  kind: "internal",
  caller,
  endUser,
});

const headersOf = (entries: Readonly<Record<string, string>>): Headers => new Headers(entries);

describe("the principal of a request that arrives through the default fetch", () => {
  it.each([
    ["CF-Connecting-IP present", { "cf-connecting-ip": "198.51.100.9" }, "198.51.100.9"],
    ["CF-Connecting-IP absent", {}, "unknown"],
    ["CF-Connecting-IP empty", { "cf-connecting-ip": "" }, "unknown"],
    [
      "X-End-User forged next to the address",
      { "cf-connecting-ip": "198.51.100.9", "x-end-user": "someone-else" },
      "198.51.100.9",
    ],
    ["X-End-User forged with no address", { "x-end-user": "someone-else" }, "unknown"],
  ])("is public and named by its address when %s", (_label, headers, ip) => {
    expect(publicPrincipal(headersOf(headers))).toEqual({ kind: "public", ip });
  });

  it("depends on CF-Connecting-IP alone, whatever else the request carries", () => {
    assert(
      property(string(), string(), (address, forged) => {
        const withForgery = publicPrincipal(
          headersOf({ "cf-connecting-ip": address, "x-end-user": forged, "x-other": forged }),
        );
        const without = publicPrincipal(headersOf({ "cf-connecting-ip": address }));
        expect(withForgery).toEqual(without);
      }),
    );
  });
});

describe("the principal of a request that arrives through Internal", () => {
  it.each([
    ["a caller and an end user", { caller: "web-app" }, { "x-end-user": "u-1" }, "web-app", "u-1"],
    ["a caller and no end user", { caller: "web-app" }, {}, "web-app", undefined],
    ["no props and an end user", undefined, { "x-end-user": "u-1" }, "internal", "u-1"],
    ["no props and no end user", undefined, {}, "internal", undefined],
    ["props with no caller", {}, {}, "internal", undefined],
    ["an empty caller", { caller: "" }, {}, "internal", undefined],
    ["an empty end user", { caller: "web-app" }, { "x-end-user": "" }, "web-app", undefined],
  ])("holds the caller and the end user for %s", (_label, props, headers, caller, endUser) => {
    expect(internalPrincipal(headersOf(headers), props)).toEqual({
      kind: "internal",
      caller,
      endUser,
    });
  });

  it("does not read CF-Connecting-IP", () => {
    expect(
      internalPrincipal(headersOf({ "cf-connecting-ip": "198.51.100.9" }), { caller: "web-app" }),
    ).toEqual({ kind: "internal", caller: "web-app", endUser: undefined });
  });
});

describe("the rate-limit key, one row for each way a request arrives (requirement 7)", () => {
  it.each([
    ["default fetch", publicAt("198.51.100.9"), "198.51.100.9"],
    ["default fetch with no CF-Connecting-IP", publicAt("unknown"), "unknown"],
    ["Internal with X-End-User", internal("web-app", "u-1"), "u-1"],
    ["Internal without X-End-User, with props.caller", internal("web-app"), "web-app"],
    ["Internal without X-End-User and no props", internal("internal"), "internal"],
  ])("is the one the table names for %s", (_label, principal, key) => {
    expect(rateLimitKey(principal)).toBe(key);
  });

  it("is built from the headers of each entry exactly as the table says", () => {
    const forged = { "cf-connecting-ip": "198.51.100.9", "x-end-user": "u-1" };
    expect(rateLimitKey(publicPrincipal(headersOf(forged)))).toBe("198.51.100.9");
    expect(rateLimitKey(publicPrincipal(headersOf({ "x-end-user": "u-1" })))).toBe("unknown");
    expect(rateLimitKey(internalPrincipal(headersOf(forged), { caller: "web-app" }))).toBe("u-1");
    expect(rateLimitKey(internalPrincipal(headersOf({}), { caller: "web-app" }))).toBe("web-app");
    expect(rateLimitKey(internalPrincipal(headersOf({})))).toBe("internal");
  });

  it("is a string for every principal", () => {
    assert(
      property(string(), string(), (left, right) => {
        for (const principal of [publicAt(left), internal(left, right), internal(left)]) {
          expect(typeof rateLimitKey(principal)).toBe("string");
        }
      }),
    );
  });
});

describe("what an idempotency key is kept under", () => {
  const keyId = UlidSchema.parse("01JZ0000000000000000000001");
  const otherKeyId = UlidSchema.parse("01JZ0000000000000000000002");

  it.each([
    ["a public caller with an API key", publicAt("198.51.100.9"), keyId, `api:${keyId}`],
    ["the same key from another address", publicAt("198.51.100.10"), keyId, `api:${keyId}`],
    ["another API key", publicAt("198.51.100.9"), otherKeyId, `api:${otherKeyId}`],
    ["a public caller with no API key", publicAt("198.51.100.9"), undefined, "ip:198.51.100.9"],
    [
      "an internal caller and its end user",
      internal("web-app", "u-1"),
      undefined,
      'internal:["web-app","u-1"]',
    ],
    [
      "an internal caller with no end user",
      internal("web-app"),
      undefined,
      'internal:["web-app",null]',
    ],
    [
      "an internal caller, whatever API key is given",
      internal("web-app", "u-1"),
      keyId,
      'internal:["web-app","u-1"]',
    ],
  ])("is the one the table names for %s", (_label, principal, apiKeyId, source) => {
    expect(claimSource(principal, apiKeyId)).toBe(source);
  });

  it("tells two internal callers apart even when their names run into each other", () => {
    expect(claimSource(internal("a:b", "c"))).not.toBe(claimSource(internal("a", "b:c")));
  });
});

describe("who is asked for an API key", () => {
  it("is a public caller and no internal one", () => {
    expect(needsApiKey({ kind: "public", ip: "198.51.100.9" })).toBe(true);
    expect(needsApiKey({ kind: "internal", caller: "web-app", endUser: "u-1" })).toBe(false);
    expect(needsApiKey({ kind: "internal", caller: "internal", endUser: undefined })).toBe(false);
  });
});
