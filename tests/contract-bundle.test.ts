import { describe, expect, it } from "vitest";
import { ContractBodySchema, ContractSchema } from "../src/core/schemas/contract.ts";
import { buildContract, type ContractInputs } from "../src/lib/contract-bundle.ts";

const published = (...files: [path: string, schema: unknown][]): Map<string, string> =>
  new Map(files.map(([path, schema]) => [path, JSON.stringify(schema)]));

const file = (type: string, version: number): string =>
  `contract/published/${type}.v${version}.json`;

const inputs = (overrides: Partial<ContractInputs> = {}): ContractInputs => ({
  publishedFolder: "contract/published",
  published: new Map(),
  api: '{"openapi":"3.1.0"}',
  subscriptions: [],
  reads: [],
  ...overrides,
});

describe("buildContract, the bundle of the contract of a service", () => {
  it("is a Contract with every list empty when the service has nothing to say", () => {
    const contract = buildContract(inputs());
    expect(contract).toEqual({
      events: [],
      api: { openapi: "3.1.0" },
      subscriptions: [],
      reads: [],
    });
    expect(ContractSchema.safeParse(contract).success).toBe(true);
  });

  it("groups the published files by type and holds the JSON each file has", () => {
    const contract = buildContract(
      inputs({
        published: published(
          [file("order.placed", 1), { title: "placed v1" }],
          [file("order.placed", 2), { title: "placed v2" }],
          [file("order.paid", 1), { title: "paid v1" }],
        ),
      }),
    );
    expect(contract.events).toEqual([
      { type: "order.paid", versions: [{ version: 1, schema: { title: "paid v1" } }] },
      {
        type: "order.placed",
        versions: [
          { version: 1, schema: { title: "placed v1" } },
          { version: 2, schema: { title: "placed v2" } },
        ],
      },
    ]);
  });

  it.each([
    {
      row: "types ascending, whatever order the files came in",
      files: [file("b.thing", 1), file("a.thing", 1), file("c.thing", 1)],
      types: ["a.thing", "b.thing", "c.thing"],
    },
    {
      row: "types by code unit, so a capital letter comes before a lower case one in every locale",
      files: [file("a.thing", 1), file("Z.thing", 1)],
      types: ["Z.thing", "a.thing"],
    },
    {
      row: "a type before the longer type that starts with it",
      files: [file("order.placed.late", 1), file("order.placed", 1)],
      types: ["order.placed", "order.placed.late"],
    },
  ])("sorts $row", ({ files, types }) => {
    const contract = buildContract(
      inputs({ published: published(...files.map((path): [string, unknown] => [path, {}])) }),
    );
    expect(contract.events.map(({ type }) => type)).toEqual(types);
  });

  it("sorts the versions of a type as numbers, so v10 comes after v2", () => {
    const contract = buildContract(
      inputs({
        published: published(
          [file("order.placed", 10), {}],
          [file("order.placed", 2), {}],
          [file("order.placed", 1), {}],
        ),
      }),
    );
    expect(contract.events[0]?.versions.map(({ version }) => version)).toEqual([1, 2, 10]);
  });

  it("keeps a type that has a dot and a v in its name whole", () => {
    const contract = buildContract(inputs({ published: published([file("a.v2.thing", 3), {}]) }));
    expect(contract.events.map(({ type, versions }) => [type, versions[0]?.version])).toEqual([
      ["a.v2.thing", 3],
    ]);
  });

  it("gives each subscription its subscriber, types and transport, and leaves the binding out", () => {
    const subscriptions = [
      {
        subscriber: "alpha",
        types: ["b.thing", "a.thing"],
        transport: "queue",
        binding: "TO_ALPHA",
      },
      { subscriber: "beta", types: ["a.thing"], transport: "queue", binding: "TO_BETA" },
    ];
    const contract = buildContract(inputs({ subscriptions }));
    expect(contract.subscriptions).toEqual([
      { subscriber: "alpha", types: ["b.thing", "a.thing"], transport: "queue" },
      { subscriber: "beta", types: ["a.thing"], transport: "queue" },
    ]);
    expect(JSON.stringify(contract)).not.toContain("binding");
  });

  it("keeps the reads as the file lists them", () => {
    const reads = [
      { publisher: "ledger", type: "ledger.entry.posted", version: 2 },
      { publisher: "calendar", type: "calendar.made", version: 1 },
    ];
    expect(buildContract(inputs({ reads })).reads).toEqual(reads);
  });

  it("refuses a published file that is not named for a type and a version, naming it", () => {
    const names = [
      "contract/published/notes.json",
      "contract/published/order.placed.v0.json",
      "contract/published/order.placed.vx.json",
      "contract/published/.v1.json",
      "contract/published/order.placed.v1.json.bak",
      "elsewhere/order.placed.v1.json",
    ];
    for (const name of names) {
      expect(() => buildContract(inputs({ published: published([name, {}]) }))).toThrow(
        `${name} is not named contract/published/<type>.v<N>.json.`,
      );
    }
  });

  it("refuses a published file that is not JSON, naming it", () => {
    expect(() =>
      buildContract(inputs({ published: new Map([[file("order.placed", 1), "{"]]) })),
    ).toThrow(`${file("order.placed", 1)} is not JSON.`);
  });

  it("refuses an OpenAPI document that is not JSON", () => {
    expect(() => buildContract(inputs({ api: "openapi: 3.1.0" }))).toThrow(
      "the OpenAPI document is not JSON.",
    );
  });

  it("refuses what is not a Contract, naming where", () => {
    expect(() => buildContract(inputs({ api: "[]" }))).toThrow(/^api: /u);
    expect(() =>
      buildContract(inputs({ published: published([file("order.placed", 1), []]) })),
    ).toThrow(/^events\.0\.versions\.0\.schema: /u);
    expect(() =>
      buildContract(inputs({ subscriptions: [{ subscriber: "", types: [], transport: "queue" }] })),
    ).toThrow(/^subscriptions\.0\.subscriber: /u);
  });

  it("names every place that is not a Contract in one sentence, a semicolon between them", () => {
    expect(() =>
      buildContract(
        inputs({
          api: "[]",
          subscriptions: [{ subscriber: "", types: [], transport: "queue" }],
        }),
      ),
    ).toThrow(/^api: [^;]+; subscriptions\.0\.subscriber: [^;]+$/u);
  });
});

describe("the Contract and the body of GET /contract", () => {
  const contract = { events: [], api: {}, subscriptions: [], reads: [] };

  it("takes a contract with all four lists, and none missing", () => {
    expect(ContractSchema.safeParse(contract).success).toBe(true);
    for (const key of Object.keys(contract)) {
      const { [key]: _gone, ...rest } = contract as Record<string, unknown>;
      expect(ContractSchema.safeParse(rest).success).toBe(false);
    }
  });

  it("refuses a field it does not list, so nothing leaks into the file", () => {
    expect(ContractSchema.safeParse({ ...contract, secret: "x" }).success).toBe(false);
    expect(
      ContractSchema.safeParse({
        ...contract,
        subscriptions: [{ subscriber: "a", types: ["t"], transport: "queue", binding: "TO_A" }],
      }).success,
    ).toBe(false);
  });

  it("is the contract with the Worker name and the deployed version", () => {
    const body = { ...contract, service: "the-service", version: "abc-123" };
    expect(ContractBodySchema.safeParse(body).success).toBe(true);
    expect(ContractBodySchema.safeParse(contract).success).toBe(false);
    expect(ContractBodySchema.safeParse({ ...body, service: "" }).success).toBe(false);
    expect(ContractBodySchema.safeParse({ ...body, version: "" }).success).toBe(false);
    expect(ContractBodySchema.safeParse({ ...body, extra: 1 }).success).toBe(false);
  });
});
