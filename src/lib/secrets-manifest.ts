import { z } from "zod";

/**
 * The secrets a Worker reads, as `secrets.json` lists them, and the check that the list is whole:
 * every secret the code reads is listed, every row is read, `wrangler.jsonc` requires the same
 * ones, and the README says which the operator sets by hand.
 *
 * "The secrets the code reads" is not written down a second time. It is the names the Worker reads
 * from its environment (the keys of the schema in `config.ts`) minus the bindings and variables
 * `wrangler.jsonc` declares, because what is left can only come from `wrangler secret put`.
 */

/** Who sets a secret. `generated` is `make bootstrap`, `manual` is the operator. */
const sources = ["generated", "manual"] as const;

const Row = z.strictObject({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
  usedBy: z.string().min(1),
  required: z.boolean(),
  source: z.string(),
});

const Manifest = z.strictObject({ secrets: z.array(Row) });

/** One row of `secrets.json`. `source` is any text until `manifestProblems` has judged it. */
export type SecretRow = z.infer<typeof Row>;

/** The rows `make bootstrap` sets. */
export const generatedSecrets = (rows: readonly SecretRow[]): readonly SecretRow[] =>
  rows.filter((row) => row.source === "generated");

/** The rows the operator sets, which the README lists with their commands. */
export const manualSecrets = (rows: readonly SecretRow[]): readonly SecretRow[] =>
  rows.filter((row) => row.source === "manual");

/** The manifest's rows, or what is wrong with the file when it has none to give. */
export type ParsedManifest =
  | { readonly rows: readonly SecretRow[]; readonly problems: readonly string[] }
  | { readonly rows: undefined; readonly problems: readonly string[] };

/**
 * Reads `secrets.json`. A file that is not the shape gives no rows. A file of the right shape gives
 * its rows and the problems with them: a name listed twice, and a `source` that is neither
 * `generated` nor `manual`.
 */
export const parseManifest = (text: string): ParsedManifest => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return {
      rows: undefined,
      problems: [
        `secrets.json is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  const parsed = Manifest.safeParse(json);
  if (!parsed.success) {
    return {
      rows: undefined,
      problems: parsed.error.issues.map(
        (issue) =>
          `secrets.json is not { "secrets": [...] } with a name, usedBy, required and source in each row: ${issue.path.join(".")}: ${issue.message}`,
      ),
    };
  }
  const rows = parsed.data.secrets;
  const problems: string[] = [];
  for (const [at, row] of rows.entries()) {
    if (rows.findIndex((other) => other.name === row.name) !== at) {
      problems.push(`secrets.json lists the secret ${row.name} more than once.`);
    }
    if (!(sources as readonly string[]).includes(row.source)) {
      problems.push(
        `secrets.json row ${row.name} has source "${row.source}". The source must be "generated" or "manual".`,
      );
    }
  }
  return { rows, problems };
};

/** Every `binding` key at any depth, which is how Wrangler names what a Worker reads. */
const bindingKeys = (node: unknown, found: Set<string>): void => {
  // An array is an object whose keys are its places, so this walks arrays too.
  if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      if (key === "binding" && typeof value === "string") {
        found.add(value);
      }
      bindingKeys(value, found);
    }
  }
};

const Names = z.array(z.looseObject({ name: z.string() }));

const Declared = z.looseObject({
  ratelimits: Names.optional(),
  durable_objects: z.looseObject({ bindings: Names.optional() }).optional(),
  vars: z.record(z.string(), z.unknown()).optional(),
  secrets: z.looseObject({ required: z.array(z.string()).optional() }).optional(),
});

/**
 * What `wrangler.jsonc` declares that is not a secret: each `binding` (D1, version metadata, a
 * service and the rest), each rate limiter's `name`, each Durable Object binding's `name`, and each
 * variable. `config` is the parsed file.
 */
export const nonSecretBindings = (config: unknown): Set<string> => {
  const found = new Set<string>();
  bindingKeys(config, found);
  const declared = Declared.safeParse(config);
  if (declared.success) {
    for (const limiter of declared.data.ratelimits ?? []) {
      found.add(limiter.name);
    }
    for (const binding of declared.data.durable_objects?.bindings ?? []) {
      found.add(binding.name);
    }
    for (const name of Object.keys(declared.data.vars ?? {})) {
      found.add(name);
    }
  }
  return found;
};

/** The names `wrangler.jsonc` lists in `secrets.required`, which `wrangler deploy` insists are set. */
export const requiredSecretNames = (config: unknown): readonly string[] => {
  const declared = Declared.safeParse(config);
  return declared.success ? (declared.data.secrets?.required ?? []) : [];
};

const sectionTitle = "Deploying for the first time";
const listTitle = "Manual secrets";

/** What the README's "Manual secrets" list gives, or `undefined` when it has no such list. */
export interface ReadmeSecrets {
  /** The names, in the order the README gives them. */
  readonly names: readonly string[];
  /** The names whose line does not give its `wrangler secret put <name>` command. */
  readonly withoutCommand: readonly string[];
  /** Whether the list says "None.". */
  readonly saysNone: boolean;
}

/**
 * Whether the list item gives the command `wrangler secret put <name>`. The command for a longer
 * name, such as `wrangler secret put KEY_TWO` for `KEY`, is not it.
 */
const givesCommand = (item: { readonly name: string; readonly line: string }): boolean =>
  item.line
    .split(`wrangler secret put ${item.name}`)
    .slice(1)
    .some((after) => !/^[A-Za-z0-9_]/u.test(after));

/**
 * Reads the list under the heading "Manual secrets", inside the section "Deploying for the first
 * time". A secret is a list item that starts with its name in backticks. The list says "None." on a
 * line of its own when the operator sets none.
 */
export const readmeSecrets = (readme: string): ReadmeSecrets | undefined => {
  const lines = readme.split("\n");
  const sectionAt = lines.findIndex((line) => line.trimEnd() === `## ${sectionTitle}`);
  if (sectionAt === -1) {
    return undefined;
  }
  const afterSection = lines.slice(sectionAt + 1);
  const sectionEnd = afterSection.findIndex((line) => /^#{1,2} /u.test(line));
  const section = sectionEnd === -1 ? afterSection : afterSection.slice(0, sectionEnd);
  const listAt = section.findIndex(
    (line) => /^#{3,} (.*)/u.exec(line)?.[1]?.trimEnd() === listTitle,
  );
  if (listAt === -1) {
    return undefined;
  }
  const afterList = section.slice(listAt + 1);
  const listEnd = afterList.findIndex((line) => /^#{1,6} /u.test(line));
  const list = listEnd === -1 ? afterList : afterList.slice(0, listEnd);
  const items = list.flatMap((line) => {
    const name = /^- `([^`]+)`/u.exec(line)?.[1];
    return name === undefined ? [] : [{ name, line }];
  });
  return {
    names: items.map((item) => item.name),
    withoutCommand: items.filter((item) => !givesCommand(item)).map((item) => item.name),
    saysNone: list.some((line) => line.trim() === "None."),
  };
};

const readmeProblems = (readme: string, manual: readonly SecretRow[]): string[] => {
  const listed = readmeSecrets(readme);
  if (listed === undefined) {
    return [`README.md has no "${listTitle}" list under "${sectionTitle}".`];
  }
  const problems: string[] = [];
  const manualNames = manual.map((row) => row.name);
  for (const name of manualNames) {
    if (!listed.names.includes(name)) {
      problems.push(
        `secrets.json has the manual secret ${name}, but the README list does not give it.`,
      );
    }
  }
  for (const name of listed.names) {
    if (!manualNames.includes(name)) {
      problems.push(
        `The README lists the manual secret ${name}, but secrets.json has no manual row for it.`,
      );
    }
  }
  for (const name of listed.withoutCommand) {
    if (manualNames.includes(name)) {
      problems.push(
        `The README line for the manual secret ${name} does not give its command, wrangler secret put ${name}.`,
      );
    }
  }
  if (manual.length === 0 && !listed.saysNone) {
    problems.push(`secrets.json has no manual secrets, so the README list must say "None."`);
  }
  if (manual.length > 0 && listed.saysNone) {
    problems.push(
      `The README list says "None.", but secrets.json has the manual secrets ${manualNames.join(", ")}.`,
    );
  }
  return problems;
};

/** What `checkSecrets` reads. */
export interface SecretInputs {
  /** The text of `secrets.json`. */
  readonly manifest: string;
  /** Every name the Worker reads from its environment: the keys of the schema in `config.ts`. */
  readonly codeReads: readonly string[];
  /** `wrangler.jsonc`, parsed. */
  readonly wrangler: unknown;
  /** The text of `README.md`. */
  readonly readme: string;
}

const difference = (left: readonly string[], right: readonly string[]): string[] =>
  left.filter((name) => !right.includes(name));

/**
 * What is wrong with the secrets, one sentence each, naming the secret: a secret the code reads that
 * the manifest does not list, a row the code never reads, a row for a name `wrangler.jsonc` declares
 * as something else, a `source` that is neither `generated` nor `manual`, a `secrets.required` in
 * `wrangler.jsonc` that is not the manifest's required rows, and a README list that is not the
 * manifest's manual rows.
 */
export const checkSecrets = (inputs: SecretInputs): string[] => {
  const parsed = parseManifest(inputs.manifest);
  if (parsed.rows === undefined) {
    return [...parsed.problems];
  }
  const { rows } = parsed;
  const problems = [...parsed.problems];
  const declared = nonSecretBindings(inputs.wrangler);
  const listed = rows.map((row) => row.name);
  const readSecrets = inputs.codeReads.filter((name) => !declared.has(name));
  for (const name of difference(readSecrets, listed)) {
    problems.push(`The code reads the secret ${name}, but secrets.json does not list it.`);
  }
  for (const name of difference(listed, inputs.codeReads)) {
    problems.push(`secrets.json lists the secret ${name}, but the code never reads it.`);
  }
  for (const name of listed.filter((entry) => declared.has(entry))) {
    problems.push(
      `secrets.json lists ${name}, but wrangler.jsonc declares ${name} as a binding or a variable, not a secret.`,
    );
  }
  const required = rows.filter((row) => row.required).map((row) => row.name);
  const wranglerRequired = requiredSecretNames(inputs.wrangler);
  for (const name of difference(required, wranglerRequired)) {
    problems.push(
      `secrets.json marks ${name} required, but secrets.required in wrangler.jsonc does not list it.`,
    );
  }
  for (const name of difference(wranglerRequired, required)) {
    problems.push(
      `secrets.required in wrangler.jsonc lists ${name}, but secrets.json does not mark it required.`,
    );
  }
  return [...problems, ...readmeProblems(inputs.readme, manualSecrets(rows))];
};
