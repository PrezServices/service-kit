import { describe, expect, it } from "vitest";
import {
  contractUrl,
  parseContractBody,
  parseContractView,
  parseRegistry,
} from "../src/lib/registry.ts";

const service = (name: string, urls: Record<string, unknown>) => ({ name, urls });

/** A body of `ledger` whose only read is `entry`. */
const withRead = (entry: unknown) => ({ service: "ledger", events: [], reads: [entry] });

describe("parseRegistry", () => {
  it("reads each service's name and the URL it has for each stage, in file order", () => {
    const parsed = parseRegistry({
      services: [
        service("calendar", {
          production: "https://calendar.example.com",
          dev: "https://dev.example.com",
        }),
        service("ledger", { production: "https://ledger.example.com" }),
        service("labs", {}),
      ],
    });
    expect(parsed).toStrictEqual({
      ok: true,
      value: [
        {
          name: "calendar",
          urls: { production: "https://calendar.example.com", dev: "https://dev.example.com" },
        },
        { name: "ledger", urls: { production: "https://ledger.example.com" } },
        { name: "labs", urls: {} },
      ],
    });
  });

  it("ignores a field and a stage it does not read, which are other checks' to read", () => {
    const parsed = parseRegistry({
      version: 3,
      services: [
        {
          name: "calendar",
          owner: "andres",
          urls: { staging: "x", production: "https://a.example.com" },
        },
      ],
    });
    expect(parsed).toEqual({
      ok: true,
      value: [{ name: "calendar", urls: { production: "https://a.example.com" } }],
    });
  });

  it("is empty for a registry with no services", () => {
    expect(parseRegistry({ services: [] })).toEqual({ ok: true, value: [] });
  });

  it.each([
    ["not an object", "services", "services.json: the body: "],
    ["without a services list", {}, "services.json: services: "],
    ["a service with no name", { services: [service("", {})] }, "services.json: services.0.name: "],
    [
      "a service with no urls",
      { services: [{ name: "calendar" }] },
      "services.json: services.0.urls: ",
    ],
    [
      "a URL that is not one",
      { services: [service("calendar", { production: "calendar" })] },
      "services.json: services.0.urls.production: ",
    ],
  ])("names where it is wrong when the registry is %s", (_label, json, where) => {
    const parsed = parseRegistry(json);
    expect(parsed).toEqual({ ok: false, error: [expect.stringContaining(where)] });
  });

  it("names every place it is wrong in one line, each apart from the next", () => {
    expect(parseRegistry({ services: [service("", {}), service("", {})] })).toEqual({
      ok: false,
      error: [
        expect.stringMatching(
          /^services\.json: services\.0\.name: [^;]+; services\.1\.name: [^;]+$/u,
        ),
      ],
    });
  });

  it("refuses a service listed twice, once for each name, so its contract is not read as two", () => {
    expect(
      parseRegistry({
        services: [
          service("calendar", {}),
          service("ledger", {}),
          service("calendar", {}),
          service("calendar", {}),
        ],
      }),
    ).toEqual({ ok: false, error: ["services.json: calendar is listed more than once"] });
  });
});

describe("parseContractView", () => {
  const read = { publisher: "example-service", type: "example.item.created", version: 1 };
  const contract = {
    events: [{ type: "ledger.entry.posted", versions: [{ version: 3 }, { version: 1 }] }],
    reads: [read],
  };

  it("reads the versions of each type served and each read, in the order the contract has them", () => {
    expect(parseContractView(contract)).toEqual({
      ok: true,
      value: {
        events: [{ type: "ledger.entry.posted", versions: [{ version: 3 }, { version: 1 }] }],
        reads: [read],
      },
    });
  });

  it("ignores a field it does not read, at the top and inside an event, a version and a read", () => {
    expect(
      parseContractView({
        service: "ledger",
        version: "9.9.9",
        newField: { anything: true },
        events: [
          {
            type: "ledger.entry.posted",
            owner: "a team",
            versions: [{ version: 1, schema: { type: "object" }, deprecated: false }],
          },
        ],
        api: {},
        subscriptions: [],
        reads: [{ ...read, since: "2026-11" }],
      }),
    ).toEqual({
      ok: true,
      value: {
        events: [{ type: "ledger.entry.posted", versions: [{ version: 1 }] }],
        reads: [read],
      },
    });
  });

  it("reads a contract that serves and reads nothing, with none of the fields it does not read", () => {
    expect(parseContractView({ events: [], reads: [] })).toEqual({
      ok: true,
      value: { events: [], reads: [] },
    });
  });

  it.each([
    ["a body that is not an object", "contract", "the body: "],
    ["no events", { reads: [] }, "events: "],
    ["no reads", { events: [] }, "reads: "],
    ["events that are not a list", { events: {}, reads: [] }, "events: "],
    ["an event with no type", { events: [{ versions: [] }], reads: [] }, "events.0.type: "],
    [
      "an event with an empty type",
      { events: [{ type: "", versions: [] }], reads: [] },
      "events.0.type: ",
    ],
    ["an event with no versions", { events: [{ type: "t" }], reads: [] }, "events.0.versions: "],
    [
      "a version with no number",
      { events: [{ type: "t", versions: [{}] }], reads: [] },
      "events.0.versions.0.version: ",
    ],
    [
      "a version of 0",
      { events: [{ type: "t", versions: [{ version: 0 }] }], reads: [] },
      "events.0.versions.0.version: ",
    ],
    [
      "a read with no type",
      { events: [], reads: [{ publisher: "p", version: 1 }] },
      "reads.0.type: ",
    ],
  ])("refuses %s, naming where it is wrong", (_label, json, where) => {
    const parsed = parseContractView(json);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.error).toContain(where);
  });

  it("names every place it is wrong in one sentence, each apart from the next", () => {
    const parsed = parseContractView({ events: [{ versions: [] }], reads: "none" });
    expect(parsed.ok ? "" : parsed.error).toMatch(/^events\.0\.type: [^;]+; reads: [^;]+$/u);
  });
});

describe("parseContractBody", () => {
  const read = { publisher: "example-service", type: "example.item.created", version: 1 };
  const body = {
    service: "ledger",
    events: [{ type: "ledger.entry.posted", versions: [{ version: 3 }, { version: 1 }] }],
    reads: [read],
  };

  it("reads a body that says it is the service asked, the way a contract file is read", () => {
    expect(parseContractBody(body, "ledger")).toEqual({
      ok: true,
      value: {
        events: [{ type: "ledger.entry.posted", versions: [{ version: 3 }, { version: 1 }] }],
        reads: [read],
      },
    });
  });

  it("ignores a field it does not read, at the top and inside an event, a version and a read", () => {
    expect(
      parseContractBody(
        {
          ...body,
          version: "9.9.9",
          newField: { anything: true },
          events: [
            {
              type: "ledger.entry.posted",
              owner: "a team",
              versions: [{ version: 1, schema: { type: "object" }, deprecated: false }],
            },
          ],
          api: {},
          subscriptions: [],
          reads: [{ ...read, since: "2026-11" }],
        },
        "ledger",
      ),
    ).toEqual({
      ok: true,
      value: {
        events: [{ type: "ledger.entry.posted", versions: [{ version: 1 }] }],
        reads: [read],
      },
    });
  });

  it.each([
    ["no service", { events: [], reads: [] }, "service: "],
    ["a service that is not text", { service: 7, events: [], reads: [] }, "service: "],
    ["a service that is null", { service: null, events: [], reads: [] }, "service: "],
    ["a service with no name", { service: "", events: [], reads: [] }, "service: "],
    ["no events", { service: "ledger", reads: [] }, "events: "],
    ["no reads", { service: "ledger", events: [] }, "reads: "],
    ["reads that is not a list", { service: "ledger", events: [], reads: "x" }, "reads: "],
    ["a read with no publisher", withRead({ type: "t", version: 1 }), "reads.0.publisher: "],
    ["a read with an empty type", withRead({ ...read, type: "" }), "reads.0.type: "],
    ["a read of version 0", withRead({ ...read, version: 0 }), "reads.0.version: "],
    ["a read of a fractional version", withRead({ ...read, version: 1.5 }), "reads.0.version: "],
    ["a read of a version in text", withRead({ ...read, version: "1" }), "reads.0.version: "],
    ["a body that is not an object", "contract", "the body: "],
  ])("refuses %s, naming where it is wrong", (_label, json, where) => {
    const parsed = parseContractBody(json, "ledger");
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.error).toContain(where);
  });

  it.each([
    ["another service", "calendar"],
    ["the service with a different case", "Ledger"],
    ["the service with a space after it", "ledger "],
    ["the service under a longer name", "ledger-v2"],
  ])("refuses a body that says it is %s, saying who it says it is", (_label, says) => {
    expect(parseContractBody({ ...body, service: says }, "ledger")).toEqual({
      ok: false,
      error: `service: it says it is ${says}`,
    });
  });

  it("names every place it is wrong in one sentence, the service among them", () => {
    const parsed = parseContractBody({ events: [{ versions: [] }], reads: "none" }, "ledger");
    expect(parsed.ok ? "" : parsed.error).toMatch(
      /^events\.0\.type: [^;]+; reads: [^;]+; service: [^;]+$/u,
    );
  });
});

describe("contractUrl", () => {
  it.each([
    ["https://calendar.example.com", "https://calendar.example.com/contract"],
    ["https://calendar.example.com/", "https://calendar.example.com/contract"],
    ["https://calendar.example.com///", "https://calendar.example.com/contract"],
    ["https://example.com/calendar", "https://example.com/calendar/contract"],
    ["https://example.com/calendar/", "https://example.com/calendar/contract"],
  ])("serves the contract of %s at %s", (base, url) => {
    expect(contractUrl(base)).toBe(url);
  });
});
