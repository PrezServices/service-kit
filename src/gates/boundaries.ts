import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cruisedFolders } from "../lib/boundary-rules.ts";
import { runBoundaries } from "../lib/cruise.ts";

const usage = `Usage: service-kit boundaries [--folders <a,b>]

Reads the imports of the service's source folders (src and contract, whichever exist) against the
rules in .dependency-cruiser.mjs at the service root, and fails on each import a rule forbids and on
each .ts file dependency-cruiser did not read.
`;

/** The result of checking `folders` of `root`: the lines to print, and whether anything failed. */
export const check = async (
  root: string,
  folders: readonly string[],
): Promise<{ stdout: string; stderr: string; code: number }> => {
  const report = await runBoundaries(
    root,
    folders.filter((folder) => existsSync(join(root, folder))),
  );
  const lines = [
    ...report.violations.map(
      (violation) =>
        `${violation.rule}: ${violation.from} -> ${violation.to}\n  ${violation.comment}\n`,
    ),
    ...report.uncruised.map(
      (path) =>
        `uncruised: ${path} is on disk but dependency-cruiser did not read it, so its imports are unchecked\n`,
    ),
  ];
  if (report.violations.length > 0 || report.uncruised.length > 0) {
    lines.push(
      `boundaries: FAIL (${String(report.violations.length)} violations, ${String(report.uncruised.length)} uncruised files)\n`,
    );
    return { stdout: "", stderr: lines.join(""), code: 1 };
  }
  return {
    stdout: `boundaries: ${String(report.cruised)} files cruised, no violations\n`,
    stderr: "",
    code: 0,
  };
};

/** `service-kit boundaries`: 0 when no rule is broken, 1 when one is, 2 for a wrong command line. */
export const run = async (argv: readonly string[], root: string): Promise<number> => {
  let folders: readonly string[] = cruisedFolders;
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { folders: { type: "string" }, help: { type: "boolean", short: "h" } },
      strict: true,
    });
    if (values.help === true) {
      process.stdout.write(usage);
      return 0;
    }
    if (values.folders !== undefined) {
      folders = values.folders.split(",");
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 2;
  }
  const result = await check(root, folders);
  process.stderr.write(result.stderr);
  process.stdout.write(result.stdout);
  return result.code;
};
