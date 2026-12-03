import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildPublishedSchemas, type EventSchemas } from "../src/core/zod/events-schema.ts";
import {
  findingsOf,
  run as runCheckFixtures,
  runFixtureCheck,
  tableOf,
} from "../src/gates/check-fixtures.ts";
import { createFixtureProducer } from "./fixtures/producer.ts";
import { captured } from "./support/capture.ts";
import { serviceKit } from "./support/cli.ts";

const publishedFolder = "contract/published";

const Ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/u);

const Item = z.object({
  id: Ulid,
  name: z.string(),
  state: z.enum(["open", "closed"]),
  seq: z.int().min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

const envelope = <Type extends string>(type: Type) =>
  z.object({
    pos: z.int().min(1),
    source: z.string().min(1),
    id: Ulid,
    type: z.literal(type),
    version: z.literal(1),
    occurredAt: z.iso.datetime(),
    subject: z.object({ type: z.literal("item"), id: Ulid, seq: z.int().min(1) }),
    data: Item,
  });

/** The events a service of these tests publishes: two types, one version each. */
const eventVersions = {
  "example.item.created": { 1: envelope("example.item.created") },
  "example.item.changed": { 1: envelope("example.item.changed") },
} as const satisfies EventSchemas;

/** An event of that service, as a fixture holds it. */
const created = {
  pos: 1,
  source: "example-service",
  id: "01JK00000000000000000000A1",
  type: "example.item.created",
  version: 1,
  occurredAt: "2026-11-27T12:00:00.000Z",
  subject: { type: "item", id: "01JT00000000000000000000B1", seq: 1 },
  data: {
    id: "01JT00000000000000000000B1",
    name: "First draft",
    state: "open",
    seq: 1,
    createdAt: "2026-11-27T12:00:00.000Z",
    updatedAt: "2026-11-27T12:00:00.000Z",
  },
};

const folders: string[] = [];

afterAll(async () => {
  await Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true })));
});

const publishedFiles = (versions: EventSchemas = eventVersions): Record<string, string> =>
  Object.fromEntries(
    buildPublishedSchemas(versions, publishedFolder).map(({ path, text }) => [path, text]),
  );

/**
 * A package folder the way the fixtures check meets one: the service's published files, and
 * `files` over them, each by its path in the package. `null` leaves a published file out.
 */
const project = async (files: Readonly<Record<string, string | null>> = {}): Promise<URL> => {
  const folder = await mkdtemp(join(tmpdir(), "check-fixtures-"));
  folders.push(folder);
  const written = Object.entries({ ...publishedFiles(), ...files }).flatMap(([path, text]) =>
    text === null ? [] : [[path, text] as const],
  );
  await Promise.all(
    written.map(async ([path, text]) => {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), text);
    }),
  );
  return pathToFileURL(`${folder}/`);
};

const fixture = (name: string, value: unknown): Record<string, string> => ({
  [`tests/fixtures/events/${name}`]: typeof value === "string" ? value : JSON.stringify(value),
});

const linesOf = (text: string): string[] => text.split("\n").filter((line) => line !== "");

describe("the event fixtures check, on a broken fixture", () => {
  it("fails naming the fixture, the schema, the field and what is wrong with it", async () => {
    const root = await project({
      ...fixture("item-created.json", created),
      ...fixture("item-broken.json", { ...created, data: { ...created.data, state: "weird" } }),
    });
    const run = await runFixtureCheck(root, publishedFolder);
    expect(run.code).toBe(1);
    expect(run.out).toBe("");
    const lines = linesOf(run.err);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      "fixtures: tests/fixtures/events/item-broken.json does not match example.item.created v1 at data.state: ",
    );
    expect(run.err.endsWith("\n")).toBe(true);
  });

  it("fails an event of a type and version no published schema has, and says what is published", async () => {
    const root = await project(fixture("item-v2.json", { ...created, version: 2 }));
    const run = await runFixtureCheck(root, publishedFolder);
    expect(run.code).toBe(1);
    expect(run.out).toBe("");
    expect(run.err).toBe(
      "fixtures: tests/fixtures/events/item-v2.json is example.item.created v2, and no schema in contract/published/ is. It publishes: example.item.changed v1, example.item.created v1.\n",
    );
  });

  it("fails an event the service never published, such as one the fixture producer makes", async () => {
    const person = createFixtureProducer().created(1, { name: "Ada", email: "ada@example.test" });
    const run = await runFixtureCheck(
      await project(fixture("person.json", person)),
      publishedFolder,
    );
    expect(run.code).toBe(1);
    expect(run.err).toContain(
      "fixtures: tests/fixtures/events/person.json is fixture.person.created v1, and no schema in contract/published/ is.",
    );
  });

  it("says it publishes nothing when no schema is published", async () => {
    const root = await project({
      ...Object.fromEntries(Object.keys(publishedFiles()).map((path) => [path, null])),
      ...fixture("item-created.json", created),
    });
    const run = await runFixtureCheck(root, publishedFolder);
    expect(run.err).toBe(
      "fixtures: tests/fixtures/events/item-created.json is example.item.created v1, and no schema in contract/published/ is. It publishes: nothing.\n",
    );
  });

  it("names every field that is wrong, once, and every fixture that has one, in the order of their paths", async () => {
    const root = await project({
      ...fixture("b.json", { ...created, id: "nope", subject: { ...created.subject, seq: 0 } }),
      ...fixture("a.json", { ...created, occurredAt: "yesterday" }),
      ...fixture("c.json", created),
    });
    const run = await runFixtureCheck(root, publishedFolder);
    const lines = linesOf(run.err);
    expect(run.code).toBe(1);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("tests/fixtures/events/a.json does not match");
    expect(lines[0]).toContain(" at occurredAt: ");
    expect(lines[1]).toContain("tests/fixtures/events/b.json does not match");
    expect(lines[1]).toContain(" at id: ");
    expect(lines[2]).toContain("tests/fixtures/events/b.json does not match");
    expect(lines[2]).toContain(" at subject.seq: ");
  });

  it("names a field once when it breaks two rules, by the first of them", () => {
    const table = tableOf([
      {
        type: "thing.made",
        version: 1,
        schema: {
          type: "object",
          required: ["type", "version", "name"],
          properties: {
            type: { const: "thing.made" },
            version: { const: 1 },
            name: { type: "string", minLength: 5, pattern: "^a" },
          },
        },
      },
    ]);
    const findings = findingsOf(
      "thing.json",
      { type: "thing.made", version: 1, name: "b" },
      table,
      publishedFolder,
    );
    expect(findings).toEqual([
      "thing.json does not match thing.made v1 at name: Too small: expected string to have >=5 characters",
    ]);
  });

  it("lists what is published in order of name and version, whatever order the schemas came in", () => {
    const open = { type: "object" };
    const table = tableOf([
      { type: "b.thing", version: 2, schema: open },
      { type: "b.thing", version: 1, schema: open },
      { type: "a.thing", version: 1, schema: open },
    ]);
    expect(findingsOf("x.json", { type: "c.thing", version: 1 }, table, publishedFolder)).toEqual([
      "x.json is c.thing v1, and no schema in contract/published/ is. It publishes: a.thing v1, b.thing v1, b.thing v2.",
    ]);
  });

  it("fails an envelope with no type or version, and one that is not an object", async () => {
    const root = await project({
      ...fixture("no-version.json", { type: "example.item.created" }),
      ...fixture("no-type.json", { version: 1 }),
      ...fixture("list.json", []),
    });
    const run = await runFixtureCheck(root, publishedFolder);
    expect(run.code).toBe(1);
    expect(run.err).toBe(
      [
        "fixtures: tests/fixtures/events/list.json has no type and version, so no published schema can be chosen for it.",
        "fixtures: tests/fixtures/events/no-type.json has no type and version, so no published schema can be chosen for it.",
        "fixtures: tests/fixtures/events/no-version.json has no type and version, so no published schema can be chosen for it.",
        "",
      ].join("\n"),
    );
  });

  it("fails a fixture that is not JSON, naming it", async () => {
    const run = await runFixtureCheck(
      await project(fixture("text.json", "{ not json")),
      publishedFolder,
    );
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/^fixtures: tests\/fixtures\/events\/text\.json is not JSON: .+\n$/u);
  });

  it("reads a fixture in a folder of the fixtures folder, and leaves a file that is not JSON alone", async () => {
    const root = await project({
      ...fixture("deep/er/item.json", { ...created, id: "nope" }),
      ...fixture("README.md", "not an event"),
    });
    const run = await runFixtureCheck(root, publishedFolder);
    expect(run.code).toBe(1);
    expect(run.err).toContain(
      "fixtures: tests/fixtures/events/deep/er/item.json does not match example.item.created v1 at id: ",
    );
    expect(linesOf(run.err)).toHaveLength(1);
  });

  it("names a published file that is not a JSON Schema, and still checks the others", async () => {
    const root = await project({
      "contract/published/example.item.changed.v1.json": "[]",
      "contract/published/example.item.created.v2.json": "{ not json",
      ...fixture("item-created.json", created),
    });
    const run = await runFixtureCheck(root, publishedFolder);
    expect(run.code).toBe(1);
    const lines = linesOf(run.err);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      "fixtures: contract/published/example.item.changed.v1.json cannot be read as a schema: Error: A JSON Schema is an object.",
    );
    expect(lines[1]).toMatch(
      /^fixtures: contract\/published\/example\.item\.created\.v2\.json cannot be read as a schema: SyntaxError: .+/u,
    );
  });

  it.each(["[]", "null", "7", '"text"', "true"])(
    "says a published file that holds %s is not a JSON Schema, a schema being an object",
    async (text) => {
      const run = await runFixtureCheck(
        await project({ "contract/published/thing.made.v1.json": text }),
        publishedFolder,
      );
      expect(run).toEqual({
        code: 1,
        out: "",
        err: "fixtures: contract/published/thing.made.v1.json cannot be read as a schema: Error: A JSON Schema is an object.\n",
      });
    },
  );

  it("refuses to make a table of a schema that is not an object", () => {
    expect(() => tableOf([{ type: "thing.made", version: 1, schema: null }])).toThrow(
      "A JSON Schema is an object.",
    );
  });

  it("reads a version of more than one digit, and leaves a file that is no version's alone", async () => {
    const schema = JSON.stringify({
      type: "object",
      required: ["type", "version"],
      properties: { type: { const: "thing.made" }, version: { const: 12 } },
    });
    const root = await project({
      ...Object.fromEntries(Object.keys(publishedFiles()).map((path) => [path, null])),
      "contract/published/thing.made.v12.json": schema,
      "contract/published/notes.json": "{ not json",
      "contract/published/thing.made.v.json": "{ not json",
      "contract/published/thing.made.v1.jsonb.json": "{ not json",
      "contract/published/odd\nthing.made.v2.json": "{ not json",
      ...fixture("thing.json", { type: "thing.made", version: 12 }),
    });
    const run = await runFixtureCheck(root, publishedFolder);
    expect(run.err).toBe("");
    expect(run.out).toBe("fixtures: event fixtures checked against contract/published/: 1\n");
  });

  it("passes, and says there was nothing to check, for a package with no fixtures", async () => {
    const run = await runFixtureCheck(await project(), publishedFolder);
    expect(run).toEqual({
      code: 0,
      out: "fixtures: no event fixtures under tests/fixtures/events/\n",
      err: "",
    });
  });

  it("counts the fixtures it checked", async () => {
    const root = await project({
      ...fixture("a.json", created),
      ...fixture("b.json", created),
    });
    const run = await runFixtureCheck(root, publishedFolder);
    expect(run).toEqual({
      code: 0,
      out: "fixtures: event fixtures checked against contract/published/: 2\n",
      err: "",
    });
  });
});

/** A service folder: `files` as `project` writes them, and a `kit.config.ts` naming the published folder. */
const service = async (
  files: Readonly<Record<string, string | null>>,
  folder = publishedFolder,
): Promise<string> => {
  const root = fileURLToPath(await project(files));
  await writeFile(
    join(root, "kit.config.ts"),
    `export const kitConfig = {
api: {},
events: { schemas: {}, publishedFolder: ${JSON.stringify(folder)} },
smoke: {},
registry: { repository: "acme/registry", owner: "acme" },
};
`,
  );
  return root;
};

describe("the check-fixtures command, as a process", () => {
  it("passes over the fixtures of the service it runs in, and says how many it checked", async () => {
    const root = await service(fixture("item-created.json", created));
    const run = serviceKit("check-fixtures", [], { cwd: root });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("fixtures: event fixtures checked against contract/published/: 1\n");
    expect(run.status).toBe(0);
  });

  it("exits 1, naming the fixture, when one does not match", async () => {
    const root = await service(fixture("item-created.json", { ...created, id: "nope" }));
    const run = serviceKit("check-fixtures", [], { cwd: root });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(
      "fixtures: tests/fixtures/events/item-created.json does not match example.item.created v1 at id: ",
    );
  });

  it("reads the published schemas from the folder the config names", async () => {
    const root = await service(
      {
        ...Object.fromEntries(Object.keys(publishedFiles()).map((path) => [path, null])),
        ...Object.fromEntries(
          Object.entries(publishedFiles()).map(([path, text]) => [
            path.replace("contract/published/", "schemas/"),
            text,
          ]),
        ),
        ...fixture("item-created.json", created),
      },
      "schemas",
    );
    const run = serviceKit("check-fixtures", [], { cwd: root });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("fixtures: event fixtures checked against schemas/: 1\n");
    expect(run.status).toBe(0);
  });
});

describe("the check-fixtures run, as the CLI calls it", () => {
  it("checks the fixtures of the root it is given, not of the folder it runs in, and says how many", async () => {
    const root = await service(fixture("item-created.json", created));
    expect(await captured(() => runCheckFixtures([], root))).toEqual({
      code: 0,
      stdout: "fixtures: event fixtures checked against contract/published/: 1\n",
      stderr: "",
    });
  });

  it("writes what is wrong with a fixture to the error stream, and returns 1", async () => {
    const root = await service(fixture("item-created.json", { ...created, id: "nope" }));
    const ran = await captured(() => runCheckFixtures([], root));
    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(
      "fixtures: tests/fixtures/events/item-created.json does not match example.item.created v1 at id: ",
    );
  });
});
