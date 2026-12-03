import { applyEdits, modify } from "jsonc-parser";
import { describe, expect, it } from "vitest";
import type { Subscription } from "../src/core/delivery.ts";
import { readWorkerConfig } from "../src/lib/worker-ids.ts";
import { type ContractAnswer, type Io, main } from "../src/ops/bindings.ts";
import { fixtureConfig } from "./support/fixture-config.ts";

const created = "example.item.created";
const changed = "example.item.changed";

const entry = (
  subscriber: string,
  types: readonly string[] = [created],
  binding = `TO_${subscriber.toUpperCase()}`,
): Subscription => ({ subscriber, types, transport: "queue", binding });

/** The template's `wrangler.jsonc` with `producers` as its queue producer bindings. */
const wranglerWith = (producers: readonly { binding: string; queue: string }[]): string =>
  producers.length === 0
    ? fixtureConfig
    : applyEdits(fixtureConfig, modify(fixtureConfig, ["queues"], { producers }, {}));

const toCalendar = { binding: "TO_CALENDAR", queue: "example-service-to-calendar" };

const subscriptionsWith = (...entries: Subscription[]): string =>
  JSON.stringify({ subscriptions: entries, reads: [] }, null, 2);

const registryOf = (...services: { name: string; urls: Record<string, string> }[]): string =>
  JSON.stringify({ services });

const calendar = {
  name: "calendar",
  urls: { production: "https://calendar.example.com", dev: "https://dev.calendar.example.com" },
};
const ledger = { name: "ledger", urls: { production: "https://ledger.example.com" } };

/** What `service` answers to `GET /contract` when it reads `reads`: a body that says it is `service`. */
const contractFrom = (
  service: string,
  ...reads: { publisher?: string; type: string; version?: number }[]
) => ({
  status: 200,
  body: JSON.stringify({
    service,
    version: "1.0.0",
    events: [],
    reads: reads.map(({ publisher = "example-service", type, version = 1 }) => ({
      publisher,
      type,
      version,
    })),
  }),
});

/** What `calendar`, the service most of these tests register, answers. */
const contractOf = (...reads: { publisher?: string; type: string; version?: number }[]) =>
  contractFrom("calendar", ...reads);

/** A 2xx answer with `body` as its text. */
const answerOf = (body: object) => ({ status: 200, body: JSON.stringify(body) });

const calendarReadsCreated = {
  "https://calendar.example.com/contract": contractOf({ type: created }),
};

interface Setup {
  /** The files of the service by name, relative to the folder the command runs in. */
  readonly files?: Record<string, string>;
  readonly env?: Record<string, string | undefined>;
  readonly registry?: string | Error;
  /** What each contract URL answers. A missing URL cannot be reached. */
  readonly contracts?: Record<string, ContractAnswer | Error>;
  readonly argv?: readonly string[];
  /** The event types this service publishes. */
  readonly published?: readonly string[];
}

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  /** The contract URLs asked, with the key sent to each. */
  readonly asked: readonly { url: string; key: string }[];
  /** The files written, by absolute path. */
  readonly written: Readonly<Record<string, string>>;
  /** Whether the registry was fetched. */
  readonly registryRead: boolean;
}

const key = { CONTRACT_READ_KEY: "secret-key" };

const defaultFiles = {
  "wrangler.jsonc": wranglerWith([toCalendar]),
  "subscriptions.json": subscriptionsWith(entry("calendar")),
};

const run = async ({
  files = defaultFiles,
  env = key,
  registry = registryOf(calendar),
  contracts = calendarReadsCreated,
  argv = ["check"],
  published = [created, changed],
}: Setup = {}): Promise<Run> => {
  const out: string[] = [];
  const err: string[] = [];
  const asked: { url: string; key: string }[] = [];
  const written: Record<string, string> = {};
  let registryRead = false;
  const io: Io = {
    cwd: "/work",
    read: (path) => {
      const text = files[path.replace(/^\/work\//u, "")];
      if (text === undefined) {
        throw new Error(`ENOENT: no such file, open '${path}'`);
      }
      return text;
    },
    write: (path, text) => {
      written[path] = text;
    },
    env,
    published,
    registry: () => {
      registryRead = true;
      if (registry instanceof Error) {
        throw registry;
      }
      return registry;
    },
    contract: (url, bearer) => {
      asked.push({ url, key: bearer });
      const answer = contracts[url];
      if (answer === undefined) {
        return Promise.reject(new Error("connect ECONNREFUSED"));
      }
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
  };
  const code = await main(argv, io);
  return { code, out: out.join(""), err: err.join(""), asked, written, registryRead };
};

describe("bindings usage", () => {
  it("prints its usage and exits 0 for --help, without touching a file or the registry", async () => {
    const result = await run({ argv: ["--help"], files: {} });
    expect(result).toMatchObject({ code: 0, err: "", asked: [], registryRead: false });
    expect(result.out).toContain("Usage: service-kit bindings check|generate");
  });

  it.each([
    ["no command", []],
    ["an unknown command", ["verify"]],
    ["two commands", ["check", "generate"]],
    ["an unknown stage", ["check", "--stage", "staging"]],
    ["an unknown flag", ["check", "--force"]],
  ])("exits 2 with the usage for %s, and reads nothing", async (_label, argv) => {
    const result = await run({ argv, files: {} });
    expect(result).toMatchObject({ code: 2, out: "", asked: [], registryRead: false });
    expect(result.err).toContain("Usage: service-kit bindings check|generate");
  });

  it("says what to do when it has no command", async () => {
    expect((await run({ argv: [] })).err).toContain("Say what to do: check or generate.");
  });

  it("names the stages when it is given another", async () => {
    expect((await run({ argv: ["check", "--stage", "staging"] })).err).toContain(
      "--stage is one of production, dev, not staging.",
    );
  });
});

describe("bindings check, without a key", () => {
  const noKey = { env: {} };

  it("skips, and says so, so make verify passes where no key exists", async () => {
    expect(await run(noKey)).toEqual({
      code: 0,
      out: "bindings: skipped, CONTRACT_READ_KEY is not set, so no contract was read\n",
      err: "",
      asked: [],
      written: {},
      registryRead: false,
    });
  });

  it("skips for a key that is empty", async () => {
    expect(await run({ env: { CONTRACT_READ_KEY: "" } })).toMatchObject({ code: 0, asked: [] });
  });

  it("fails with --require, and reads no contract", async () => {
    expect(await run({ ...noKey, argv: ["check", "--require"] })).toMatchObject({
      code: 1,
      out: "",
      err: "bindings: FAIL, CONTRACT_READ_KEY is not set, so no contract can be read\n",
      asked: [],
    });
  });

  it("fails for generate, which has nothing to write from without the contracts", async () => {
    expect(await run({ ...noKey, argv: ["generate"] })).toMatchObject({
      code: 1,
      err: "bindings: FAIL, CONTRACT_READ_KEY is not set, so no contract can be read\n",
      written: {},
    });
  });
});

describe("bindings check", () => {
  it("passes, and names the subscribers, when each has its binding and its entry", async () => {
    expect(await run()).toMatchObject({
      code: 0,
      out: "bindings: ok, calendar read this service and each has its producer binding\n",
      err: "",
    });
  });

  it("names every subscriber, in order, when more than one reads", async () => {
    expect(
      await run({
        registry: registryOf(calendar, ledger),
        files: {
          "wrangler.jsonc": wranglerWith([
            toCalendar,
            { binding: "TO_LEDGER", queue: "example-service-to-ledger" },
          ]),
          "subscriptions.json": subscriptionsWith(entry("calendar"), entry("ledger")),
        },
        contracts: {
          ...calendarReadsCreated,
          "https://ledger.example.com/contract": contractFrom("ledger", { type: created }),
        },
      }),
    ).toMatchObject({
      code: 0,
      out: "bindings: ok, calendar, ledger read this service and each has its producer binding\n",
    });
  });

  it("passes when no registered service reads this service and it has no binding", async () => {
    expect(
      await run({
        files: { "wrangler.jsonc": wranglerWith([]), "subscriptions.json": subscriptionsWith() },
        contracts: { "https://calendar.example.com/contract": contractOf() },
      }),
    ).toMatchObject({
      code: 0,
      out: "bindings: ok, no registered service reads this service and it has no producer binding\n",
    });
  });

  it("sends the key as the bearer key to the contract URL of each registered service, once", async () => {
    const result = await run({
      registry: registryOf(calendar, ledger),
      contracts: {
        ...calendarReadsCreated,
        "https://ledger.example.com/contract": contractFrom("ledger"),
      },
    });
    expect(result.asked).toEqual([
      { url: "https://calendar.example.com/contract", key: "secret-key" },
      { url: "https://ledger.example.com/contract", key: "secret-key" },
    ]);
  });

  it("asks the dev URL of each service for --stage dev", async () => {
    const result = await run({
      argv: ["check", "--stage", "dev"],
      contracts: { "https://dev.calendar.example.com/contract": contractOf({ type: created }) },
    });
    expect(result).toMatchObject({ code: 0 });
    expect(result.asked).toEqual([
      { url: "https://dev.calendar.example.com/contract", key: "secret-key" },
    ]);
  });

  it("does not ask for this service's own contract", async () => {
    const result = await run({
      registry: registryOf(calendar, {
        name: "example-service",
        urls: { production: "https://me.example.com" },
      }),
    });
    expect(result.asked.map(({ url }) => url)).toEqual(["https://calendar.example.com/contract"]);
  });

  it("skips a service with no URL for the stage, says so, and checks the rest", async () => {
    const result = await run({
      registry: registryOf(calendar, ledger),
      argv: ["check", "--stage", "dev"],
      contracts: { "https://dev.calendar.example.com/contract": contractOf({ type: created }) },
    });
    expect(result.out).toContain("bindings: SKIP ledger: no dev URL in services.json.\n");
    expect(result.code).toBe(0);
  });

  it("names a subscriber that reads this service and has no producer binding", async () => {
    const result = await run({
      files: {
        "wrangler.jsonc": wranglerWith([]),
        "subscriptions.json": subscriptionsWith(entry("calendar")),
      },
    });
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(
      "bindings: calendar reads example.item.created from this service, but there is no producer binding for calendar. Add the binding and redeploy.\n",
    );
    expect(result.err.endsWith("bindings: FAIL (2 problems)\n")).toBe(true);
  });

  it("names a producer binding for a subscriber that no longer reads this service", async () => {
    const result = await run({
      contracts: { "https://calendar.example.com/contract": contractOf() },
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      "bindings: Producer binding for calendar is extra; calendar no longer reads this service. Remove the binding and redeploy.\n",
    );
  });

  it("ignores a service that reads another service's events, or a type this one does not publish", async () => {
    const result = await run({
      files: { "wrangler.jsonc": wranglerWith([]), "subscriptions.json": subscriptionsWith() },
      contracts: {
        "https://calendar.example.com/contract": contractOf(
          { publisher: "ledger", type: created },
          { type: "example.item.deleted" },
        ),
      },
    });
    expect(result).toMatchObject({ code: 0 });
  });

  it("reports a missing binding and a missing entry as two problems, and counts them", async () => {
    const result = await run({
      files: { "wrangler.jsonc": wranglerWith([]), "subscriptions.json": subscriptionsWith() },
    });
    expect(result.err.split("\n")).toEqual([
      "bindings: calendar reads example.item.created from this service, but there is no producer binding for calendar. Add the binding and redeploy.",
      "bindings: calendar reads example.item.created from this service, but subscriptions.json has no entry for calendar. Run make bindings.",
      "bindings: FAIL (2 problems)",
      "",
    ]);
  });
});

describe("bindings check, when a contract cannot be read", () => {
  const cannot =
    "bindings: Cannot read the contract of calendar at https://calendar.example.com/contract: ";

  it.each([
    ["it answers an error", { status: 503, body: "" }, "HTTP 503."],
    ["it answers not found", { status: 404, body: "{}" }, "HTTP 404."],
    ["it answers a redirect", { status: 302, body: "" }, "HTTP 302."],
    ["its body is not JSON", { status: 200, body: "<html>" }, "the body is not JSON."],
    ["it does not say what it reads", { status: 200, body: "{}" }, "the body is not a contract ("],
    ["it times out", new Error("timeout after 10 s"), "Error: timeout after 10 s."],
  ])("names the service and the URL when %s", async (_label, answer, reason) => {
    const result = await run({ contracts: { "https://calendar.example.com/contract": answer } });
    expect(result.code).toBe(1);
    expect(result.err).toContain(`${cannot}${reason}`);
  });

  it.each([
    ["199, which is below any success", 199],
    ["300, which is above any success", 300],
  ])(
    "reads an answer of %s as a failure, though its body is a contract",
    async (_label, status) => {
      const answer = { ...contractOf({ type: created }), status };
      const result = await run({ contracts: { "https://calendar.example.com/contract": answer } });
      expect(result.code).toBe(1);
      expect(result.err).toContain(`${cannot}HTTP ${String(status)}.`);
    },
  );

  it.each([200, 204, 299])("reads an answer of %i as a success", async (status) => {
    const answer = { ...contractOf({ type: created }), status };
    const result = await run({ contracts: { "https://calendar.example.com/contract": answer } });
    expect(result.code, result.err).toBe(0);
  });

  it("names the service when the connection is refused", async () => {
    const result = await run({ contracts: {} });
    expect(result.err).toContain(`${cannot}Error: connect ECONNREFUSED.`);
  });

  it("reports only the unreadable contracts, because the rest cannot be judged without them", async () => {
    const result = await run({
      registry: registryOf(calendar, ledger),
      files: { "wrangler.jsonc": wranglerWith([]), "subscriptions.json": subscriptionsWith() },
      contracts: {
        ...calendarReadsCreated,
        "https://ledger.example.com/contract": { status: 500, body: "" },
      },
    });
    expect(result.err).toBe(
      "bindings: Cannot read the contract of ledger at https://ledger.example.com/contract: HTTP 500.\nbindings: FAIL (1 problem)\n",
    );
  });

  it("reports every unreadable contract in one run, in the order of the registry", async () => {
    const result = await run({
      registry: registryOf(calendar, ledger),
      contracts: {
        "https://calendar.example.com/contract": { status: 500, body: "" },
        "https://ledger.example.com/contract": { status: 502, body: "" },
      },
    });
    expect(result.err.split("\n")).toEqual([
      "bindings: Cannot read the contract of calendar at https://calendar.example.com/contract: HTTP 500.",
      "bindings: Cannot read the contract of ledger at https://ledger.example.com/contract: HTTP 502.",
      "bindings: FAIL (2 problems)",
      "",
    ]);
  });

  it("never prints the key", async () => {
    const result = await run({
      contracts: { "https://calendar.example.com/contract": { status: 401, body: "secret-key" } },
    });
    expect(result.err + result.out).not.toContain("secret-key");
  });
});

describe("bindings, when a body does not say it is the service asked", () => {
  const url = "https://calendar.example.com/contract";
  const reads = [{ publisher: "example-service", type: created, version: 1 }];
  const bare = {
    "wrangler.jsonc": wranglerWith([]),
    "subscriptions.json": subscriptionsWith(),
  };
  const refusal = (why: string) =>
    `bindings: Cannot read the contract of calendar at ${url}: the body is not a contract (service: ${why}).\n`;

  const mislabelled = [
    ["no service", { events: [], reads }, "Invalid input: expected string, received undefined"],
    [
      "a service that is not text",
      { service: 7, events: [], reads },
      "Invalid input: expected string, received number",
    ],
    ["another service's name", { service: "ledger", events: [], reads }, "it says it is ledger"],
    [
      "the name in another case",
      { service: "Calendar", events: [], reads },
      "it says it is Calendar",
    ],
  ] as const;

  it.each(mislabelled)(
    "check fails for a body with %s, though it reads this service",
    async (_label, body, why) => {
      const result = await run({ contracts: { [url]: answerOf(body) } });
      expect(result).toMatchObject({
        code: 1,
        out: "",
        err: `${refusal(why)}bindings: FAIL (1 problem)\n`,
      });
    },
  );

  it.each(mislabelled)("generate writes nothing for a body with %s", async (_label, body, why) => {
    const result = await run({
      files: bare,
      argv: ["generate"],
      contracts: { [url]: answerOf(body) },
    });
    expect(result).toMatchObject({
      code: 1,
      out: "",
      err: `${refusal(why)}bindings: FAIL (1 problem)\n`,
      written: {},
    });
  });

  const extra = {
    service: "calendar",
    version: "9.9.9",
    newField: { anything: true },
    api: {},
    subscriptions: [],
    events: [
      { type: "calendar.created", owner: "a team", versions: [{ version: 1, deprecated: false }] },
    ],
    reads: [{ ...reads[0], since: "2026-11" }],
  };

  it("check passes for the right name with fields it does not read", async () => {
    expect(await run({ contracts: { [url]: answerOf(extra) } })).toMatchObject({
      code: 0,
      out: "bindings: ok, calendar read this service and each has its producer binding\n",
      err: "",
    });
  });

  it("generate writes the binding and the entry from the right name with fields it does not read", async () => {
    const result = await run({
      files: bare,
      argv: ["generate"],
      contracts: { [url]: answerOf(extra) },
    });
    expect(result.code, result.err).toBe(0);
    expect(Object.keys(result.written)).toEqual([
      "/work/wrangler.jsonc",
      "/work/subscriptions.json",
    ]);
    expect(subscriptionsWritten(result.written)).toEqual([entry("calendar")]);
  });
});

describe("bindings check, when it cannot read its own files or the registry", () => {
  it("names a wrangler.jsonc that is missing", async () => {
    const result = await run({ files: { "subscriptions.json": subscriptionsWith() } });
    expect(result.code).toBe(1);
    expect(result.err).toContain("bindings: wrangler.jsonc could not be read: ENOENT");
    expect(result.registryRead).toBe(false);
  });

  it("names a subscriptions.json that is missing", async () => {
    const result = await run({ files: { "wrangler.jsonc": wranglerWith([]) } });
    expect(result.err).toContain("bindings: subscriptions.json could not be read: ENOENT");
  });

  it("names a subscriptions.json that is invalid", async () => {
    const result = await run({
      files: { "wrangler.jsonc": wranglerWith([]), "subscriptions.json": "{}" },
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("bindings: subscriptions.json: subscriptions: ");
    expect(result.err).toContain("bindings: subscriptions.json: reads: ");
    expect(result.err).toContain("FAIL (2 problems)");
  });

  it("names a registry it cannot read, and asks no contract", async () => {
    const result = await run({ registry: new Error("gh: not logged in") });
    expect(result).toMatchObject({
      code: 1,
      err: "bindings: Cannot read services.json: Error: gh: not logged in\nbindings: FAIL (1 problem)\n",
      asked: [],
    });
  });

  it("names a registry that is not JSON", async () => {
    expect(await run({ registry: "not json" })).toMatchObject({
      code: 1,
      err: "bindings: services.json is not JSON.\nbindings: FAIL (1 problem)\n",
    });
  });

  it("names a registry that is not shaped as services.json is", async () => {
    const result = await run({ registry: JSON.stringify({ services: [{ name: "calendar" }] }) });
    expect(result.code).toBe(1);
    expect(result.err).toContain("bindings: services.json: services.0.urls");
  });
});

const producersWritten = (written: Readonly<Record<string, string>>) =>
  readWorkerConfig(written["/work/wrangler.jsonc"] ?? "").producers;

const subscriptionsWritten = (written: Readonly<Record<string, string>>): unknown => {
  const json: unknown = JSON.parse(written["/work/subscriptions.json"] ?? "{}");
  return typeof json === "object" && json !== null && "subscriptions" in json
    ? json.subscriptions
    : undefined;
};

describe("bindings generate", () => {
  const bare = {
    "wrangler.jsonc": wranglerWith([]),
    "subscriptions.json": subscriptionsWith(),
  };

  it("writes the producer binding and the entry of a subscriber that reads, and says what it wrote", async () => {
    const result = await run({ files: bare, argv: ["generate"] });
    expect(result).toMatchObject({
      code: 0,
      err: "",
      out: [
        "bindings: added producer binding TO_CALENDAR to example-service-to-calendar\n",
        "bindings: added subscription calendar (example.item.created)\n",
        "bindings: written. Redeploy this service, then each new subscriber backfills from GET /events.\n",
      ].join(""),
    });
    expect(Object.keys(result.written).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "/work/subscriptions.json",
      "/work/wrangler.jsonc",
    ]);
    expect(producersWritten(result.written)).toEqual([
      { binding: "TO_CALENDAR", queue: "example-service-to-calendar" },
    ]);
    expect(subscriptionsWritten(result.written)).toEqual([entry("calendar")]);
  });

  it("writes each subscriber's types as a list, in the order the contract names them, and says so", async () => {
    const result = await run({
      files: bare,
      argv: ["generate"],
      registry: registryOf(calendar, ledger),
      published: [created, changed, "example.item.deleted"],
      contracts: {
        "https://calendar.example.com/contract": contractOf({ type: created }, { type: changed }),
        "https://ledger.example.com/contract": contractFrom("ledger", { type: created }),
      },
    });
    expect(result.code, result.err).toBe(0);
    expect(result.out).toBe(
      [
        "bindings: added producer binding TO_CALENDAR to example-service-to-calendar\n",
        "bindings: added producer binding TO_LEDGER to example-service-to-ledger\n",
        "bindings: added subscription calendar (example.item.created, example.item.changed)\n",
        "bindings: added subscription ledger (example.item.created)\n",
        "bindings: written. Redeploy this service, then each new subscriber backfills from GET /events.\n",
      ].join(""),
    );
  });

  it("says each type it added to an entry, when it adds more than one", async () => {
    const result = await run({
      argv: ["generate"],
      published: [created, changed, "example.item.deleted"],
      contracts: {
        "https://calendar.example.com/contract": contractOf(
          { type: created },
          { type: changed },
          { type: "example.item.deleted" },
        ),
      },
    });
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain(
      "bindings: added example.item.changed, example.item.deleted to the subscription of calendar\n",
    );
  });

  it("writes nothing when a subscriber's name cannot make a binding the subscriptions file accepts", async () => {
    const odd = { name: "calendar.v2", urls: { production: "https://calendar-v2.example.com" } };
    const result = await run({
      files: bare,
      argv: ["generate"],
      registry: registryOf(odd),
      contracts: {
        "https://calendar-v2.example.com/contract": contractFrom("calendar.v2", { type: created }),
      },
    });
    expect(result.code).toBe(1);
    expect(result.written).toEqual({});
    expect(result.out).toBe("");
    expect(result.err.split("\n").at(-2)).toBe("bindings: FAIL (2 problems)");
    expect(result.err).toContain("subscriptions.0.subscriber: Invalid string");
    expect(result.err).toContain("subscriptions.0.binding: Invalid string");
  });

  it("writes into the folder --root names", async () => {
    const result = await run({ files: { ...bare }, argv: ["generate", "--root", "/work"] });
    expect(Object.keys(result.written)).toContain("/work/wrangler.jsonc");
  });

  it("writes the types an entry lacks, and says so", async () => {
    const result = await run({
      argv: ["generate"],
      contracts: {
        "https://calendar.example.com/contract": contractOf({ type: created }, { type: changed }),
      },
    });
    expect(result).toMatchObject({
      code: 0,
      out: [
        "bindings: added example.item.changed to the subscription of calendar\n",
        "bindings: written. Redeploy this service, then each new subscriber backfills from GET /events.\n",
      ].join(""),
    });
    expect(Object.keys(result.written)).toEqual(["/work/subscriptions.json"]);
    expect(subscriptionsWritten(result.written)).toEqual([entry("calendar", [created, changed])]);
  });

  it("writes only the file it changed", async () => {
    const result = await run({
      argv: ["generate"],
      files: {
        "wrangler.jsonc": wranglerWith([toCalendar]),
        "subscriptions.json": subscriptionsWith(),
      },
    });
    expect(Object.keys(result.written)).toEqual(["/work/subscriptions.json"]);
    expect(subscriptionsWritten(result.written)).toEqual([entry("calendar")]);
  });

  it("writes nothing, and says the files match, when they already do", async () => {
    expect(await run({ argv: ["generate"] })).toEqual({
      code: 0,
      out: "bindings: nothing to write, the files already match\n",
      err: "",
      asked: [{ url: "https://calendar.example.com/contract", key: "secret-key" }],
      written: {},
      registryRead: true,
    });
  });

  it("writes one entry for a subscriber that reads two types at different versions, and names no version in it", async () => {
    const result = await run({
      files: bare,
      argv: ["generate"],
      contracts: {
        "https://calendar.example.com/contract": contractOf(
          { type: created, version: 1 },
          { type: changed, version: 2 },
        ),
      },
    });
    expect(result.code, result.err).toBe(0);
    expect(subscriptionsWritten(result.written)).toEqual([entry("calendar", [created, changed])]);
    expect(result.written["/work/subscriptions.json"]).not.toContain("version");
  });

  it("keeps the reads of the service when it writes an entry", async () => {
    const reads = [{ publisher: "ledger", type: "ledger.entry.posted", version: 2 }];
    const result = await run({
      files: {
        "wrangler.jsonc": wranglerWith([]),
        "subscriptions.json": JSON.stringify({ subscriptions: [], reads }, null, 2),
      },
      argv: ["generate"],
    });
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.written["/work/subscriptions.json"] ?? "")).toEqual({
      subscriptions: [entry("calendar")],
      reads,
    });
  });

  it("writes nothing when a binding name is taken by another queue", async () => {
    const result = await run({
      files: {
        "wrangler.jsonc": wranglerWith([{ binding: "TO_CALENDAR", queue: "ledger-to-calendar" }]),
        "subscriptions.json": subscriptionsWith(),
      },
      argv: ["generate"],
    });
    expect(result.code).toBe(1);
    expect(result.written).toEqual({});
    expect(result.err).toContain("Binding TO_CALENDAR already sends to ledger-to-calendar");
  });

  it("writes nothing when the files it would write could not be read back by make verify", async () => {
    const old = { name: "old", urls: { production: "https://old.example.com" } };
    const result = await run({
      files: {
        "wrangler.jsonc": wranglerWith([
          { binding: "SHARED", queue: "example-service-to-calendar" },
        ]),
        "subscriptions.json": subscriptionsWith(entry("old", [created], "SHARED")),
      },
      registry: registryOf(calendar, old),
      contracts: {
        ...calendarReadsCreated,
        "https://old.example.com/contract": contractFrom("old", { type: created }),
      },
      argv: ["generate"],
    });
    expect(result.code).toBe(1);
    expect(result.written).toEqual({});
    expect(result.err).toContain("SHARED");
  });

  describe("when a subscriber no longer reads this service", () => {
    const gone = { name: "gone", urls: { production: "https://gone.example.com" } };
    const goneContract = "https://gone.example.com/contract";
    const toGone = { binding: "TO_GONE", queue: "example-service-to-gone" };
    const stillThere = {
      "wrangler.jsonc": wranglerWith([toCalendar, toGone]),
      "subscriptions.json": subscriptionsWith(entry("calendar"), entry("gone")),
    };
    const leaves = {
      files: stillThere,
      registry: registryOf(calendar, gone),
      contracts: { ...calendarReadsCreated, [goneContract]: contractFrom("gone") },
    };

    it("removes its producer binding and its entry, says so, and exits 0", async () => {
      const result = await run({ ...leaves, argv: ["generate"] });
      expect(result).toMatchObject({
        code: 0,
        err: "",
        out: [
          "bindings: removed producer binding TO_GONE of gone\n",
          "bindings: removed subscription gone\n",
          "bindings: written. Redeploy this service. What a subscriber that left is still owed stays pending and is logged on each relay run.\n",
        ].join(""),
      });
      expect(Object.keys(result.written).toSorted((a, b) => a.localeCompare(b, "en"))).toEqual([
        "/work/subscriptions.json",
        "/work/wrangler.jsonc",
      ]);
      expect(producersWritten(result.written)).toEqual([toCalendar]);
      expect(subscriptionsWritten(result.written)).toEqual([entry("calendar")]);
    });

    it("leaves check passing: the files it wrote are the files check accepts", async () => {
      const generated = await run({ ...leaves, argv: ["generate"] });
      const checked = await run({
        ...leaves,
        files: {
          "wrangler.jsonc": generated.written["/work/wrangler.jsonc"] ?? "",
          "subscriptions.json": generated.written["/work/subscriptions.json"] ?? "",
        },
      });
      expect(checked).toMatchObject({
        code: 0,
        err: "",
        out: "bindings: ok, calendar read this service and each has its producer binding\n",
      });
    });

    it("fails check, naming the extra binding and the extra entry, before it generates", async () => {
      const result = await run(leaves);
      expect(result.code).toBe(1);
      expect(result.err).toBe(
        [
          "bindings: Producer binding for gone is extra; gone no longer reads this service. Remove the binding and redeploy.",
          "bindings: subscriptions.json lists gone, which no longer reads this service. Remove the entry.",
          "bindings: FAIL (2 problems)",
          "",
        ].join("\n"),
      );
    });

    it("is idempotent: a second run writes nothing", async () => {
      const first = await run({ ...leaves, argv: ["generate"] });
      const second = await run({
        ...leaves,
        files: {
          "wrangler.jsonc": first.written["/work/wrangler.jsonc"] ?? "",
          "subscriptions.json": first.written["/work/subscriptions.json"] ?? "",
        },
        argv: ["generate"],
      });
      expect(second).toMatchObject({
        code: 0,
        written: {},
        out: "bindings: nothing to write, the files already match\n",
      });
    });

    it("removes the binding that has no entry, and the entry that has no binding", async () => {
      const result = await run({
        ...leaves,
        files: {
          "wrangler.jsonc": wranglerWith([toCalendar, toGone]),
          "subscriptions.json": subscriptionsWith(entry("calendar")),
        },
        argv: ["generate"],
      });
      expect(result.code, result.err).toBe(0);
      expect(Object.keys(result.written)).toEqual(["/work/wrangler.jsonc"]);
      expect(producersWritten(result.written)).toEqual([toCalendar]);
    });

    it("removes the last binding it holds, and the files still read", async () => {
      const result = await run({
        files: {
          "wrangler.jsonc": wranglerWith([toGone]),
          "subscriptions.json": subscriptionsWith(entry("gone")),
        },
        registry: registryOf(gone),
        contracts: { [goneContract]: contractFrom("gone") },
        argv: ["generate"],
      });
      expect(result.code, result.err).toBe(0);
      expect(producersWritten(result.written)).toEqual([]);
      expect(subscriptionsWritten(result.written)).toEqual([]);
    });

    it("removes the one that left and adds the one that joins, in one run", async () => {
      const result = await run({
        ...leaves,
        registry: registryOf(calendar, gone, ledger),
        contracts: {
          ...leaves.contracts,
          "https://ledger.example.com/contract": contractFrom("ledger", { type: created }),
        },
        argv: ["generate"],
      });
      expect(result.code, result.err).toBe(0);
      expect(result.out).toBe(
        [
          "bindings: added producer binding TO_LEDGER to example-service-to-ledger\n",
          "bindings: added subscription ledger (example.item.created)\n",
          "bindings: removed producer binding TO_GONE of gone\n",
          "bindings: removed subscription gone\n",
          "bindings: written. Redeploy this service, then each new subscriber backfills from GET /events. What a subscriber that left is still owed stays pending and is logged on each relay run.\n",
        ].join(""),
      );
      expect(producersWritten(result.written).map(({ binding }) => binding)).toEqual([
        "TO_CALENDAR",
        "TO_LEDGER",
      ]);
      expect(subscriptionsWritten(result.written)).toEqual([entry("calendar"), entry("ledger")]);
    });

    it("takes out the types of an entry that its subscriber reads no more, and says so", async () => {
      const result = await run({
        files: {
          "wrangler.jsonc": wranglerWith([toCalendar]),
          "subscriptions.json": subscriptionsWith(entry("calendar", [created, changed])),
        },
        argv: ["generate"],
      });
      expect(result).toMatchObject({
        code: 0,
        err: "",
        out: [
          "bindings: removed example.item.changed from the subscription of calendar\n",
          "bindings: written. Redeploy this service.\n",
        ].join(""),
      });
      expect(Object.keys(result.written)).toEqual(["/work/subscriptions.json"]);
      expect(subscriptionsWritten(result.written)).toEqual([entry("calendar", [created])]);
    });

    it("writes nothing when a service that is registered could not be asked, so a service that is down is not taken to have left", async () => {
      const result = await run({
        ...leaves,
        contracts: calendarReadsCreated,
        argv: ["generate"],
      });
      expect(result.code).toBe(1);
      expect(result.written).toEqual({});
      expect(result.err).toContain("gone");
    });

    it("keeps what a service has when the registry has no URL for it at this stage, and exits 1", async () => {
      const quiet = { name: "quiet", urls: { dev: "https://dev.quiet.example.com" } };
      const result = await run({
        files: {
          "wrangler.jsonc": wranglerWith([
            toCalendar,
            { binding: "TO_QUIET", queue: "example-service-to-quiet" },
          ]),
          "subscriptions.json": subscriptionsWith(entry("calendar"), entry("quiet")),
        },
        registry: registryOf(calendar, quiet),
        argv: ["generate"],
      });
      expect(result.code).toBe(1);
      expect(result.written).toEqual({});
      expect(result.out).toContain("bindings: SKIP quiet: no production URL in services.json.\n");
      expect(result.err).toContain("Producer binding for quiet is extra");
      expect(result.err).toContain("subscriptions.json lists quiet");
    });

    it("removes the one that left while another subscriber reads types at different versions", async () => {
      const result = await run({
        ...leaves,
        contracts: {
          "https://calendar.example.com/contract": contractOf(
            { type: created, version: 1 },
            { type: changed, version: 2 },
          ),
          [goneContract]: contractFrom("gone"),
        },
        files: {
          "wrangler.jsonc": wranglerWith([toGone]),
          "subscriptions.json": subscriptionsWith(entry("gone")),
        },
        argv: ["generate"],
      });
      expect(result.code, result.err).toBe(0);
      expect(subscriptionsWritten(result.written)).toEqual([entry("calendar", [created, changed])]);
      expect(producersWritten(result.written)).toEqual([toCalendar]);
    });

    it("leaves a binding that sends to a queue that is no subscriber's, names it, and exits 1", async () => {
      const foreign = { binding: "TO_LEDGER", queue: "ledger-to-calendar" };
      const result = await run({
        ...leaves,
        files: {
          "wrangler.jsonc": wranglerWith([toCalendar, toGone, foreign]),
          "subscriptions.json": subscriptionsWith(entry("calendar"), entry("gone")),
        },
        argv: ["generate"],
      });
      expect(result.code).toBe(1);
      expect(producersWritten(result.written)).toEqual([toCalendar, foreign]);
      expect(subscriptionsWritten(result.written)).toEqual([entry("calendar")]);
      expect(result.err).toBe(
        [
          "bindings: These are left for you, because the generator does not write them:",
          "bindings: Producer binding TO_LEDGER sends to ledger-to-calendar, which is not the queue of a subscriber (example-service-to-<subscriber>). Remove the binding and redeploy.",
          "bindings: FAIL (1 problem)",
          "",
        ].join("\n"),
      );
    });
  });

  it("leaves check passing: the files it wrote are the files check accepts", async () => {
    const generated = await run({ files: bare, argv: ["generate"] });
    const checked = await run({
      files: {
        "wrangler.jsonc": generated.written["/work/wrangler.jsonc"] ?? "",
        "subscriptions.json": generated.written["/work/subscriptions.json"] ?? "",
      },
    });
    expect(checked).toMatchObject({
      code: 0,
      out: "bindings: ok, calendar read this service and each has its producer binding\n",
    });
  });

  it("is idempotent: a second run writes nothing", async () => {
    const first = await run({ files: bare, argv: ["generate"] });
    const second = await run({
      files: {
        "wrangler.jsonc": first.written["/work/wrangler.jsonc"] ?? "",
        "subscriptions.json": first.written["/work/subscriptions.json"] ?? "",
      },
      argv: ["generate"],
    });
    expect(second).toMatchObject({
      code: 0,
      written: {},
      out: "bindings: nothing to write, the files already match\n",
    });
  });
});
