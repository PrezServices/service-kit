import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { type ParseError, parse as parseJsonc } from "jsonc-parser";
import { z } from "zod";
import { checkSecrets } from "../lib/secrets-manifest.ts";

const usage = `Usage: service-kit secrets-check [--root <dir>]

Fails when the secrets the Worker reads, secrets.json, secrets.required in wrangler.jsonc and the
README's "Manual secrets" list disagree. --root is the service's folder, the service root by default.
`;

const Config = z.object({ requiredBindings: z.array(z.string()) });

/** The names the Worker reads, from the schema in `src/runtime/workers/config.ts` of `root`. */
const readNames = async (root: string): Promise<readonly string[]> => {
  const module: unknown = await import(
    pathToFileURL(join(root, "src", "runtime", "workers", "config.ts")).href
  );
  return Config.parse(module).requiredBindings;
};

/** `wrangler.jsonc` parsed, or the reason it is not JSON with comments. */
const readWrangler = (text: string): unknown => {
  const errors: ParseError[] = [];
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    throw new Error(
      `wrangler.jsonc is not valid JSON with comments (${String(errors.length)} errors).`,
    );
  }
  return value;
};

/** The problems with the secrets under `root`, one sentence each. */
const problemsIn = async (root: string): Promise<string[]> => {
  const [manifest, wrangler, readme, codeReads] = await Promise.all([
    readFile(join(root, "secrets.json"), "utf8"),
    readFile(join(root, "wrangler.jsonc"), "utf8"),
    readFile(join(root, "README.md"), "utf8"),
    readNames(root),
  ]);
  return checkSecrets({ manifest, codeReads, wrangler: readWrangler(wrangler), readme });
};

/** `service-kit secrets-check`: 0 when the secrets agree, 1 when they do not, 2 for a wrong command line. */
export const run = async (argv: readonly string[], serviceRoot: string): Promise<number> => {
  let root = serviceRoot;
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { root: { type: "string" }, help: { type: "boolean", short: "h" } },
      strict: true,
    });
    if (values.help === true) {
      process.stdout.write(usage);
      return 0;
    }
    root = resolve(values.root ?? root);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 2;
  }
  const problems = await problemsIn(root).catch((error: unknown) => [
    `secrets-check could not read the service: ${error instanceof Error ? error.message : String(error)}`,
  ]);
  for (const problem of problems) {
    process.stderr.write(`secrets-check: ${problem}\n`);
  }
  if (problems.length > 0) {
    process.stderr.write(`secrets-check: FAIL (${String(problems.length)} refused)\n`);
    return 1;
  }
  process.stdout.write("secrets-check: ok\n");
  return 0;
};
