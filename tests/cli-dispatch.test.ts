import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type Command, commands } from "../src/cli/commands.ts";
import { dispatch, helpText, type Io } from "../src/cli/dispatch.ts";

const made: string[] = [];

afterAll(() => {
  for (const folder of made) {
    rmSync(folder, { recursive: true, force: true });
  }
});

const folder = (withConfig: boolean): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "service-kit-dispatch-")));
  made.push(path);
  if (withConfig) {
    writeFileSync(join(path, "kit.config.ts"), "export const kitConfig = {};\n");
  }
  return path;
};

/** The streams of one run, as the text each was given. */
const capture = (): { io: Io; out: () => string; err: () => string } => {
  let out = "";
  let err = "";
  return {
    io: {
      out: (text) => {
        out += text;
      },
      err: (text) => {
        err += text;
      },
    },
    out: () => out,
    err: () => err,
  };
};

interface Call {
  readonly argv: readonly string[];
  readonly root: string;
}

/** A table of two commands that record how they were called, and a third that is never loaded. */
const table = (calls: Call[]): Command[] => [
  {
    name: "alpha",
    summary: "Does the first thing",
    load: () =>
      Promise.resolve({
        run: (argv, root) => {
          calls.push({ argv, root });
          return 0;
        },
      }),
  },
  {
    name: "longer-name",
    summary: "Does the second thing",
    load: () =>
      Promise.resolve({
        run: (argv, root) => {
          calls.push({ argv, root });
          return 7;
        },
      }),
  },
  {
    name: "never",
    summary: "Is never run",
    load: () => Promise.reject(new Error("loaded a command that was not asked for")),
  },
];

describe("the help text", () => {
  it("lists every command with its summary, one per line, in table order", () => {
    const lines = helpText(table([])).split("\n");
    const alpha = lines.findIndex((line) => line.startsWith("  alpha "));
    const longer = lines.findIndex((line) => line.startsWith("  longer-name "));
    const never = lines.findIndex((line) => line.startsWith("  never "));
    expect(alpha).toBeGreaterThan(-1);
    expect(longer).toBe(alpha + 1);
    expect(never).toBe(longer + 1);
    expect(lines[alpha]).toBe("  alpha        Does the first thing");
    expect(lines[longer]).toBe("  longer-name  Does the second thing");
  });

  it("says where a command looks for its service and how to get the help of one command", () => {
    const text = helpText(table([]));
    expect(text).toContain("Usage: service-kit <command> [options]");
    expect(text).toContain("kit.config.ts");
    expect(text).toContain("service-kit <command> --help");
  });

  it("lists every command of the real table", () => {
    const text = helpText(commands);
    for (const command of commands) {
      expect(text).toContain(`  ${command.name} `);
      expect(text).toContain(command.summary);
    }
  });
});

describe("the real command table", () => {
  it("names each command once, in lower case with dashes", () => {
    const names = commands.map((command) => command.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name).toMatch(/^[a-z][a-z0-9-]*$/u);
    }
  });

  it("gives each command a one-line summary", () => {
    for (const command of commands) {
      expect(command.summary.trim()).not.toBe("");
      expect(command.summary).not.toContain("\n");
    }
  });
});

describe("dispatch", () => {
  it.each([
    ["--help", true],
    ["--help", false],
    ["-h", true],
    ["-h", false],
    ["help", true],
    ["help", false],
  ])(
    "prints the help and returns 0 for %s, with a service above the folder: %s",
    async (word, inside) => {
      const seen = capture();
      const code = await dispatch([word], folder(inside), seen.io, table([]));
      expect(code).toBe(0);
      expect(seen.out()).toBe(helpText(table([])));
      expect(seen.err()).toBe("");
    },
  );

  it("prints the help to stderr and returns 2 for no command", async () => {
    const seen = capture();
    const code = await dispatch([], folder(true), seen.io, table([]));
    expect(code).toBe(2);
    expect(seen.err()).toBe(helpText(table([])));
    expect(seen.out()).toBe("");
  });

  it("names an unknown command, lists the real ones and returns 2", async () => {
    const seen = capture();
    const code = await dispatch(["nope"], folder(true), seen.io, table([]));
    expect(code).toBe(2);
    expect(seen.err()).toContain('service-kit: unknown command "nope".');
    expect(seen.err()).toContain("  alpha ");
    expect(seen.out()).toBe("");
  });

  it("runs the named command with the rest of the command line and the service root", async () => {
    const calls: Call[] = [];
    const root = folder(true);
    const seen = capture();
    const code = await dispatch(["alpha", "--flag", "value"], root, seen.io, table(calls));
    expect(code).toBe(0);
    expect(calls).toEqual([{ argv: ["--flag", "value"], root }]);
  });

  it("returns the exit code of the command", async () => {
    const calls: Call[] = [];
    const code = await dispatch(["longer-name"], folder(true), capture().io, table(calls));
    expect(code).toBe(7);
    expect(calls).toHaveLength(1);
  });

  it("finds the root above the folder the command runs in", async () => {
    const calls: Call[] = [];
    const root = folder(true);
    const inner = join(root, "src");
    await dispatch(["alpha"], inner, capture().io, table(calls));
    expect(calls).toEqual([{ argv: [], root }]);
  });

  it("refuses a command outside a service, says which file is missing and returns 2", async () => {
    const calls: Call[] = [];
    const seen = capture();
    const outside = folder(false);
    const code = await dispatch(["alpha"], outside, seen.io, table(calls));
    expect(code).toBe(2);
    expect(calls).toEqual([]);
    expect(seen.err()).toContain("no kit.config.ts");
    expect(seen.err()).toContain(outside);
  });

  it.each(["--help", "-h"])(
    "lets the options of one command be asked for with %s outside a service",
    async (flag) => {
      const calls: Call[] = [];
      const outside = folder(false);
      const code = await dispatch(["alpha", flag], outside, capture().io, table(calls));
      expect(code).toBe(0);
      expect(calls).toEqual([{ argv: [flag], root: outside }]);
    },
  );

  it("loads only the command it runs", async () => {
    const calls: Call[] = [];
    const code = await dispatch(["alpha"], folder(true), capture().io, table(calls));
    expect(code).toBe(0);
  });
});
