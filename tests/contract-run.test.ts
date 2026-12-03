import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { type OlderData, servedOf } from "../src/core/event-versions.ts";
import type { Json } from "../src/core/outbox.ts";
import { ContractSchema } from "../src/core/zod/contract.ts";
import type { EventSchemas } from "../src/core/zod/events-schema.ts";
import { buildOpenApi } from "../src/core/zod/openapi.ts";
import { run as runContractCommand, runContract as runWithConfig } from "../src/gates/contract.ts";
import type { KitConfig } from "../src/lib/kit-config.ts";
import { usages } from "../src/lib/usage.ts";
import { captured } from "./support/capture.ts";
import { exampleApi } from "./support/example-api.ts";

/**
 * A table's window passes only when a type that serves two versions derives its older one's data, so
 * a test that is about something else gives each such type a derive that keeps the data as it is.
 */
const olderOf = (table: EventSchemas): OlderData =>
  Object.fromEntries(
    Object.keys(table).flatMap((type) => {
      const [oldest, newest] = servedOf(table, type);
      return oldest === undefined || newest === undefined ? [] : [[type, { [oldest]: keep }]];
    }),
  );

const keep = (data: Json): Json => data;

/** A config with `table` as its event versions, and `older` as what derives their older data. */
const configOf = (table: EventSchemas, older?: OlderData): KitConfig => ({
  api: exampleApi,
  events: {
    title: "example-service events",
    schemas: {},
    versions: table,
    older: older ?? olderOf(table),
    publishedFolder: "contract/published",
  },
  smoke: { secrets: {}, scenario: () => Promise.resolve([]) },
  registry: { repository: "acme/registry", owner: "acme" },
});

const runContract = (
  command: string | undefined,
  root: URL,
  table: EventSchemas,
  files?: Parameters<typeof runWithConfig>[3],
) => runWithConfig(command, root, configOf(table), files);

const folders: string[] = [];

const byText = (left: string, right: string): number => left.localeCompare(right, "en");

const parse = (text: string): unknown => JSON.parse(text) as unknown;

afterAll(async () => {
  await Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true })));
});

const none = '{ "subscriptions": [], "reads": [] }';

const subscription = (types: readonly string[] = ["thing.made"]): string =>
  JSON.stringify({
    subscriptions: [{ subscriber: "alpha", types, transport: "queue", binding: "TO_ALPHA" }],
    reads: [],
  });

const reading = (...reads: { publisher: string; type: string; version: number }[]): string =>
  JSON.stringify({ subscriptions: [], reads });

/** A package folder with the given `subscriptions.json`, the way `make contract` meets one. */
const project = async (subscriptions = none) => {
  const folder = await mkdtemp(join(tmpdir(), "contract-run-"));
  folders.push(folder);
  await writeFile(join(folder, "subscriptions.json"), subscriptions);
  await writeFile(join(folder, "wrangler.jsonc"), '{ "name": "the-service" }');
  return {
    root: pathToFileURL(`${folder}/`),
    published: (name: string): Promise<string> =>
      readFile(join(folder, "contract/published", name), "utf8"),
    publishedFiles: async (): Promise<string[]> =>
      (await readdir(join(folder, "contract/published")).catch(() => [])).toSorted(byText),
    write: (name: string, text: string): Promise<void> =>
      writeFile(join(folder, "contract/published", name), text),
    edit: (path: string, text: string): Promise<void> => writeFile(join(folder, path), text),
  };
};

/** One version of an event, the way a reader gets it. */
const thing = (version: number, data: Record<string, z.ZodType>) =>
  z.object({
    type: z.literal("thing.made"),
    version: z.literal(version),
    data: z.object(data),
  });

const fields = { id: z.string(), name: z.string(), state: z.enum(["open", "closed"]) };

const versions = (...each: ReturnType<typeof thing>[]): EventSchemas => ({
  "thing.made": Object.fromEntries(each.map((schema, index) => [index + 1, schema])),
});

const v1 = versions(thing(1, fields));

const generated = async (table: EventSchemas, subscriptions = none) => {
  const where = await project(subscriptions);
  const run = await runContract("generate", where.root, table);
  expect(run.err).toBe("");
  return where;
};

describe("make contract, for the published event schemas (requirement 11)", () => {
  it("writes one file for each version of each event, named for both", async () => {
    const where = await project();
    const run = await runContract(
      "generate",
      where.root,
      versions(thing(1, fields), thing(2, { ...fields, owner: z.string() })),
    );
    expect(run.code).toBe(0);
    expect(await where.publishedFiles()).toEqual(["thing.made.v1.json", "thing.made.v2.json"]);
    expect(run.out).toContain("contract: wrote contract/published/thing.made.v1.json\n");
    expect(JSON.parse(await where.published("thing.made.v2.json"))).toMatchObject({
      properties: { data: { required: ["id", "name", "state", "owner"] } },
    });
  });

  it("writes them as a reader of the feed gets them, open at every depth, with a final newline", async () => {
    const where = await generated(v1);
    const text = await where.published("thing.made.v1.json");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).not.toContain("additionalProperties");
    expect(text).toContain('"const": "thing.made"');
  });

  it("says each file it wrote, the generated ones first, and nothing else", async () => {
    const where = await project();
    const run = await runContract("generate", where.root, v1);
    expect(run.out).toBe(
      [
        "contract: wrote contract/generated/openapi.json\n",
        "contract: wrote contract/generated/events.schema.json\n",
        "contract: wrote contract/generated/contract.json\n",
        "contract: wrote contract/published/thing.made.v1.json\n",
      ].join(""),
    );
    expect(run.err).toBe("");
  });

  it("leaves a file in the published folder that is not a schema alone, and does not call it a dropped version", async () => {
    const where = await generated(v1);
    await where.write("README.md", "Notes on the published schemas.");
    const run = await runContract("check", where.root, v1);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
  });

  it("refuses a generated file it cannot build by its name, writes nothing, and still checks the rest", async () => {
    const where = await project();
    const broken = [
      { name: "contract/generated/broken.json", build: () => "{}\n" },
      {
        name: "contract/generated/odd.json",
        build: (): string => {
          throw new Error("no schema for this");
        },
      },
    ];
    const run = await runContract("generate", where.root, v1, broken);
    expect(run.code).toBe(1);
    expect(run.err).toBe("contract: contract/generated/odd.json: Error: no schema for this\n");
    expect(run.out).toBe("");
    expect(await where.publishedFiles()).toEqual([]);
  });

  it("refuses a generated file it cannot build when checking too, and asks nothing more of it", async () => {
    const where = await generated(v1);
    const odd = [
      {
        name: "contract/generated/odd.json",
        build: (): string => {
          throw new Error("no schema for this");
        },
      },
    ];
    const run = await runContract("check", where.root, v1, odd);
    expect(run.code).toBe(1);
    expect(run.err).toBe("contract: contract/generated/odd.json: Error: no schema for this\n");
  });

  it("writes nothing new when it runs again over what it wrote", async () => {
    const where = await generated(v1);
    const again = await runContract("generate", where.root, v1);
    expect(again.code).toBe(0);
    expect(again.out).not.toContain("contract/published");
  });
});

describe("make verify's check of the published schemas, row by row (requirement 11)", () => {
  it("passes when nothing changed, and says each file matches", async () => {
    const where = await generated(v1);
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(0);
    expect(run.err).toBe("");
    expect(run.out).toContain(
      "contract: contract/published/thing.made.v1.json matches the contract",
    );
  });

  it("fails on a generated file that differs from the contract, or is gone, naming it and what to run", async () => {
    const where = await generated(v1);
    await where.edit("contract/generated/openapi.json", "{}\n");
    await rm(join(fileURLToPath(where.root), "contract/generated/events.schema.json"));
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(1);
    expect(run.err).toBe(
      [
        "contract: contract/generated/openapi.json differs from the contract. Run `make contract` and commit the result.\n",
        "contract: contract/generated/events.schema.json differs from the contract. Run `make contract` and commit the result.\n",
      ].join(""),
    );
    expect(run.out).not.toContain("openapi.json matches");
    expect(run.out).toContain(
      "contract: contract/published/thing.made.v1.json matches the contract\n",
    );
  });

  it("lists every refusal, one to a line, in the order it found them", async () => {
    const where = await project();
    const run = await runContract("check", where.root, v1);
    expect(run.err).toBe(
      [
        "contract: contract/generated/openapi.json differs from the contract. Run `make contract` and commit the result.\n",
        "contract: contract/generated/events.schema.json differs from the contract. Run `make contract` and commit the result.\n",
        "contract: contract/generated/contract.json differs from the contract. Run `make contract` and commit the result.\n",
        "contract: contract/published/thing.made.v1.json is missing. Run `make contract` and commit the result.\n",
      ].join(""),
    );
    expect(run.out).toBe("contract: subscriptions.json sends only events the service publishes\n");
  });

  it("fails on a version that has no published file yet, and passes once make contract wrote it", async () => {
    const where = await project();
    const before = await runContract("check", where.root, v1);
    expect(before.code).toBe(1);
    expect(before.err).toContain(
      "contract: contract/published/thing.made.v1.json is missing. Run `make contract` and commit the result.",
    );
    await runContract("generate", where.root, v1);
    expect((await runContract("check", where.root, v1)).code).toBe(0);
  });

  describe("additive: a new optional field", () => {
    const wider = versions(thing(1, { ...fields, note: z.string().optional() }));

    it("fails until make contract rewrites the published file, and then passes", async () => {
      const where = await generated(v1);
      const before = await runContract("check", where.root, wider);
      expect(before.code).toBe(1);
      expect(before.err).toContain(
        "contract: contract/published/thing.made.v1.json differs from the contract. Run `make contract` and commit the result.",
      );
      expect(before.err).not.toContain("breaking");
      expect(before.out).not.toContain("thing.made.v1.json matches the contract");
      expect(before.out).toContain("contract/generated/openapi.json matches the contract");

      const rewrite = await runContract("generate", where.root, wider);
      expect(rewrite.code).toBe(0);
      expect(rewrite.out).toContain("wrote contract/published/thing.made.v1.json");
      expect(await where.published("thing.made.v1.json")).toContain('"note"');
      expect((await runContract("check", where.root, wider)).code).toBe(0);
    });
  });

  describe("new version: the changed schema added as v2, with the v1 file kept", () => {
    const grown = versions(thing(1, fields), thing(2, { ...fields, name: z.number() }));

    it("passes once make contract wrote the new file, and leaves the v1 file as it was", async () => {
      const where = await generated(v1);
      const before = await where.published("thing.made.v1.json");
      const check = await runContract("check", where.root, grown);
      expect(check.err).toContain("contract/published/thing.made.v2.json is missing");
      expect(check.err).not.toContain("breaking");
      expect(check.err).not.toContain("thing.made.v1.json");

      expect((await runContract("generate", where.root, grown)).code).toBe(0);
      expect(await where.published("thing.made.v1.json")).toBe(before);
      expect(await where.publishedFiles()).toEqual(["thing.made.v1.json", "thing.made.v2.json"]);
      expect((await runContract("check", where.root, grown)).code).toBe(0);
    });
  });

  describe("the window of served versions of a type, decision table (requirement 9)", () => {
    const withGap: EventSchemas = {
      "thing.made": { 1: thing(1, fields), 3: thing(3, { ...fields, owner: z.string() }) },
    };
    const three = versions(
      thing(1, fields),
      thing(2, { ...fields, owner: z.string() }),
      thing(3, { ...fields, owner: z.string(), tag: z.string() }),
    );
    const cases: readonly (readonly [string, EventSchemas, string | undefined])[] = [
      ["one version", v1, undefined],
      [
        "two consecutive versions",
        versions(thing(1, fields), thing(2, { ...fields, owner: z.string() })),
        undefined,
      ],
      [
        "two versions with a gap",
        withGap,
        "contract: thing.made serves v1, v3. Two served versions must be consecutive.\n",
      ],
      [
        "three versions",
        three,
        "contract: thing.made serves v1, v2, v3. Remove v1 before adding v3.\n",
      ],
    ];

    it.each(cases)("%s: check says %s", async (_name, table, refusal) => {
      const where = await project();
      const run = await runContract("check", where.root, table);
      if (refusal === undefined) {
        expect(run.err).not.toContain("serves");
      } else {
        expect(run.code).toBe(1);
        expect(run.err).toContain(refusal);
      }
    });

    it.each(cases)(
      "%s: generate refuses or writes, and refuses before it writes a file",
      async (_name, table, refusal) => {
        const where = await project();
        const run = await runContract("generate", where.root, table);
        if (refusal === undefined) {
          expect(run.err).toBe("");
          expect(run.code).toBe(0);
          expect(await where.publishedFiles()).toHaveLength(
            Object.keys(table["thing.made"] ?? {}).length,
          );
        } else {
          expect(run.code).toBe(1);
          expect(run.err).toContain(refusal);
          expect(await where.publishedFiles()).toEqual([]);
        }
      },
    );

    it("names every type that breaks the window, in the order of the table", async () => {
      const where = await project();
      const table: EventSchemas = {
        ...three,
        "thing.lost": { 1: thing(1, fields), 4: thing(4, fields) },
      };
      const run = await runContract("check", where.root, table);
      expect(run.err).toContain(
        "contract: thing.made serves v1, v2, v3. Remove v1 before adding v3.\n",
      );
      expect(run.err).toContain(
        "contract: thing.lost serves v1, v4. Two served versions must be consecutive.\n",
      );
      expect(run.err.indexOf("thing.made serves")).toBeLessThan(
        run.err.indexOf("thing.lost serves"),
      );
    });

    it("refuses two versions when nothing derives the older one's data, and says where to add it", async () => {
      const where = await project();
      const two = versions(thing(1, fields), thing(2, { ...fields, owner: z.string() }));
      const run = await runWithConfig("check", where.root, configOf(two, {}));
      expect(run.code).toBe(1);
      expect(run.err).toContain(
        "contract: thing.made serves v1, v2 but derives no data for v1. Add it to olderData in contract/events.ts.\n",
      );
    });

    it("lets the oldest go first: v1 removed with its file, then v3 added beside v2", async () => {
      const newest = thing(2, { ...fields, owner: z.string() });
      const where = await generated(versions(thing(1, fields), newest));
      const remaining: EventSchemas = { "thing.made": { 2: newest } };
      const dropped = await runContract("check", where.root, remaining);
      expect(dropped.err).toContain("contract/published/thing.made.v1.json is published");
      await rm(fileURLToPath(new URL("contract/published/thing.made.v1.json", where.root)));
      expect((await runContract("generate", where.root, remaining)).code).toBe(0);
      expect((await runContract("check", where.root, remaining)).err).toBe("");
      const next: EventSchemas = {
        "thing.made": {
          2: newest,
          3: thing(3, { ...fields, owner: z.string(), tag: z.string() }),
        },
      };
      expect((await runContract("generate", where.root, next)).code).toBe(0);
      expect(await where.publishedFiles()).toEqual(["thing.made.v2.json", "thing.made.v3.json"]);
    });
  });

  describe("breaking: any other change to a published version", () => {
    const published = versions(thing(1, { ...fields, note: z.string().optional() }));

    it.each([
      ["a removed field", versions(thing(1, { id: fields.id, state: fields.state })), "data.name"],
      [
        "a changed type",
        versions(thing(1, { ...fields, name: z.number(), note: z.string().optional() })),
        "data.name",
      ],
      [
        "an optional field made required",
        versions(thing(1, { ...fields, note: z.string() })),
        "data.note",
      ],
      [
        "an enum with a new value",
        versions(
          thing(1, {
            ...fields,
            state: z.enum(["open", "closed", "lost"]),
            note: z.string().optional(),
          }),
        ),
        "data.state",
      ],
      [
        "a new required field",
        versions(thing(1, { ...fields, owner: z.string(), note: z.string().optional() })),
        "data.owner",
      ],
      [
        "the v1 file changed and a v2 added beside it",
        versions(thing(1, { id: fields.id }), thing(2, fields)),
        "data.name",
      ],
    ])(
      "fails on %s, naming the field and telling the author to publish a new version",
      async (_label, changed, field) => {
        const where = await generated(published);
        const message = `contract: thing.made v1: breaking change at ${field}. Publish it as v2.\n`;

        const check = await runContract("check", where.root, changed);
        expect(check.code).toBe(1);
        expect(check.err).toContain(message);

        const before = await where.published("thing.made.v1.json");
        const regenerate = await runContract("generate", where.root, changed);
        expect(regenerate.code).toBe(1);
        expect(regenerate.err).toContain(message);
        expect(regenerate.out).toBe("");
        expect(await where.published("thing.made.v1.json")).toBe(before);
        expect(await where.publishedFiles()).toEqual(["thing.made.v1.json"]);
      },
    );

    it("names the breaking version when a later one is the one that changed", async () => {
      const two = versions(thing(1, fields), thing(2, { ...fields, owner: z.string() }));
      const where = await generated(two);
      const changed = versions(thing(1, fields), thing(2, { ...fields }));
      const check = await runContract("check", where.root, changed);
      expect(check.err).toContain(
        "contract: thing.made v2: breaking change at data.owner. Publish it as v3.\n",
      );
    });

    it("fails when a published version is dropped from the contract", async () => {
      const where = await generated(versions(thing(1, fields), thing(2, fields)));
      const table: EventSchemas = { "thing.made": { 2: thing(2, fields) } };
      const check = await runContract("check", where.root, table);
      expect(check.code).toBe(1);
      expect(check.err).toContain(
        "contract: contract/published/thing.made.v1.json is published, and contract/events.ts no longer serves that version. Delete the file to remove the version.\n",
      );
    });

    it("fails when a published file is not JSON, and does not write over it", async () => {
      const where = await generated(published);
      await where.write("thing.made.v1.json", "not json");
      const run = await runContract("generate", where.root, published);
      expect(run.code).toBe(1);
      expect(run.err).toContain("contract/published/thing.made.v1.json is not JSON.");
      expect(await where.published("thing.made.v1.json")).toBe("not json");
    });
  });

  it("refuses an event schema that closes an object, in both commands, and writes nothing", async () => {
    const closed: EventSchemas = {
      "thing.made": { 1: z.object({ data: z.strictObject({ id: z.string() }) }) },
    };
    const where = await project();
    const runs = await Promise.all(
      ["generate", "check"].map(async (command) => ({
        command,
        run: await runContract(command, where.root, closed),
      })),
    );
    for (const { command, run } of runs) {
      expect(run.code, command).toBe(1);
      expect(run.err, command).toContain(
        "thing.made v1/properties/data sets additionalProperties: false",
      );
      expect(run.err, command).not.toContain("is missing");
    }
    expect(await where.publishedFiles()).toEqual([]);
  });
});

describe("make verify's check of subscriptions.json", () => {
  it("passes a subscription that sends a type the service publishes, and says so", async () => {
    const where = await generated(v1, subscription());
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(0);
    expect(run.err).toBe("");
    expect(run.out).toContain(
      "contract: subscriptions.json sends only events the service publishes",
    );
  });

  it("names no version of a subscription, so a service that publishes a newer one still passes", async () => {
    const two = versions(thing(1, fields), thing(2, { ...fields, owner: z.string() }));
    const where = await generated(two, subscription());
    const run = await runContract("check", where.root, two);
    expect(run.code).toBe(0);
    expect(run.err).toBe("");
  });

  it("fails a subscription that sends a type nobody publishes, naming the subscriber and the type", async () => {
    const where = await generated(v1);
    await where.edit("subscriptions.json", subscription(["thing.made", "thing.lost"]));
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(1);
    expect(run.err).toBe(
      [
        "contract: contract/generated/contract.json differs from the contract. Run `make contract` and commit the result.\n",
        "contract: Subscription alpha reads thing.lost, which the service does not publish.\n",
      ].join(""),
    );
    expect(run.out).not.toContain("sends only events the service publishes");
  });

  it("fails on a subscriptions.json that is not a valid file, with the reason", async () => {
    const bad = JSON.stringify({
      subscriptions: [
        {
          subscriber: "alpha",
          types: ["thing.made"],
          transport: "carrier-pigeon",
          binding: "TO_ALPHA",
        },
      ],
      reads: [],
    });
    const where = await generated(v1);
    await where.edit("subscriptions.json", bad);
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(1);
    expect(run.err).toContain("contract: Unknown transport carrier-pigeon for subscriber alpha.");
  });

  it("fails on a subscription that still names a version, because the file no longer has one", async () => {
    const old = JSON.stringify({
      subscriptions: [
        {
          subscriber: "alpha",
          types: ["thing.made"],
          version: 1,
          transport: "queue",
          binding: "TO_ALPHA",
        },
      ],
      reads: [],
    });
    const where = await generated(v1);
    await where.edit("subscriptions.json", old);
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(1);
    expect(run.err).toContain("contract: subscriptions.json: subscriptions.0: ");
  });

  it("fails on a type read twice, and names the service as wrangler.jsonc does", async () => {
    const read = { publisher: "ledger", type: "ledger.entry.posted", version: 1 };
    const where = await generated(v1);
    await where.edit("subscriptions.json", reading(read, { ...read, version: 2 }));
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(1);
    expect(run.err).toBe(
      "contract: subscriptions.json: the-service reads ledger.entry.posted twice.\n",
    );
  });

  it("passes reads of other services' types, which the service does not have to publish", async () => {
    const read = { publisher: "ledger", type: "ledger.entry.posted", version: 1 };
    const where = await generated(v1, reading(read));
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(0);
    expect(run.err).toBe("");
  });

  it("fails when there is no subscriptions.json, or it is not JSON", async () => {
    const where = await generated(v1);
    await rm(join(fileURLToPath(where.root), "subscriptions.json"));
    const missing = await runContract("check", where.root, v1);
    expect(missing.err).toMatch(/^contract: subscriptions\.json: Error: ENOENT[^\n]*\n$/u);
    expect(missing.out).not.toContain("sends only events");
    await writeFile(join(fileURLToPath(where.root), "subscriptions.json"), "{");
    const broken = await runContract("check", where.root, v1);
    expect(broken.code).toBe(1);
    expect(broken.err).toMatch(/^contract: subscriptions\.json: SyntaxError[^\n]*\n$/u);
  });

  it("fails when there is no wrangler.jsonc to name the service, or it names none", async () => {
    const where = await generated(v1);
    await rm(join(fileURLToPath(where.root), "wrangler.jsonc"));
    const missing = await runContract("check", where.root, v1);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(
      /^contract: wrangler\.jsonc could not be read: Error: ENOENT[^\n]*\n$/u,
    );
    await writeFile(join(fileURLToPath(where.root), "wrangler.jsonc"), "{}");
    const nameless = await runContract("check", where.root, v1);
    expect(nameless.code).toBe(1);
    expect(nameless.err).toMatch(/^contract: wrangler\.jsonc has no Worker name/u);
  });
});

describe("contract/generated/contract.json, the bundle of the contract", () => {
  const file = "contract/generated/contract.json";
  const behind = `contract: ${file} differs from the contract. Run \`make contract\` and commit the result.\n`;
  const read = { publisher: "ledger", type: "ledger.entry.posted", version: 3 };
  const both = JSON.stringify({
    subscriptions: [
      { subscriber: "alpha", types: ["thing.made"], transport: "queue", binding: "TO_ALPHA" },
    ],
    reads: [read],
  });

  const bundle = async (where: Awaited<ReturnType<typeof project>>) =>
    parse(await readFile(new URL(file, where.root), "utf8"));

  it("holds the published schemas, the OpenAPI document, the subscriptions without their binding and the reads", async () => {
    const where = await generated(v1, both);
    expect(await bundle(where)).toEqual({
      events: [
        {
          type: "thing.made",
          versions: [{ version: 1, schema: parse(await where.published("thing.made.v1.json")) }],
        },
      ],
      api: parse(buildOpenApi(exampleApi)),
      subscriptions: [{ subscriber: "alpha", types: ["thing.made"], transport: "queue" }],
      reads: [read],
    });
  });

  it("is a Contract, with an empty list where the service has nothing, never a missing one", async () => {
    const where = await generated(v1);
    const written = await bundle(where);
    expect(ContractSchema.safeParse(written).success).toBe(true);
    expect(written).toMatchObject({ subscriptions: [], reads: [] });
  });

  it("is written with the keys in a fixed order and a final newline, like the other generated files", async () => {
    const where = await generated(v1, both);
    const text = await readFile(new URL(file, where.root), "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(Object.keys(z.record(z.string(), z.unknown()).parse(parse(text)))).toEqual([
      "api",
      "events",
      "reads",
      "subscriptions",
    ]);
  });

  it("passes when nothing changed, and says it matches", async () => {
    const where = await generated(v1, both);
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(0);
    expect(run.err).toBe("");
    expect(run.out).toContain(`contract: ${file} matches the contract\n`);
  });

  it("fails when the file was edited or is gone, and passes after make contract wrote it again", async () => {
    const where = await generated(v1, both);
    await where.edit(file, "{}\n");
    expect((await runContract("check", where.root, v1)).err).toBe(behind);
    await rm(join(fileURLToPath(where.root), file));
    expect((await runContract("check", where.root, v1)).err).toBe(behind);
    expect((await runContract("generate", where.root, v1)).code).toBe(0);
    expect((await runContract("check", where.root, v1)).code).toBe(0);
  });

  it("fails when subscriptions.json changed after the file was written, whichever list changed", async () => {
    const where = await generated(v1);
    await where.edit("subscriptions.json", reading(read));
    const reads = await runContract("check", where.root, v1);
    expect(reads.code).toBe(1);
    expect(reads.err).toBe(behind);
    await where.edit("subscriptions.json", subscription());
    const subscriptions = await runContract("check", where.root, v1);
    expect(subscriptions.code).toBe(1);
    expect(subscriptions.err).toBe(behind);
    await where.edit("subscriptions.json", none);
    expect((await runContract("check", where.root, v1)).code).toBe(0);
  });

  it("fails when a published file was edited after the file was written, and make contract mends both", async () => {
    const where = await generated(v1);
    const text = await where.published("thing.made.v1.json");
    await where.write(
      "thing.made.v1.json",
      text.replace('"type": "object"', '"description": "x", "type": "object"'),
    );
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(1);
    expect(run.err).toBe(
      [
        behind,
        "contract: contract/published/thing.made.v1.json differs from the contract. Run `make contract` and commit the result.\n",
      ].join(""),
    );
    expect((await runContract("generate", where.root, v1)).code).toBe(0);
    expect((await runContract("check", where.root, v1)).code).toBe(0);
  });

  it("fails when a published file was added after the file was written", async () => {
    const where = await generated(v1);
    await where.write("thing.made.v2.json", await where.published("thing.made.v1.json"));
    const run = await runContract("check", where.root, v1);
    expect(run.code).toBe(1);
    expect(run.err).toContain(behind);
  });

  it("lists the versions of a type in version order, not in the order of the file names", async () => {
    const ninthAndTenth: EventSchemas = {
      "thing.made": { 9: thing(9, fields), 10: thing(10, { ...fields, owner: z.string() }) },
    };
    const where = await generated(ninthAndTenth);
    const written = ContractSchema.parse(await bundle(where));
    expect(written.events.map(({ type }) => type)).toEqual(["thing.made"]);
    expect(
      written.events.flatMap(({ versions: each }) => each.map(({ version }) => version)),
    ).toEqual([9, 10]);
  });

  it("refuses a published file it cannot place by name, and generate writes nothing", async () => {
    const where = await project();
    await mkdir(join(fileURLToPath(where.root), "contract/published"), { recursive: true });
    await where.write("notes.json", "{}");
    const run = await runContract("generate", where.root, v1);
    expect(run.code).toBe(1);
    expect(run.err).toContain(
      `contract: ${file}: Error: contract/published/notes.json is not named contract/published/<type>.v<N>.json.\n`,
    );
    expect(run.out).toBe("");
    expect(await where.publishedFiles()).toEqual(["notes.json"]);
  });

  it("refuses a subscriptions.json it cannot read, so generate writes nothing and names the reason", async () => {
    const where = await project(reading(read, { ...read, version: 4 }));
    const run = await runContract("generate", where.root, v1);
    expect(run.code).toBe(1);
    expect(run.err).toBe(
      "contract: subscriptions.json: the-service reads ledger.entry.posted twice.\n",
    );
    expect(run.out).toBe("");
    expect(await where.publishedFiles()).toEqual([]);
  });

  it("refuses a subscription to a type nobody publishes, so generate writes nothing", async () => {
    const where = await project(subscription(["thing.lost"]));
    const run = await runContract("generate", where.root, v1);
    expect(run.code).toBe(1);
    expect(run.err).toBe(
      "contract: Subscription alpha reads thing.lost, which the service does not publish.\n",
    );
    expect(run.out).toBe("");
  });
});

describe("the usage of the contract command", () => {
  it.each([undefined, "build", "generate:check"])(
    "exits 2 with the usage for the command %s",
    async (command) => {
      const where = await project();
      const run = await runContract(command, where.root, v1);
      expect(run.code).toBe(2);
      expect(run.err).toBe(usages.contract);
      expect(run.err.startsWith("usage: service-kit contract generate|check\n")).toBe(true);
      expect(run.out).toBe("");
    },
  );
});

/** A `kit.config.ts` of a service with an API of no routes and events of no types. */
const emptyConfig = `import { z } from "zod";

export const kitConfig = {
  api: { routes: {}, errors: {}, errorBody: z.object({}), title: "Empty", version: "1" },
  events: {
    title: "Empty events",
    schemas: {},
    versions: {},
    older: {},
    publishedFolder: "contract/published",
  },
  smoke: {},
  registry: { repository: "acme/registry", owner: "acme" },
};
`;

/**
 * A service folder the command can load: the fixture service's `wrangler.jsonc` and `subscriptions.json`,
 * the config above, and the project's `node_modules`, where zod is installed.
 */
const emptyService = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "contract-command-"));
  folders.push(root);
  const fixture = join(import.meta.dirname, "fixtures", "service");
  await Promise.all(
    ["wrangler.jsonc", "subscriptions.json"].map((name) =>
      cp(join(fixture, name), join(root, name)),
    ),
  );
  await writeFile(join(root, "kit.config.ts"), emptyConfig);
  await symlink(join(import.meta.dirname, "..", "node_modules"), join(root, "node_modules"));
  return root;
};

describe("the contract run, as the CLI calls it", () => {
  const written = [
    "contract: wrote contract/generated/openapi.json\n",
    "contract: wrote contract/generated/events.schema.json\n",
    "contract: wrote contract/generated/contract.json\n",
  ];

  it("writes the generated files under the root it is given, and says on stdout which", async () => {
    const root = await emptyService();
    const ran = await captured(() => runContractCommand(["generate"], root));
    expect(ran).toEqual({ code: 0, stdout: written.join(""), stderr: "" });
    expect(new Set(await readdir(join(root, "contract", "generated")))).toEqual(
      new Set(["openapi.json", "events.schema.json", "contract.json"]),
    );
  });

  it("passes a check over what it generated, and says on stdout that each file matches", async () => {
    const root = await emptyService();
    await captured(() => runContractCommand(["generate"], root));
    const ran = await captured(() => runContractCommand(["check"], root));
    expect(ran.code).toBe(0);
    expect(ran.stderr).toBe("");
    expect(ran.stdout).toContain(
      "contract: contract/generated/openapi.json matches the contract\n",
    );
    expect(ran.stdout).toContain(
      "contract: subscriptions.json sends only events the service publishes\n",
    );
  });

  it("fails a check over a changed file, saying so on stderr", async () => {
    const root = await emptyService();
    await captured(() => runContractCommand(["generate"], root));
    await writeFile(join(root, "contract", "generated", "openapi.json"), "{}\n");
    const ran = await captured(() => runContractCommand(["check"], root));
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain(
      "contract: contract/generated/openapi.json differs from the contract. Run `make contract` and commit the result.\n",
    );
  });

  it("says its usage on stderr, and returns 2, for a command it does not know", async () => {
    const root = await emptyService();
    const ran = await captured(() => runContractCommand([], root));
    expect(ran).toEqual({
      code: 2,
      stdout: "",
      stderr: usages.contract,
    });
  });
});
