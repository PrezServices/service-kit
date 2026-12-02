import { describe, expect, it } from "vitest";
import {
  type Outcome,
  type PublisherView,
  publisherGate,
  redactor,
  render,
  type Served,
  type SubscriberView,
  servedOf,
  subscriberGate,
} from "../src/gates/contracts.ts";
import type { ContractAnswer } from "../src/ops/bindings.ts";
import { registryRepository } from "./support/cli.ts";
import {
  changed,
  contractText,
  contractUrlOf,
  created,
  type Event,
  entry,
  ledgerRead,
  liveBody,
  published,
  type ReadOf,
  registryExactly,
  registryOf,
  run,
  self,
  service,
} from "./support/contracts-run.ts";

const lines = (...text: readonly string[]): string => text.map((line) => `${line}\n`).join("");

const served = (...events: readonly Event[]): Served =>
  new Map(events.map(({ type, versions }) => [type, versions]));

const messages = (outcomes: readonly Outcome[], result?: Outcome["result"]): string[] =>
  outcomes
    .filter((outcome) => result === undefined || outcome.result === result)
    .map((o) => o.message);

describe("servedOf", () => {
  it("lists the versions of each type, oldest first", () => {
    const events = [
      {
        type: "a",
        versions: [
          { version: 3, schema: {} },
          { version: 1, schema: {} },
        ],
      },
      { type: "b", versions: [{ version: 2, schema: {} }] },
    ];
    expect([...servedOf(events)]).toEqual([
      ["a", [1, 3]],
      ["b", [2]],
    ]);
  });

  it("leaves out a type that has no version, which is a type no longer served", () => {
    expect([...servedOf([{ type: "a", versions: [] }])]).toEqual([]);
  });
});

const views = (view: PublisherView | undefined): ReadonlyMap<string, PublisherView> =>
  view === undefined ? new Map() : new Map([["ledger", view]]);

describe("the subscriber gate, one row for each thing it says", () => {
  const read: ReadOf = ledgerRead;
  const serves = (...versions: number[]): PublisherView => ({
    kind: "serves",
    served: served({ type: read.type, versions }),
  });

  it.each([
    {
      row: "the publisher serves the type at that version",
      view: serves(1, 2),
      result: "pass",
      message: "contracts: ledger serves ledger.entry.posted v2",
    },
    {
      row: "the publisher serves the type at older versions only",
      view: serves(1),
      result: "fail",
      message:
        "ledger does not serve ledger.entry.posted v2 yet; it serves v1. Deploy ledger first.",
    },
    {
      row: "the publisher serves the type at other versions, listed oldest first",
      view: serves(1, 3),
      result: "fail",
      message:
        "ledger does not serve ledger.entry.posted v2 yet; it serves v1, v3. Deploy ledger first.",
    },
    {
      row: "the publisher does not publish the type",
      view: { kind: "serves", served: served({ type: "ledger.other", versions: [2] }) },
      result: "fail",
      message: "ledger does not publish ledger.entry.posted. Deploy ledger first.",
    },
    {
      row: "the publisher is not in the registry",
      view: undefined,
      result: "fail",
      message: "ledger is not in services.json in acme/registry. Add it there first.",
    },
    {
      row: "the contract of the publisher answered a status",
      view: { kind: "unread", where: contractUrlOf("ledger"), why: "HTTP 503" },
      result: "fail",
      message:
        "Cannot read the contract of ledger at https://ledger.example.com/contract: HTTP 503.",
    },
    {
      row: "the contract of the publisher timed out",
      view: { kind: "unread", where: contractUrlOf("ledger"), why: "timeout after 10 s" },
      result: "fail",
      message:
        "Cannot read the contract of ledger at https://ledger.example.com/contract: timeout after 10 s.",
    },
    {
      row: "the publisher has no URL for the stage",
      view: { kind: "no-url", stage: "dev" },
      result: "skip",
      message: "contracts: SKIP ledger: no dev URL in services.json.",
    },
    {
      row: "the publisher is not live and has no checkout",
      view: { kind: "no-checkout" },
      result: "skip",
      message: "contracts: SKIP ledger: no live contract and no checkout at ../ledger.",
    },
  ] satisfies {
    row: string;
    view: PublisherView | undefined;
    result: Outcome["result"];
    message: string;
  }[])("$row: $result", ({ view, result, message }) => {
    expect(subscriberGate([read], views(view), registryRepository)).toEqual([
      { result, message, service: result === "fail" ? "ledger" : undefined },
    ]);
  });

  it("names the publisher to deploy only on a failure, and no one on a pass or a skip", () => {
    const outcome = subscriberGate([read], views(serves(2)), registryRepository);
    expect(outcome.map(({ service: name }) => name)).toEqual([undefined]);
  });

  it("says each read once, in the order of the sentences, whatever order the reads came in", () => {
    const other: ReadOf = { publisher: "ledger", type: "ledger.entry.voided", version: 1 };
    const view: PublisherView = {
      kind: "serves",
      served: served({ type: read.type, versions: [2] }, { type: other.type, versions: [1] }),
    };
    const forward = messages(subscriberGate([read, other], views(view), registryRepository));
    expect(forward).toEqual([
      "contracts: ledger serves ledger.entry.posted v2",
      "contracts: ledger serves ledger.entry.voided v1",
    ]);
    expect(messages(subscriberGate([other, read, read], views(view), registryRepository))).toEqual(
      forward,
    );
  });

  it("finds nothing to check when this service reads nothing", () => {
    expect(subscriberGate([], new Map(), registryRepository)).toEqual([]);
  });
});

describe("the publisher gate, one row for each thing it says", () => {
  const calendarReadsCreated: SubscriberView = {
    kind: "reads",
    reads: [{ publisher: self, type: created, version: 1 }],
  };
  const bound = [{ binding: "TO_CALENDAR", queue: "example-service-to-calendar" }];
  const gate = (
    over: {
      served?: Served;
      calendar?: SubscriberView;
      producers?: typeof bound;
      subscriptions?: ReturnType<typeof entry>[];
    } = {},
  ): readonly Outcome[] =>
    publisherGate({
      self,
      served: over.served ?? served(...published),
      subscribers: new Map([["calendar", over.calendar ?? calendarReadsCreated]]),
      producers: over.producers ?? bound,
      subscriptions: over.subscriptions ?? [entry("calendar")],
    });

  it("passes a subscriber that reads a type and version still served, with its binding present", () => {
    expect(gate()).toEqual([
      {
        result: "pass",
        message: "contracts: calendar reads example.item.created v1, still served; binding present",
        service: undefined,
      },
    ]);
  });

  it("fails when the version a subscriber reads is no longer served", () => {
    expect(
      gate({ served: served({ type: created, versions: [2] }, { type: changed, versions: [1] }) }),
    ).toEqual([
      {
        result: "fail",
        message:
          "example.item.created v1 is still read by calendar. Keep it until calendar reads a newer version.",
        service: "calendar",
      },
    ]);
  });

  it("fails when the type a subscriber reads is no longer served, and does not call its binding extra", () => {
    expect(gate({ served: served({ type: changed, versions: [1] }) })).toEqual([
      {
        result: "fail",
        message:
          "example.item.created is still read by calendar. Keep it until calendar stops reading it.",
        service: "calendar",
      },
    ]);
  });

  it("fails for a subscriber that reads this service and has no producer binding, naming the binding and the entry", () => {
    expect(messages(gate({ producers: [], subscriptions: [] }))).toEqual([
      "calendar reads example.item.created from this service, but subscriptions.json has no entry for calendar. Run make bindings.",
      "calendar reads example.item.created from this service, but there is no producer binding for calendar. Add the binding and redeploy.",
    ]);
  });

  it("fails for a producer binding of a subscriber that no longer reads this service", () => {
    const stopped: SubscriberView = { kind: "reads", reads: [] };
    expect(messages(gate({ calendar: stopped }))).toEqual([
      "Producer binding for calendar is extra; calendar no longer reads this service. Remove the binding and redeploy.",
      "subscriptions.json lists calendar, which no longer reads this service. Remove the entry.",
    ]);
  });

  it("fails for a subscriber whose contract answered a status", () => {
    expect(
      gate({
        calendar: { kind: "unread", where: contractUrlOf("calendar"), why: "HTTP 500" },
      }),
    ).toEqual([
      {
        result: "fail",
        message:
          "Cannot read the contract of calendar at https://calendar.example.com/contract: HTTP 500.",
        service: "calendar",
      },
    ]);
  });

  it("fails for a subscriber whose contract timed out, and does not call its binding extra for want of reading it", () => {
    expect(
      messages(
        gate({
          calendar: { kind: "unread", where: contractUrlOf("calendar"), why: "timeout after 10 s" },
        }),
      ),
    ).toEqual([
      "Cannot read the contract of calendar at https://calendar.example.com/contract: timeout after 10 s.",
    ]);
  });

  it("skips a subscriber that has no URL for the stage, and does not call its binding extra", () => {
    expect(gate({ calendar: { kind: "no-url", stage: "production" } })).toEqual([
      {
        result: "skip",
        message: "contracts: SKIP calendar: no production URL in services.json.",
        service: undefined,
      },
    ]);
  });

  it("passes a subscriber that reads another service, and has no binding", () => {
    const elsewhere: SubscriberView = {
      kind: "reads",
      reads: [{ publisher: "ledger", type: "ledger.entry.posted", version: 2 }],
    };
    expect(gate({ calendar: elsewhere, producers: [], subscriptions: [] })).toEqual([]);
  });

  it("does not say a subscriber's binding is present because another subscriber has one", () => {
    const outcomes = gate({
      producers: [{ binding: "TO_LEDGER", queue: "example-service-to-ledger" }],
      subscriptions: [],
    });
    expect(messages(outcomes, "pass")).toEqual([]);
    expect(messages(outcomes, "fail")).toContain(
      "calendar reads example.item.created from this service, but there is no producer binding for calendar. Add the binding and redeploy.",
    );
  });

  it("calls the binding and the entry of a subscriber that reads another service, and only another, extra", () => {
    const elsewhere: SubscriberView = {
      kind: "reads",
      reads: [{ publisher: "ledger", type: "ledger.entry.posted", version: 2 }],
    };
    expect(messages(gate({ calendar: elsewhere }))).toEqual([
      "Producer binding for calendar is extra; calendar no longer reads this service. Remove the binding and redeploy.",
      "subscriptions.json lists calendar, which no longer reads this service. Remove the entry.",
    ]);
  });

  it("finds nothing when no service reads this one and nothing is bound", () => {
    expect(
      publisherGate({
        self,
        served: served(...published),
        subscribers: new Map(),
        producers: [],
        subscriptions: [],
      }),
    ).toEqual([]);
  });

  it("names a binding that sends to a queue no subscriber owns, with no subscriber to deploy", () => {
    const [outcome, ...rest] = gate({
      calendar: { kind: "reads", reads: [] },
      producers: [{ binding: "TO_ELSEWHERE", queue: "ledger-to-calendar" }],
      subscriptions: [],
    });
    expect(rest).toEqual([]);
    expect(outcome).toEqual({
      result: "fail",
      message:
        "Producer binding TO_ELSEWHERE sends to ledger-to-calendar, which is not the queue of a subscriber (example-service-to-<subscriber>). Remove the binding and redeploy.",
      service: undefined,
    });
  });

  it("names the other findings of the bindings check too, so no step of a deploy has to run it beside the gate", () => {
    expect(
      messages(
        gate({
          subscriptions: [entry("calendar", [changed])],
        }),
        "fail",
      ),
    ).toEqual([
      "subscriptions.json sends calendar no example.item.created, which it reads from this service. Run make bindings.",
    ]);
  });

  it("says a subscriber's problem once when the subscriber reads two types", () => {
    const reads: SubscriberView = {
      kind: "reads",
      reads: [
        { publisher: self, type: created, version: 1 },
        { publisher: self, type: changed, version: 1 },
      ],
    };
    const outcomes = gate({
      calendar: reads,
      served: served({ type: created, versions: [2] }, { type: changed, versions: [1] }),
      subscriptions: [entry("calendar", [created, changed])],
    });
    expect(messages(outcomes)).toEqual([
      "contracts: calendar reads example.item.changed v1, still served; binding present",
      "example.item.created v1 is still read by calendar. Keep it until calendar reads a newer version.",
    ]);
  });
});

const bad = (message: string, name?: string): Outcome => ({
  result: "fail",
  message,
  service: name,
});

describe("render", () => {
  const pass: Outcome = { result: "pass", message: "contracts: a serves t v1", service: undefined };
  const skip: Outcome = {
    result: "skip",
    message: "contracts: SKIP b: no dev URL in services.json.",
    service: undefined,
  };

  it("says each pass and skip, then how many there were, and exits 0, when nothing failed", () => {
    expect(render([pass, skip, pass], false)).toEqual({
      code: 0,
      stdout: [pass.message, skip.message, pass.message, "contracts: ok (2 passed, 1 skipped)"],
      stderr: [],
    });
  });

  it("says ok for no outcome at all", () => {
    expect(render([], false)).toEqual({
      code: 0,
      stdout: ["contracts: ok (0 passed, 0 skipped)"],
      stderr: [],
    });
  });

  it("puts each failure on its own line of stderr, then the count, and exits 1", () => {
    expect(render([pass, bad("one", "a"), bad("two", "b")], false)).toEqual({
      code: 1,
      stdout: [pass.message],
      stderr: ["one", "two", "contracts: FAIL (2 problems)"],
    });
  });

  it("counts one problem as one problem", () => {
    expect(render([bad("one")], false).stderr).toEqual(["one", "contracts: FAIL (1 problem)"]);
  });

  it("marks each failure as found after the deploy, and ends by naming the service to deploy", () => {
    expect(render([pass, bad("one", "ledger")], true)).toEqual({
      code: 1,
      stdout: [pass.message],
      stderr: [
        "After deploy: one",
        "contracts: FAIL (1 problem)",
        "Redeploy the previous version or deploy ledger.",
      ],
    });
  });

  it("names each service once, in the order of their names, when the failures name more than one", () => {
    expect(
      render([bad("x", "ledger"), bad("y", "calendar"), bad("z", "ledger")], true).stderr.at(-1),
    ).toBe("Redeploy the previous version or deploy calendar or ledger.");
  });

  it("ends by naming only the previous version when no failure names a service", () => {
    expect(render([bad("one")], true).stderr).toEqual([
      "After deploy: one",
      "contracts: FAIL (1 problem)",
      "Redeploy the previous version.",
    ]);
  });

  it("neither marks a failure nor says what to redeploy when it was not after a deploy", () => {
    const { stderr } = render([bad("one", "ledger")], false);
    expect(stderr.join("")).not.toContain("After deploy");
    expect(stderr.join("")).not.toContain("Redeploy");
  });
});

describe("redactor", () => {
  it("hides the key and the registry token wherever they turn up, the longer one first", () => {
    const hide = redactor({ CONTRACT_READ_KEY: "key-1", REGISTRY_TOKEN: "key-1-and-more" });
    expect(hide("a key-1 and key-1-and-more and key-1")).toBe(
      "a [redacted] and [redacted] and [redacted]",
    );
  });

  it("hides nothing when neither is set, or one is empty", () => {
    expect(redactor({})("plain")).toBe("plain");
    expect(redactor({ CONTRACT_READ_KEY: "", REGISTRY_TOKEN: "" })("plain")).toBe("plain");
  });
});

/** This service reads from ledger, and calendar reads from this service. */
const key = { CONTRACT_READ_KEY: "secret-key" };
const ledgerServes = (...versions: number[]): Event[] => [
  { type: "ledger.entry.posted", versions },
];
const ledgerLive = (...versions: number[]) => ({
  [contractUrlOf("ledger")]: liveBody("ledger", ledgerServes(...versions)),
});
const calendarReads = (version = 1) =>
  liveBody("calendar", [], [{ publisher: self, type: created, version }]);
const calendarLive = () => ({ [contractUrlOf("calendar")]: calendarReads() });

/** The same contract as `liveBody` answers, with a field the gates do not read at each level they do. */
const grownAnswer = (
  name: string,
  events: readonly Event[],
  reads: readonly ReadOf[] = [],
): ContractAnswer => ({
  status: 200,
  body: JSON.stringify({
    service: name,
    version: "v-live",
    newField: { anything: true },
    events: events.map(({ type, versions }) => ({
      type,
      owner: "a team",
      versions: versions.map((version) => ({
        version,
        schema: { type: "object" },
        deprecated: false,
      })),
    })),
    api: {},
    subscriptions: [],
    reads: reads.map((read) => ({ ...read, since: "2026-11" })),
  }),
});

const checkout = (...versions: number[]) => ({ ledger: contractText(ledgerServes(...versions)) });

describe("contracts check, the mode table", () => {
  describe("without CONTRACT_READ_KEY", () => {
    it("reads the publisher from its checkout, and skips the publisher gate", async () => {
      expect(await run({ env: {}, checkouts: checkout(2) })).toEqual({
        code: 0,
        out: lines(
          "contracts: ledger serves ledger.entry.posted v2",
          "contracts: SKIP publisher gate: no CONTRACT_READ_KEY.",
          "contracts: ok (1 passed, 1 skipped)",
        ),
        err: "",
        asked: [],
        registryRead: false,
        registriesRead: [],
      });
    });

    it("skips a publisher that has no checkout, and says where it looked", async () => {
      expect(await run({ env: {} })).toMatchObject({
        code: 0,
        out: lines(
          "contracts: SKIP ledger: no live contract and no checkout at ../ledger.",
          "contracts: SKIP publisher gate: no CONTRACT_READ_KEY.",
          "contracts: ok (0 passed, 2 skipped)",
        ),
        asked: [],
        registryRead: false,
      });
    });

    it("treats an empty key as no key", async () => {
      expect(await run({ env: { CONTRACT_READ_KEY: "" }, checkouts: checkout(2) })).toMatchObject({
        code: 0,
        registryRead: false,
        asked: [],
      });
    });

    it("fails when the checkout does not serve the version", async () => {
      expect(await run({ env: {}, checkouts: checkout(1) })).toMatchObject({
        code: 1,
        out: "contracts: SKIP publisher gate: no CONTRACT_READ_KEY.\n",
        err: lines(
          "ledger does not serve ledger.entry.posted v2 yet; it serves v1. Deploy ledger first.",
          "contracts: FAIL (1 problem)",
        ),
      });
    });

    it("fails when the checkout does not publish the type", async () => {
      const other = contractText([{ type: "ledger.other", versions: [2] }]);
      expect((await run({ env: {}, checkouts: { ledger: other } })).err).toContain(
        "ledger does not publish ledger.entry.posted. Deploy ledger first.",
      );
    });

    it("fails, naming the file, when the checkout's contract is not JSON", async () => {
      expect((await run({ env: {}, checkouts: { ledger: "{" } })).err).toContain(
        "Cannot read the contract of ledger at ../ledger/contract/generated/contract.json: the file is not JSON.",
      );
    });

    it("fails, naming the file, when the checkout's contract is not a contract", async () => {
      const { err } = await run({ env: {}, checkouts: { ledger: '{"events":[]}' } });
      expect(err).toContain(
        "Cannot read the contract of ledger at ../ledger/contract/generated/contract.json: the file is not a contract (",
      );
    });

    it("reads a checkout whose contract has fields it does not read, as it reads one without", async () => {
      const grown = JSON.stringify({
        newField: { anything: true },
        events: [
          {
            type: "ledger.entry.posted",
            owner: "a team",
            versions: [{ version: 2, schema: {}, deprecated: false }],
          },
        ],
        api: {},
        subscriptions: [],
        reads: [],
      });
      const plain = await run({ env: {}, checkouts: checkout(2) });
      const withExtras = await run({ env: {}, checkouts: { ledger: grown } });
      expect(plain.code).toBe(0);
      expect(withExtras).toEqual(plain);
    });

    it("fails, naming the file and why, when a checkout has no contract file", async () => {
      const result = await run({ env: {}, checkouts: { ledger: null } });
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        "Cannot read the contract of ledger at ../ledger/contract/generated/contract.json: ENOENT: no such file, open '/work/ledger/contract/generated/contract.json'.\n",
      );
    });

    it("fails when the checkout serves no version of the type, which is not a file it could not read", async () => {
      const result = await run({ env: {}, checkouts: { ledger: contractText([]) } });
      expect(result.err).toContain("ledger does not publish ledger.entry.posted.");
    });

    it("checks nothing of a publisher when this service reads nothing", async () => {
      expect(await run({ env: {}, reads: [] })).toMatchObject({
        code: 0,
        out: lines(
          "contracts: SKIP publisher gate: no CONTRACT_READ_KEY.",
          "contracts: ok (0 passed, 1 skipped)",
        ),
      });
    });
  });

  describe("with CONTRACT_READ_KEY", () => {
    it("reads the publisher live at its production URL with the key, and the other services for the publisher gate", async () => {
      const result = await run({
        env: key,
        registry: registryOf(service("ledger"), service("calendar")),
        contracts: { ...ledgerLive(2), [contractUrlOf("calendar")]: calendarReads() },
        subscribers: ["calendar"],
      });
      expect(result).toMatchObject({
        code: 0,
        out: lines(
          "contracts: ledger serves ledger.entry.posted v2",
          "contracts: calendar reads example.item.created v1, still served; binding present",
          "contracts: ok (2 passed, 0 skipped)",
        ),
        err: "",
        registryRead: true,
      });
      expect(result.asked.toSorted((a, b) => a.url.localeCompare(b.url))).toEqual([
        { url: contractUrlOf("calendar"), key: "secret-key" },
        { url: contractUrlOf("ledger"), key: "secret-key" },
      ]);
    });

    it("does not read the checkout of a publisher it reads live", async () => {
      const result = await run({
        env: key,
        registry: registryOf(service("ledger")),
        contracts: ledgerLive(2),
        checkouts: checkout(1),
      });
      expect(result.code).toBe(0);
    });

    it("does not ask this service for its own contract, which the registry lists too", async () => {
      const result = await run({
        env: key,
        registry: registryOf(service(self), service("ledger")),
        contracts: ledgerLive(2),
      });
      expect(result.asked.map(({ url }) => url)).toEqual([contractUrlOf("ledger")]);
      expect(result.code).toBe(0);
    });

    it("fails when the live publisher does not serve the version yet", async () => {
      expect(
        await run({ env: key, registry: registryOf(service("ledger")), contracts: ledgerLive(1) }),
      ).toMatchObject({
        code: 1,
        err: lines(
          "ledger does not serve ledger.entry.posted v2 yet; it serves v1. Deploy ledger first.",
          "contracts: FAIL (1 problem)",
        ),
      });
    });

    it("fails for a publisher the registry does not list, even when it has a checkout", async () => {
      expect(
        await run({
          env: key,
          registry: registryOf(service("calendar")),
          contracts: {
            [contractUrlOf("calendar")]: calendarReads(),
          },
          checkouts: checkout(2),
        }),
      ).toMatchObject({
        code: 1,
        err: expect.stringContaining(
          "ledger is not in services.json in acme/registry. Add it there first.\n",
        ) as unknown,
      });
    });

    it("skips a service that has no production URL", async () => {
      const result = await run({
        env: key,
        registry: registryOf(service("ledger", []), service("calendar")),
        contracts: { [contractUrlOf("calendar")]: calendarReads() },
        subscribers: ["calendar"],
      });
      expect(result.out).toContain("contracts: SKIP ledger: no production URL in services.json.\n");
      expect(result.code).toBe(0);
    });

    it("keeps the name of an error that ends in Error, which is only an Error to be told apart", async () => {
      const result = await run({
        env: key,
        registry: registryOf(service("ledger")),
        contracts: { [contractUrlOf("ledger")]: new TypeError("fetch failed") },
      });
      expect(result.err).toContain(
        "Cannot read the contract of ledger at https://ledger.example.com/contract: TypeError: fetch failed.\n",
      );
    });

    it("fails for a live service that cannot be reached, and says why", async () => {
      const result = await run({ env: key, registry: registryOf(service("ledger")) });
      expect(result).toMatchObject({
        code: 1,
        err: lines(
          "Cannot read the contract of ledger at https://ledger.example.com/contract: connect ECONNREFUSED.",
          "contracts: FAIL (1 problem)",
        ),
      });
    });

    it("falls back to the checkout and skips the publisher gate when the registry cannot be read, and says why", async () => {
      const result = await run({
        env: key,
        registry: new Error("gh: not logged in"),
        checkouts: checkout(2),
      });
      expect(result).toMatchObject({
        code: 0,
        out: lines(
          "contracts: ledger serves ledger.entry.posted v2",
          "contracts: SKIP publisher gate: Cannot read services.json: Error: gh: not logged in",
          "contracts: ok (1 passed, 1 skipped)",
        ),
        asked: [],
        registryRead: true,
      });
    });

    it("says every problem of the registry on the skip line, one space apart", async () => {
      const result = await run({
        env: key,
        registry: registryOf(
          service("ledger"),
          service("ledger"),
          service("calendar"),
          service("calendar"),
        ),
        checkouts: checkout(2),
      });
      expect(result.out).toContain(
        "contracts: SKIP publisher gate: services.json: ledger is listed more than once services.json: calendar is listed more than once\n",
      );
    });

    it("skips a publisher that has neither the registry nor a checkout", async () => {
      const result = await run({ env: key, registry: new Error("offline") });
      expect(result.out).toContain(
        "contracts: SKIP ledger: no live contract and no checkout at ../ledger.\n",
      );
      expect(result.code).toBe(0);
    });
  });
});

const liveRun = (over: Parameters<typeof run>[0] = {}) =>
  run({
    argv: ["live"],
    env: key,
    registry: registryOf(service("ledger"), service("calendar")),
    contracts: { ...ledgerLive(2), [contractUrlOf("calendar")]: calendarReads() },
    subscribers: ["calendar"],
    ...over,
  });

describe("contracts live, the mode table", () => {
  it("passes when both gates pass, reading every other registered service at its production URL", async () => {
    const result = await liveRun();
    expect(result).toMatchObject({
      code: 0,
      out: lines(
        "contracts: ledger serves ledger.entry.posted v2",
        "contracts: calendar reads example.item.created v1, still served; binding present",
        "contracts: ok (2 passed, 0 skipped)",
      ),
      err: "",
    });
    expect(result.asked).toHaveLength(2);
  });

  it("is the default stage when none is given, and production when it is", async () => {
    const result = await liveRun({ argv: ["live", "--stage", "production"] });
    expect(result.code).toBe(0);
  });

  it("never reads a checkout, so a checkout that disagrees changes nothing", async () => {
    expect(await liveRun({ checkouts: { ledger: contractText(ledgerServes(1)) } })).toMatchObject({
      code: 0,
    });
  });

  it("fails for a publisher that cannot be reached, where check would have read a checkout", async () => {
    const result = await liveRun({
      registry: registryOf(service("ledger"), service("calendar")),
      contracts: { [contractUrlOf("calendar")]: calendarReads() },
      checkouts: { ledger: contractText(ledgerServes(2)) },
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      "Cannot read the contract of ledger at https://ledger.example.com/contract: connect ECONNREFUSED.\n",
    );
  });

  it("fails for a subscriber that cannot be reached", async () => {
    const result = await liveRun({ contracts: ledgerLive(2) });
    expect(result.err).toContain(
      "Cannot read the contract of calendar at https://calendar.example.com/contract: connect ECONNREFUSED.\n",
    );
  });

  it.each([
    { why: "HTTP 401", answer: { status: 401, body: "{}" } },
    { why: "HTTP 404", answer: { status: 404, body: "" } },
    { why: "HTTP 503", answer: { status: 503, body: "busy" } },
    { why: "timeout after 10 s", answer: new Error("timeout after 10 s") },
    { why: "the body is not JSON", answer: { status: 200, body: "<html>" } },
  ])("fails for a publisher whose contract is unreadable: $why", async ({ why, answer }) => {
    const result = await liveRun({
      contracts: { ...ledgerLive(2), [contractUrlOf("ledger")]: answer },
    });
    expect(result.err).toContain(
      `Cannot read the contract of ledger at https://ledger.example.com/contract: ${why}.\n`,
    );
    expect(result.code).toBe(1);
  });

  it.each([199, 300, 404, 500])(
    "fails for a publisher that answers %i, even with a body that is a contract",
    async (status) => {
      const { body } = liveBody("ledger", ledgerServes(2));
      const result = await liveRun({
        contracts: {
          [contractUrlOf("calendar")]: calendarReads(),
          [contractUrlOf("ledger")]: { status, body },
        },
      });
      expect(result.err).toContain(
        `Cannot read the contract of ledger at https://ledger.example.com/contract: HTTP ${String(status)}.\n`,
      );
      expect(result.code).toBe(1);
    },
  );

  it.each([200, 204, 299])("reads the contract of a publisher that answers %i", async (status) => {
    const { body } = liveBody("ledger", ledgerServes(2));
    const result = await liveRun({
      contracts: {
        [contractUrlOf("calendar")]: calendarReads(),
        [contractUrlOf("ledger")]: { status, body },
      },
    });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
  });

  it("fails for a body that is not a contract, and says which part", async () => {
    const result = await liveRun({
      contracts: {
        ...ledgerLive(2),
        [contractUrlOf("ledger")]: { status: 200, body: '{"service":"ledger","events":[]}' },
      },
    });
    expect(result.err).toMatch(
      /Cannot read the contract of ledger at https:\/\/ledger\.example\.com\/contract: the body is not a contract \(reads: .*\)\./u,
    );
  });

  it.each([
    ["no events", { reads: [] }, "events: "],
    ["no reads", { events: [] }, "reads: "],
    ["events that are not a list", { events: "ledger.entry.posted", reads: [] }, "events: "],
    ["an event with no type", { events: [{ versions: [] }], reads: [] }, "events.0.type: "],
    ["an event with no versions", { events: [{ type: "t" }], reads: [] }, "events.0.versions: "],
    [
      "a version that is not a number",
      { events: [{ type: "t", versions: [{ version: "2" }] }], reads: [] },
      "events.0.versions.0.version: ",
    ],
    [
      "a read with no publisher",
      { events: [], reads: [{ type: created, version: 1 }] },
      "reads.0.publisher: ",
    ],
  ])(
    "fails for a body with %s, which a gate cannot read, naming where",
    async (_label, body, where) => {
      const result = await liveRun({
        contracts: {
          ...ledgerLive(2),
          [contractUrlOf("ledger")]: {
            status: 200,
            body: JSON.stringify({ service: "ledger", ...body }),
          },
        },
      });
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        `Cannot read the contract of ledger at https://ledger.example.com/contract: the body is not a contract (${where}`,
      );
      expect(result.err).not.toContain("service: ");
    },
  );

  describe("for a body that does not say it is the service asked", () => {
    /** What `service` is in a body: the field is left out for `"none"`, and otherwise holds `over.service`. */
    type Says = "none" | { readonly service: unknown };
    const answer = (
      over: Says,
      events: readonly object[],
      reads: readonly object[],
    ): ContractAnswer => ({
      status: 200,
      body: JSON.stringify({ ...(over === "none" ? {} : over), events, reads }),
    });
    const ledgerBody = (over: Says): ContractAnswer =>
      answer(
        over,
        ledgerServes(2).map(({ type, versions }) => ({
          type,
          versions: versions.map((version) => ({ version })),
        })),
        [],
      );
    const calendarBody = (over: Says): ContractAnswer =>
      answer(over, [], [{ publisher: self, type: created, version: 1 }]);

    const rows = [
      {
        row: "no service",
        says: "service: Invalid input: expected string, received undefined",
        over: "none",
      },
      {
        row: "a service that is not text",
        says: "service: Invalid input: expected string, received number",
        over: { service: 7 },
      },
      {
        row: "the name of another service",
        says: "service: it says it is carrier",
        over: { service: "carrier" },
      },
      {
        row: "the name of this service",
        says: `service: it says it is ${self}`,
        over: { service: self },
      },
    ] as const;

    it.each(rows)(
      "fails the subscriber gate for a publisher whose body has $row, and hides what it serves",
      async ({ says, over }) => {
        const result = await liveRun({
          contracts: { ...calendarLive(), [contractUrlOf("ledger")]: ledgerBody(over) },
        });
        expect(result.code).toBe(1);
        expect(result.err).toBe(
          `Cannot read the contract of ledger at https://ledger.example.com/contract: the body is not a contract (${says}).\n` +
            "contracts: FAIL (1 problem)\n",
        );
      },
    );

    it.each(rows)(
      "fails the publisher gate for a subscriber whose body has $row, and hides what it reads",
      async ({ says, over }) => {
        const result = await liveRun({
          contracts: { ...ledgerLive(2), [contractUrlOf("calendar")]: calendarBody(over) },
        });
        expect(result.code).toBe(1);
        expect(result.err).toBe(
          `Cannot read the contract of calendar at https://calendar.example.com/contract: the body is not a contract (${says}).\n` +
            "contracts: FAIL (1 problem)\n",
        );
      },
    );

    it("names the service to deploy, after a deploy, for a body that says it is another service", async () => {
      const result = await liveRun({
        argv: ["live", "--after-deploy"],
        contracts: {
          ...calendarLive(),
          [contractUrlOf("ledger")]: ledgerBody({ service: "calendar" }),
        },
      });
      expect(result.err).toBe(
        "After deploy: Cannot read the contract of ledger at https://ledger.example.com/contract: the body is not a contract (service: it says it is calendar).\n" +
          "contracts: FAIL (1 problem)\n" +
          "Redeploy the previous version or deploy ledger.\n",
      );
    });

    it("passes for the body that says it is the service asked", async () => {
      const result = await liveRun({
        contracts: {
          [contractUrlOf("ledger")]: ledgerBody({ service: "ledger" }),
          [contractUrlOf("calendar")]: calendarBody({ service: "calendar" }),
        },
      });
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
    });

    it("asks each service for its own name, whatever name the other says", async () => {
      const result = await liveRun({
        contracts: {
          [contractUrlOf("ledger")]: ledgerBody({ service: "calendar" }),
          [contractUrlOf("calendar")]: calendarBody({ service: "ledger" }),
        },
      });
      expect(result.err).toBe(
        "Cannot read the contract of ledger at https://ledger.example.com/contract: the body is not a contract (service: it says it is calendar).\n" +
          "Cannot read the contract of calendar at https://calendar.example.com/contract: the body is not a contract (service: it says it is ledger).\n" +
          "contracts: FAIL (2 problems)\n",
      );
    });

    it("does not look for a service in a contract file, which `make contract` writes without one", async () => {
      const result = await run({
        env: {},
        checkouts: { ledger: contractText(ledgerServes(2)) },
      });
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
    });
  });

  describe("for a body with fields it does not read, which a newer kit would add", () => {
    it.each([
      ["still served, which passes", published, 0],
      ["no longer served, which fails", [{ type: changed, versions: [1] }], 1],
    ])(
      "gives the verdict of the body without them when what calendar reads is %s",
      async (_label, events, code) => {
        const plain = await liveRun({ events });
        const withExtras = await liveRun({
          events,
          contracts: {
            [contractUrlOf("ledger")]: grownAnswer("ledger", ledgerServes(2)),
            [contractUrlOf("calendar")]: grownAnswer(
              "calendar",
              [],
              [{ publisher: self, type: created, version: 1 }],
            ),
          },
        });
        expect(plain.code).toBe(code);
        expect([withExtras.code, withExtras.out, withExtras.err]).toEqual([
          plain.code,
          plain.out,
          plain.err,
        ]);
      },
    );

    it("gives the verdict of the body without them when the publisher does not serve the version", async () => {
      const plain = await liveRun({ contracts: { ...ledgerLive(1), ...calendarLive() } });
      const withExtras = await liveRun({
        contracts: {
          [contractUrlOf("ledger")]: grownAnswer("ledger", ledgerServes(1)),
          ...calendarLive(),
        },
      });
      expect(plain.code).toBe(1);
      expect([withExtras.code, withExtras.out, withExtras.err]).toEqual([
        plain.code,
        plain.out,
        plain.err,
      ]);
    });
  });

  it("skips a service that has no URL for the stage, and passes the rest", async () => {
    const result = await liveRun({
      argv: ["live", "--stage", "dev"],
      registry: registryOf(service("ledger", ["production", "dev"]), service("calendar")),
      contracts: {
        "https://dev.ledger.example.com/contract": liveBody("ledger", ledgerServes(2)),
      },
    });
    expect(result).toMatchObject({
      code: 0,
      out: lines(
        "contracts: ledger serves ledger.entry.posted v2",
        "contracts: SKIP calendar: no dev URL in services.json.",
        "contracts: ok (1 passed, 1 skipped)",
      ),
    });
    expect(result.asked).toEqual([
      { url: "https://dev.ledger.example.com/contract", key: "secret-key" },
    ]);
  });

  it("fails when the registry cannot be read, which live has no checkout to go on without", async () => {
    const result = await liveRun({ registry: new Error("gh: not logged in") });
    expect(result).toMatchObject({
      code: 1,
      out: "",
      asked: [],
      err: "Cannot read services.json: Error: gh: not logged in\ncontracts: FAIL (1 problem)\n",
    });
  });

  it("fails for a registry that lists a service twice", async () => {
    const result = await liveRun({ registry: registryOf(service("ledger"), service("ledger")) });
    expect(result.err).toContain("services.json: ledger is listed more than once\n");
  });

  it("fails for a registry that is not JSON, and for one that is not a registry", async () => {
    expect((await liveRun({ registry: "{" })).err).toContain("services.json is not JSON.\n");
    expect((await liveRun({ registry: '{"services":3}' })).err).toContain(
      "services.json: services:",
    );
  });

  it("fails when the contract file of this service is empty, and says to make it", async () => {
    const result = await liveRun({ files: { "contract/generated/contract.json": "" } });
    expect(result.err).toContain(
      "Cannot read contract/generated/contract.json: the file is not JSON. Run make contract.\n",
    );
  });

  it("fails when this service has no contract file, and says why and to make it", async () => {
    const result = await liveRun({ without: ["contract/generated/contract.json"] });
    expect(result.err).toContain(
      "Cannot read contract/generated/contract.json: ENOENT: no such file, open '/work/example-service/contract/generated/contract.json'. Run make contract.\n",
    );
    expect(result.registryRead).toBe(false);
  });

  it("fails when this service's wrangler.jsonc cannot be read, before it reads anything else", async () => {
    const result = await liveRun({ files: { "wrangler.jsonc": "{" } });
    expect(result.code).toBe(1);
    expect(result.registryRead).toBe(false);
    expect(result.asked).toEqual([]);
  });

  it("fails for a failure that is the subscriber's and not this service's, naming the failure once", async () => {
    const result = await liveRun({ subscribers: [] });
    expect(result.err).toContain(
      "calendar reads example.item.created from this service, but there is no producer binding for calendar. Add the binding and redeploy.\n",
    );
  });
});

/** The two modes that read the registry: check with the key, which make verify has on CI, and live. */
const registryModes: readonly (readonly [string, readonly string[]])[] = [
  ["check, with the key", ["check"]],
  ["live", ["live"]],
];

describe.each(registryModes)("a service the registry does not list, in %s", (_mode, argv) => {
  const unlisted = () =>
    run({
      argv,
      env: key,
      registry: registryExactly(service("ledger"), service("calendar")),
      contracts: { ...ledgerLive(2), ...calendarLive() },
      subscribers: ["calendar"],
    });

  it("fails, saying to add it to services.json, and says nothing else", async () => {
    expect(await unlisted()).toMatchObject({
      code: 1,
      out: "",
      err: lines(
        "example-service is not in services.json in acme/registry. Add it there first.",
        "contracts: FAIL (1 problem)",
      ),
    });
  });

  it("does not read a contract, since nothing it would find is about a registered service", async () => {
    expect((await unlisted()).asked).toEqual([]);
  });

  it("fails the same when it reads nothing and nothing reads it", async () => {
    const result = await run({
      argv,
      env: key,
      registry: registryExactly(),
      reads: [],
    });
    expect(result).toMatchObject({
      code: 1,
      err: lines(
        "example-service is not in services.json in acme/registry. Add it there first.",
        "contracts: FAIL (1 problem)",
      ),
    });
  });

  it("does not call a binding extra, which would be the wrong reason", async () => {
    expect((await unlisted()).err).not.toContain("no longer reads this service");
  });

  it.each([
    ["with a URL for the stage", service(self)],
    ["with none, which is never read", service(self, [])],
  ])("passes once it is listed, %s", async (_label, listed) => {
    const result = await run({
      argv,
      env: key,
      registry: registryExactly(listed, service("ledger"), service("calendar")),
      contracts: { ...ledgerLive(2), ...calendarLive() },
      subscribers: ["calendar"],
    });
    expect(result).toMatchObject({ code: 0, err: "" });
  });
});

describe("a service the registry does not list, when the registry is not read", () => {
  it("passes in check with no key, which reads neither the registry nor the network", async () => {
    const result = await run({ env: {}, registry: registryExactly(), checkouts: checkout(2) });
    expect(result).toMatchObject({ code: 0, registryRead: false, asked: [] });
  });

  it("keeps the skip in check when the registry cannot be read", async () => {
    const result = await run({
      env: key,
      registry: new Error("gh: not logged in"),
      checkouts: checkout(2),
    });
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(result.out).toContain("contracts: SKIP publisher gate: Cannot read services.json");
  });
});

const ownModes = [
  ["check with no key", { argv: ["check"], env: {} }],
  ["check with the key", { argv: ["check"], env: key }],
  ["live", { argv: ["live"], env: key }],
] as const;

const selfRead = (version: number, type = created): ReadOf => ({ publisher: self, type, version });

describe.each(ownModes)("a service that reads its own events, in %s", (_mode, setup) => {
  const ownRun = (reads: readonly ReadOf[]) =>
    run({ ...setup, registry: registryOf(service("ledger")), contracts: ledgerLive(2), reads });

  it("passes for a type and version it serves, as for any publisher", async () => {
    const result = await ownRun([selfRead(1)]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`contracts: ${self} serves ${created} v1\n`);
  });

  it("fails for a version it does not serve, in the words it uses for any publisher", async () => {
    const result = await ownRun([selfRead(2)]);
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      `${self} does not serve ${created} v2 yet; it serves v1. Deploy ${self} first.\n`,
    );
  });

  it("fails for a type it does not publish", async () => {
    const result = await ownRun([selfRead(1, "example.item.deleted")]);
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      `${self} does not publish example.item.deleted. Deploy ${self} first.\n`,
    );
  });

  it("does not say it is missing from services.json, which lists it", async () => {
    const result = await ownRun([selfRead(1)]);
    expect(result.err).not.toContain("is not in services.json");
  });

  it("goes by its own contract file, and not by what a live read of itself would say", async () => {
    const result = await run({
      ...setup,
      registry: registryOf(service(self), service("ledger")),
      contracts: { ...ledgerLive(2), [contractUrlOf(self)]: liveBody(self, [], []) },
      reads: [selfRead(1)],
    });
    expect(result.asked.map(({ url }) => url)).not.toContain(contractUrlOf(self));
    expect(result.out).toContain(`contracts: ${self} serves ${created} v1\n`);
  });
});

const liveWithEnv = (env: Record<string, string | undefined>) =>
  run({ argv: ["live"], env, registry: registryOf(), reads: [] });

describe("contracts live, the secrets it needs", () => {
  const tokenMessage =
    "REGISTRY_TOKEN is not set, so services.json in acme/registry cannot be read. Add it as a repository secret: a fine-grained token with Contents read on acme/registry only.";
  const keyMessage =
    "CONTRACT_READ_KEY is not set, so no contract can be read. Add it as a repository secret with the value of the Worker secret; make rotate-contract-key writes both.";

  it("fails at once, naming REGISTRY_TOKEN, in GitHub Actions when it is not set, and reads nothing", async () => {
    expect(await liveWithEnv({ GITHUB_ACTIONS: "true", ...key })).toEqual({
      code: 1,
      out: "",
      err: lines(tokenMessage, "contracts: FAIL (1 problem)"),
      asked: [],
      registryRead: false,
      registriesRead: [],
    });
  });

  it("names the repository kit.config.ts gives, wherever it names the registry", async () => {
    const settings = { repository: "other-owner/other-registry", owner: "other-owner" };
    const ran = await run({ argv: ["live"], env: { GITHUB_ACTIONS: "true", ...key }, settings });
    expect(ran.err).toBe(
      lines(
        tokenMessage.replaceAll(registryRepository, settings.repository),
        "contracts: FAIL (1 problem)",
      ),
    );
    const read = await run({ argv: ["live"], env: key, settings, registry: registryOf() });
    expect(read.registriesRead).toEqual([settings.repository]);
  });

  it("fails, naming the cause, when kit.config.ts cannot be loaded, before it reads anything", async () => {
    const ran = await run({
      argv: ["live"],
      env: key,
      settings: new Error("kit.config.ts has no registry"),
    });
    expect(ran).toMatchObject({
      code: 1,
      out: "",
      registryRead: false,
      asked: [],
      err: lines(
        "Cannot read the registry settings: kit.config.ts has no registry",
        "contracts: FAIL (1 problem)",
      ),
    });
  });

  it("fails the same way when REGISTRY_TOKEN is empty, which a secret that is not set expands to", async () => {
    expect(
      (await liveWithEnv({ GITHUB_ACTIONS: "true", REGISTRY_TOKEN: "", ...key })).err,
    ).toContain(tokenMessage);
  });

  it.each([
    { when: "nothing is set", env: {} },
    {
      when: "in GitHub Actions with the registry token",
      env: { GITHUB_ACTIONS: "true", REGISTRY_TOKEN: "registry-token" },
    },
    { when: "it is empty", env: { CONTRACT_READ_KEY: "" } },
  ])("fails at once, naming CONTRACT_READ_KEY, when it is not set: $when", async ({ env }) => {
    expect(await liveWithEnv(env)).toMatchObject({
      code: 1,
      err: lines(keyMessage, "contracts: FAIL (1 problem)"),
      registryRead: false,
    });
  });

  it("names both when neither is set in GitHub Actions", async () => {
    expect((await liveWithEnv({ GITHUB_ACTIONS: "true" })).err).toBe(
      lines(tokenMessage, keyMessage, "contracts: FAIL (2 problems)"),
    );
  });

  it("does not need REGISTRY_TOKEN on a machine that is not GitHub Actions, where gh has a login", async () => {
    expect(await liveWithEnv(key)).toMatchObject({ code: 0, registryRead: true });
    expect(await liveWithEnv({ GITHUB_ACTIONS: "false", ...key })).toMatchObject({ code: 0 });
  });

  it("does not need REGISTRY_TOKEN in GitHub Actions when REGISTRY_FILE names a copy of the registry", async () => {
    expect(
      await liveWithEnv({ GITHUB_ACTIONS: "true", REGISTRY_FILE: "/tmp/services.json", ...key }),
    ).toMatchObject({ code: 0 });
  });

  it("passes with both set in GitHub Actions", async () => {
    expect(
      await liveWithEnv({ GITHUB_ACTIONS: "true", REGISTRY_TOKEN: "token", ...key }),
    ).toMatchObject({
      code: 0,
    });
  });

  it("does not fail check for want of REGISTRY_TOKEN, which make verify runs with none", async () => {
    expect(
      await run({ argv: ["check"], env: { GITHUB_ACTIONS: "true" }, reads: [] }),
    ).toMatchObject({ code: 0 });
  });
});

const afterDeployRun = (over: Parameters<typeof run>[0] = {}) =>
  run({
    argv: ["live", "--after-deploy"],
    env: key,
    registry: registryOf(service("ledger"), service("calendar")),
    contracts: { ...ledgerLive(1), [contractUrlOf("calendar")]: calendarReads() },
    subscribers: ["calendar"],
    ...over,
  });

describe("contracts live --after-deploy", () => {
  it("marks each failure as found after the deploy, and ends by naming what to redeploy", async () => {
    expect(await afterDeployRun()).toMatchObject({
      code: 1,
      err: lines(
        "After deploy: ledger does not serve ledger.entry.posted v2 yet; it serves v1. Deploy ledger first.",
        "contracts: FAIL (1 problem)",
        "Redeploy the previous version or deploy ledger.",
      ),
    });
  });

  it("names both services when two failures name two", async () => {
    const result = await afterDeployRun({
      contracts: { ...ledgerLive(1) },
    });
    expect(result.err.split("\n").at(-2)).toBe(
      "Redeploy the previous version or deploy calendar or ledger.",
    );
    expect(result.err).toContain(
      "After deploy: Cannot read the contract of calendar at https://calendar.example.com/contract: connect ECONNREFUSED.\n",
    );
  });

  it("says nothing of a deploy when it passes", async () => {
    const result = await afterDeployRun({
      contracts: { ...ledgerLive(2), [contractUrlOf("calendar")]: calendarReads() },
    });
    expect(result).toMatchObject({ code: 0, err: "" });
  });

  it("ends with the previous version alone when the failure names no service", async () => {
    const result = await afterDeployRun({ files: { "subscriptions.json": "{" } });
    expect(result.err.split("\n").at(-2)).toBe("Redeploy the previous version.");
    expect(result.err.startsWith("After deploy: subscriptions.json could not be read")).toBe(true);
  });

  it("marks a missing secret as found after the deploy too, which is when it was found", async () => {
    const result = await afterDeployRun({ env: {} });
    expect(result.err.startsWith("After deploy: CONTRACT_READ_KEY is not set")).toBe(true);
  });
});

describe("contracts, its usage", () => {
  it("prints the usage and exits 0 for --help, reading nothing", async () => {
    const result = await run({ argv: ["--help"] });
    expect(result).toMatchObject({ code: 0, err: "", asked: [], registryRead: false });
    expect(result.out).toContain("Usage: service-kit contracts check|live");
  });

  it.each([
    ["no command", [], "Say what to do: check or live."],
    ["an unknown command", ["verify"], "Say what to do: check or live."],
    ["two commands", ["check", "live"], "Say what to do: check or live."],
    [
      "an unknown stage",
      ["live", "--stage", "staging"],
      "--stage is one of production, dev, not staging.",
    ],
    [
      "--after-deploy on check",
      ["check", "--after-deploy"],
      "--after-deploy belongs to live: only a deploy has an after.",
    ],
    ["an unknown flag", ["check", "--force"], "Unknown option '--force'"],
  ])("exits 2 with the usage for %s, and reads nothing", async (_label, argv, said) => {
    const result = await run({ argv });
    expect(result).toMatchObject({ code: 2, out: "", asked: [], registryRead: false });
    expect(result.err).toContain(said);
    expect(result.err).toContain("Usage: service-kit contracts check|live");
  });
});

describe("contracts, the secrets it holds are never printed", () => {
  it("hides the key where a service's error carries it", async () => {
    const result = await run({
      argv: ["live"],
      env: key,
      registry: registryOf(service("ledger")),
      contracts: { [contractUrlOf("ledger")]: new Error("bad header Bearer secret-key") },
    });
    expect(result.err).toContain("bad header Bearer [redacted]");
    expect(result.err).not.toContain("secret-key");
  });

  it("hides the registry token where the registry error carries it", async () => {
    const result = await run({
      argv: ["live"],
      env: { ...key, REGISTRY_TOKEN: "token-123" },
      registry: new Error("gh api failed with token-123"),
    });
    expect(result.err).toContain("gh api failed with [redacted]");
    expect(result.err).not.toContain("token-123");
  });

  it("does not print the key on a pass or in the usage either", async () => {
    const pass = await run({ argv: ["live"], env: key, registry: registryOf(), reads: [] });
    expect(pass.out + pass.err).not.toContain("secret-key");
  });
});
