import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The file that marks the root of a service. */
export const configFile = "kit.config.ts";

const holdsConfig = (folder: string): boolean => {
  try {
    return statSync(join(folder, configFile)).isFile();
  } catch {
    return false;
  }
};

/**
 * The service root for a command run in `start`: the nearest folder at or above `start` that holds
 * `kit.config.ts`, or `undefined` outside any service. Every command gets this one folder, so no
 * command works out a root of its own.
 */
export const findServiceRoot = (start: string): string | undefined => {
  let folder = resolve(start);
  while (true) {
    if (holdsConfig(folder)) {
      return folder;
    }
    const parent = dirname(folder);
    if (parent === folder) {
      return undefined;
    }
    folder = parent;
  }
};
