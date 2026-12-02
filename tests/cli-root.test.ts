import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { configFile, findServiceRoot } from "../src/cli/root.ts";

const made: string[] = [];

afterAll(() => {
  for (const folder of made) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A folder under the system temp folder, with the real path of it, so a comparison does not trip on a symlink. */
const folder = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "service-kit-root-")));
  made.push(path);
  return path;
};

const service = (): string => {
  const root = folder();
  writeFileSync(join(root, configFile), "export const kitConfig = {};\n");
  return root;
};

describe("the service root", () => {
  it("is named by the config file the service keeps at its root", () => {
    expect(configFile).toBe("kit.config.ts");
  });

  it("is the folder the command runs in when that folder holds the config", () => {
    const root = service();
    expect(findServiceRoot(root)).toBe(root);
  });

  it("is the nearest folder above the current one that holds the config", () => {
    const root = service();
    const deep = join(root, "src", "runtime", "workers");
    mkdirSync(deep, { recursive: true });
    expect(findServiceRoot(deep)).toBe(root);
  });

  it("is the inner service when one service sits inside another", () => {
    const outer = service();
    const inner = join(outer, "packages", "inner");
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(inner, configFile), "export const kitConfig = {};\n");
    expect(findServiceRoot(join(inner, "src"))).toBe(inner);
    expect(findServiceRoot(join(outer, "packages"))).toBe(outer);
  });

  it("is undefined outside every service", () => {
    expect(findServiceRoot(folder())).toBeUndefined();
  });

  it("is undefined at the top of the file system", () => {
    expect(findServiceRoot("/")).toBeUndefined();
  });

  it("does not take a folder named like the config for the config", () => {
    const root = folder();
    mkdirSync(join(root, configFile));
    expect(findServiceRoot(root)).toBeUndefined();
  });
});
