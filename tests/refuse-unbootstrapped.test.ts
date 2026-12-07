import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  ConfigFileError,
  namespaceId,
  placeholderDatabaseId,
  withDatabase,
  withNamespaces,
} from "../src/lib/worker-ids.ts";
import { type Io, main, refusals, run as runRefuse } from "../src/ops/refuse-unbootstrapped.ts";
import { capturedSync } from "./support/capture.ts";
import { serviceFolder, serviceKit } from "./support/cli.ts";
import { fixtureConfig } from "./support/fixture-config.ts";

const template = fixtureConfig;

/** What `make bootstrap` leaves behind for the template's own Worker name. */
const bootstrapped = withNamespaces(withDatabase(template, "11111111-1111-4111-8111-111111111111"));

const renamed = (text: string, name: string): string =>
  text.replace('"name": "example-service"', `"name": "${name}"`);

describe("refusals", () => {
  it("lets a wrangler.jsonc that bootstrap wrote go", () => {
    expect(refusals(bootstrapped)).toEqual([]);
  });

  it("refuses the template as it is, naming the database id and the namespace id", () => {
    expect(refusals(template)).toEqual([
      `The D1 database DB still has the database_id placeholder ${placeholderDatabaseId}.`,
      "The rate limiter ITEM_CREATE_LIMIT still has the namespace_id placeholder 1001.",
    ]);
  });

  it("refuses a Worker that was renamed after bootstrap, because its database and ids are another Worker's", () => {
    expect(refusals(renamed(bootstrapped, "calendar"))).toEqual([
      'The D1 database_name is "example-service", and the Worker is named "calendar".',
      `The rate limiter ITEM_CREATE_LIMIT has namespace_id "${namespaceId("example-service", "ITEM_CREATE_LIMIT")}", and the Worker "calendar" needs "${namespaceId("calendar", "ITEM_CREATE_LIMIT")}".`,
    ]);
  });

  it("says a file it cannot read is one, instead of failing with a stack", () => {
    expect(refusals("{ nope")).toEqual([
      expect.stringMatching(/^wrangler\.jsonc is not valid JSON with comments: /u),
    ]);
    expect(refusals("{}")).toEqual([
      expect.stringMatching(
        /^wrangler\.jsonc has no Worker name or a section bootstrap cannot read: /u,
      ),
    ]);
  });
});

describe("refusals: what is not a refusal", () => {
  it("turns a ConfigFileError of the check into the refusal it says", () => {
    expect(
      refusals("x", () => {
        throw new ConfigFileError("the file says no");
      }),
    ).toEqual(["the file says no"]);
  });

  it("does not hide a failure of its own: any other error goes up", () => {
    const broken = new TypeError("a bug, not a refusal");
    expect(() =>
      refusals("x", () => {
        throw broken;
      }),
    ).toThrow(broken);
  });

  it("hands the text of the file to the check", () => {
    const seen: string[] = [];
    expect(
      refusals("the text", (text) => {
        seen.push(text);
        return ["one"];
      }),
    ).toEqual(["one"]);
    expect(seen).toEqual(["the text"]);
  });
});

/** The command's surroundings in memory: files by path, and what it wrote. */
const surroundings = (
  files: Readonly<Record<string, string>>,
  cwd = "/svc",
): { readonly io: Io; readonly out: string[]; readonly err: string[]; readonly read: string[] } => {
  const out: string[] = [];
  const err: string[] = [];
  const read: string[] = [];
  return {
    out,
    err,
    read,
    io: {
      cwd,
      read: (path) => {
        read.push(path);
        const text = files[path];
        if (text === undefined) {
          throw new Error(`ENOENT: no such file, open '${path}'`);
        }
        return text;
      },
      stdout: (text) => {
        out.push(text);
      },
      stderr: (text) => {
        err.push(text);
      },
    },
  };
};

describe("main", () => {
  it("reads the wrangler.jsonc of the folder it runs in, says ok and returns 0 for one bootstrap wrote", () => {
    const world = surroundings({ "/svc/wrangler.jsonc": bootstrapped });
    expect(main([], world.io)).toBe(0);
    expect(world.read).toEqual(["/svc/wrangler.jsonc"]);
    expect(world.out).toEqual(["refuse-unbootstrapped: ok\n"]);
    expect(world.err).toEqual([]);
  });

  it("reads the folder --root names instead", () => {
    const world = surroundings({ "/elsewhere/wrangler.jsonc": bootstrapped });
    expect(main(["--root", "/elsewhere"], world.io)).toBe(0);
    expect(world.read).toEqual(["/elsewhere/wrangler.jsonc"]);
  });

  it("names each refusal and then the fix, and returns 1", () => {
    const world = surroundings({ "/svc/wrangler.jsonc": template });
    expect(main([], world.io)).toBe(1);
    expect(world.out).toEqual([]);
    expect(world.err).toEqual([
      `refuse-unbootstrapped: The D1 database DB still has the database_id placeholder ${placeholderDatabaseId}.\n`,
      "refuse-unbootstrapped: The rate limiter ITEM_CREATE_LIMIT still has the namespace_id placeholder 1001.\n",
      "refuse-unbootstrapped: FAIL (2 refused). Run make bootstrap, then commit wrangler.jsonc.\n",
    ]);
  });

  it("returns 1 and says the file could not be read, with the reason, when it is not there", () => {
    const world = surroundings({});
    expect(main([], world.io)).toBe(1);
    expect(world.err).toEqual([
      "refuse-unbootstrapped: wrangler.jsonc could not be read: ENOENT: no such file, open '/svc/wrangler.jsonc'\n",
      "refuse-unbootstrapped: FAIL (1 refused). Run make bootstrap, then commit wrangler.jsonc.\n",
    ]);
  });

  it("says a reason that is not an Error as text", () => {
    const world = surroundings({});
    // Code that is not ours can throw anything; the command must still say why.
    const reason: unknown = "a plain string";
    const io: Io = {
      ...world.io,
      read: () => {
        throw reason;
      },
    };
    expect(main([], io)).toBe(1);
    expect(world.err[0]).toBe(
      "refuse-unbootstrapped: wrangler.jsonc could not be read: a plain string\n",
    );
  });

  it.each([["--help"], ["-h"]])(
    "prints the usage on the standard output for %s and returns 0",
    (flag) => {
      const world = surroundings({});
      expect(main([flag], world.io)).toBe(0);
      expect(world.out).toHaveLength(1);
      expect(world.out[0]).toContain("Usage: service-kit refuse-unbootstrapped [--root <dir>]");
      expect(world.err).toEqual([]);
      expect(world.read).toEqual([]);
    },
  );

  it("returns 2 with the reason and the usage on the standard error for an option it does not know", () => {
    const world = surroundings({});
    expect(main(["--nope"], world.io)).toBe(2);
    expect(world.out).toEqual([]);
    expect(world.err).toHaveLength(1);
    expect(world.err[0]).toContain("Unknown option '--nope'");
    expect(world.err[0]).toContain("\n\nUsage: service-kit refuse-unbootstrapped");
    expect(world.read).toEqual([]);
  });
});

const folders: string[] = [];

afterAll(() => {
  for (const folder of folders) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A service folder that holds `text` as its wrangler.jsonc, or no wrangler.jsonc when `text` is undefined. */
const service = (text?: string): string => {
  const folder = serviceFolder("refuse-unbootstrapped-test-");
  folders.push(folder);
  if (text !== undefined) {
    writeFileSync(join(folder, "wrangler.jsonc"), text);
  }
  return folder;
};

/** Runs the command from `cwd`, a service folder with no `wrangler.jsonc` of its own unless one is given. */
const run = (args: readonly string[], cwd: string = service()) =>
  serviceKit("refuse-unbootstrapped", args, { cwd });

describe("service-kit refuse-unbootstrapped", () => {
  it("prints ok and exits 0 for a wrangler.jsonc that bootstrap wrote", () => {
    expect(run(["--root", service(bootstrapped)])).toEqual({
      status: 0,
      stdout: "refuse-unbootstrapped: ok\n",
      stderr: "",
    });
  });

  it("reads the wrangler.jsonc of the current folder when it is not given a root", () => {
    expect(run([], service(bootstrapped))).toEqual({
      status: 0,
      stdout: "refuse-unbootstrapped: ok\n",
      stderr: "",
    });
  });

  it("names each refusal and the fix, and exits 1, for the template's placeholders", () => {
    expect(run(["--root", service(template)])).toEqual({
      status: 1,
      stdout: "",
      stderr: [
        `refuse-unbootstrapped: The D1 database DB still has the database_id placeholder ${placeholderDatabaseId}.`,
        "refuse-unbootstrapped: The rate limiter ITEM_CREATE_LIMIT still has the namespace_id placeholder 1001.",
        "refuse-unbootstrapped: FAIL (2 refused). Run make bootstrap, then commit wrangler.jsonc.",
        "",
      ].join("\n"),
    });
  });

  it("exits 1 for a Worker whose database and ids are another Worker's", () => {
    const ran = run(["--root", service(renamed(bootstrapped, "calendar"))]);
    expect(ran.status).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(
      'refuse-unbootstrapped: The D1 database_name is "example-service", and the Worker is named "calendar".',
    );
    expect(ran.stderr).toContain(
      "FAIL (2 refused). Run make bootstrap, then commit wrangler.jsonc.",
    );
  });

  it("exits 1, saying it could not read the file, when there is no wrangler.jsonc", () => {
    const ran = run(["--root", service()]);
    expect(ran.status).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toMatch(
      /^refuse-unbootstrapped: wrangler\.jsonc could not be read: .*ENOENT/u,
    );
    expect(ran.stderr).toContain("FAIL (1 refused).");
  });

  it("exits 1 for a wrangler.jsonc that is not JSON", () => {
    const ran = run(["--root", service("{ nope")]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      "refuse-unbootstrapped: wrangler.jsonc is not valid JSON with comments",
    );
  });

  it("prints its usage for --help and exits 0", () => {
    const ran = run(["--help"]);
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain("Usage: service-kit refuse-unbootstrapped");
    expect(ran.stderr).toBe("");
  });

  it("prints its usage for an unknown option and exits 2", () => {
    const ran = run(["--nope"]);
    expect(ran.status).toBe(2);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("Usage: service-kit refuse-unbootstrapped");
  });
});

describe("the refuse-unbootstrapped run, as the CLI calls it", () => {
  it("reads the wrangler.jsonc of the root it is given, and says ok on stdout", () => {
    expect(capturedSync(() => runRefuse([], service(bootstrapped)))).toEqual({
      code: 0,
      stdout: "refuse-unbootstrapped: ok\n",
      stderr: "",
    });
  });

  it("reads the folder --root names over the root it is given", () => {
    expect(
      capturedSync(() => runRefuse(["--root", service(bootstrapped)], service(template))),
    ).toEqual({ code: 0, stdout: "refuse-unbootstrapped: ok\n", stderr: "" });
  });

  it("names each refusal on stderr, and returns 1, for the placeholders of the template", () => {
    const ran = capturedSync(() => runRefuse([], service(template)));
    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(
      `refuse-unbootstrapped: The D1 database DB still has the database_id placeholder ${placeholderDatabaseId}.\n`,
    );
    expect(ran.stderr).toContain("refuse-unbootstrapped: FAIL (2 refused).");
  });
});
