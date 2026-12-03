import { readdirSync } from "node:fs";
import { join } from "node:path";
import { cruise, type ICruiseOptions } from "dependency-cruiser";
import extractDepcruiseConfig from "dependency-cruiser/config-utl/extract-depcruise-config";

interface Violation {
  readonly rule: string;
  readonly from: string;
  readonly to: string;
  readonly comment: string;
}

export interface BoundaryReport {
  readonly violations: readonly Violation[];
  readonly cruised: number;
  /** Files on disk that dependency-cruiser did not cruise. A parser that skips them would pass any break. */
  readonly uncruised: readonly string[];
}

/** The file at the root of a service that holds its rules: `forbidden` and `options`. */
export const configFile = ".dependency-cruiser.mjs";

const tsFilesUnder = (baseDir: string, folder: string): string[] =>
  readdirSync(join(baseDir, folder), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name).slice(baseDir.length + 1))
    .filter((path) => !path.split("/").includes("node_modules"));

/**
 * Cruises `folders` of `baseDir` against the rules in `configPath`, the `.dependency-cruiser.mjs` of `baseDir`
 * unless another file is named.
 */
export const runBoundaries = async (
  baseDir: string,
  folders: readonly string[],
  overrides: ICruiseOptions = {},
  configPath: string = join(baseDir, configFile),
): Promise<BoundaryReport> => {
  const { forbidden, options } = await extractDepcruiseConfig(configPath);
  const { output } = await cruise(
    [...folders],
    {
      ...options,
      ...overrides,
      baseDir,
      validate: true,
      ...(forbidden && { ruleSet: { forbidden } }),
    },
    {},
  );
  if (typeof output === "string") {
    throw new TypeError("dependency-cruiser returned text instead of a result");
  }
  const comments = new Map((forbidden ?? []).map((rule) => [rule.name, rule.comment ?? ""]));
  const cruisedSources = new Set(output.modules.map((module) => module.source));
  const onDisk = folders.flatMap((folder) => tsFilesUnder(baseDir, folder));
  return {
    violations: output.summary.violations.map((violation) => ({
      rule: violation.rule.name,
      from: violation.from,
      to: violation.to,
      comment: comments.get(violation.rule.name) ?? "",
    })),
    cruised: onDisk.filter((path) => cruisedSources.has(path)).length,
    uncruised: onDisk.filter((path) => !cruisedSources.has(path)),
  };
};
