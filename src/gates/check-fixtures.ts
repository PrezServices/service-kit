import { glob, readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { fail, ok, type Result } from "../core/shared/result.ts";
import { loadKitConfig } from "../lib/kit-config.ts";

/** Where the event envelope fixtures live, in this package and in every service made from it. */
export const fixturesFolder = "tests/fixtures/events";

/** What a run printed, and the exit code it ends with. */
export interface FixtureRun {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** The schema of each published version of each event, by `<type> v<N>`. */
export type SchemaTable = ReadonlyMap<string, z.ZodType>;

/** A published event schema, with the type and version its file is named for. */
export interface SchemaFile {
  readonly type: string;
  readonly version: number;
  readonly schema: unknown;
}

const schemaKey = (type: string, version: number): string => `${type} v${version}`;

const byText = (left: string, right: string): number => left.localeCompare(right, "en");

/** A JSON Schema document, which `z.fromJSONSchema` reads. Anything but an object is not one. */
const SchemaDocument = z.custom<z.core.JSONSchema.JSONSchema>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value),
);

/** What picks a schema for an envelope: the event type and its version. */
const Header = z.looseObject({ type: z.string(), version: z.number() });

/** `document` as a zod schema. It throws when `document` is not a JSON Schema. */
const schemaOf = (document: unknown): z.ZodType => {
  const parsed = SchemaDocument.safeParse(document);
  if (!parsed.success) {
    throw new Error("A JSON Schema is an object.");
  }
  return z.fromJSONSchema(parsed.data);
};

/** The files as a table. It throws when a file's schema cannot be read. */
export const tableOf = (files: readonly SchemaFile[]): SchemaTable =>
  new Map(files.map(({ type, version, schema }) => [schemaKey(type, version), schemaOf(schema)]));

/**
 * Why `value`, the envelope in the fixture called `name`, is not an event of the table: nothing
 * when it matches the schema of its own type and version. A field is named once, by the first thing
 * wrong with it, so a value that fails two rules of one field reads as one finding. `publishedFolder`
 * is where the table's files are, which a finding names.
 */
export const findingsOf = (
  name: string,
  value: unknown,
  table: SchemaTable,
  publishedFolder: string,
): string[] => {
  const header = Header.safeParse(value);
  if (!header.success) {
    return [`${name} has no type and version, so no published schema can be chosen for it.`];
  }
  const { type, version } = header.data;
  const schema = table.get(schemaKey(type, version));
  if (schema === undefined) {
    const known = [...table.keys()].toSorted(byText);
    return [
      `${name} is ${schemaKey(type, version)}, and no schema in ${publishedFolder}/ is. It publishes: ${known.join(", ") || "nothing"}.`,
    ];
  }
  const result = schema.safeParse(value);
  if (result.success) {
    return [];
  }
  const first = new Map<string, string>();
  for (const { path, message } of result.error.issues) {
    const field = path.join(".");
    if (!first.has(field)) {
      first.set(field, message);
    }
  }
  return [...first].map(
    ([field, message]) =>
      `${name} does not match ${schemaKey(type, version)} at ${field}: ${message}`,
  );
};

const publishedName = /^(?<type>.+)\.v(?<version>\d+)\.json$/u;

const readJson = async (url: URL): Promise<Result<unknown, string>> => {
  try {
    return ok(JSON.parse(await readFile(url, "utf8")) as unknown);
  } catch (error) {
    return fail(String(error));
  }
};

/** The names of the files `pattern` matches in `folder`, in order, or none when there is no such folder. */
const namesIn = async (folder: URL, pattern: string): Promise<string[]> => {
  const names: string[] = [];
  for await (const name of glob(pattern, { cwd: fileURLToPath(folder) })) {
    names.push(name);
  }
  return names.toSorted(byText);
};

/** The schema in the published file `name`, by its key, or why the file is not one. A file named for no version is not one. */
const loadPublished = async (
  folder: URL,
  publishedFolder: string,
  name: string,
): Promise<Result<readonly [string, z.ZodType], string>[]> => {
  const { type, version } = publishedName.exec(name)?.groups ?? {};
  if (type === undefined) {
    return [];
  }
  const read = await readJson(new URL(name, folder));
  const unreadable = (why: string): Result<never, string> =>
    fail(`${publishedFolder}/${name} cannot be read as a schema: ${why}`);
  if (!read.ok) {
    return [unreadable(read.error)];
  }
  try {
    return [ok([schemaKey(type, Number(version)), schemaOf(read.value)] as const)];
  } catch (error) {
    return [unreadable(String(error))];
  }
};

/** The published schemas of the package at `root`, and a line for each file of them that is not a schema. */
const readPublished = async (
  root: URL,
  publishedFolder: string,
): Promise<{ readonly table: SchemaTable; readonly problems: string[] }> => {
  const folder = new URL(`${publishedFolder}/`, root);
  const loaded = (
    await Promise.all(
      (await namesIn(folder, "*.json")).map((name) => loadPublished(folder, publishedFolder, name)),
    )
  ).flat();
  return {
    table: new Map(loaded.flatMap((entry) => (entry.ok ? [entry.value] : []))),
    problems: loaded.flatMap((entry) => (entry.ok ? [] : [entry.error])),
  };
};

/**
 * Holds every event envelope under `tests/fixtures/events/` to the published schema of its type and
 * version, `<publishedFolder>/<type>.v<N>.json`. A fixture fails, naming its path and the first
 * thing wrong at each field, when it does not match, and when no published schema has its type and
 * version, so a fixture of an event the service no longer publishes cannot stay. `root` is the
 * package, and `publishedFolder` is where its published schemas are, relative to it.
 */
export const runFixtureCheck = async (root: URL, publishedFolder: string): Promise<FixtureRun> => {
  const published = await readPublished(root, publishedFolder);
  const folder = new URL(`${fixturesFolder}/`, root);
  const names = await namesIn(folder, "**/*.json");
  const ofFixtures = await Promise.all(
    names.map(async (name) => {
      const path = `${fixturesFolder}/${name}`;
      const value = await readJson(new URL(name, folder));
      return value.ok
        ? findingsOf(path, value.value, published.table, publishedFolder)
        : [`${path} is not JSON: ${value.error}`];
    }),
  );
  const findings = [...published.problems, ...ofFixtures.flat()];
  if (findings.length > 0) {
    return { code: 1, out: "", err: findings.map((finding) => `fixtures: ${finding}\n`).join("") };
  }
  const out =
    names.length === 0
      ? `fixtures: no event fixtures under ${fixturesFolder}/\n`
      : `fixtures: event fixtures checked against ${publishedFolder}/: ${names.length}\n`;
  return { code: 0, out, err: "" };
};

/** `service-kit check-fixtures`: the fixtures of the service at `root`, against what its `kit.config.ts` publishes. */
export const run = async (_argv: readonly string[], root: string): Promise<number> => {
  const { events } = await loadKitConfig(root);
  const ran = await runFixtureCheck(pathToFileURL(`${root}/`), events.publishedFolder);
  process.stdout.write(ran.out);
  process.stderr.write(ran.err);
  return ran.code;
};
