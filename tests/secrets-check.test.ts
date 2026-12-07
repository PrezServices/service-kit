import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseManifest } from "../src/lib/secrets-manifest.ts";
import { serviceFolder, serviceKit, writeStubConfig } from "./support/cli.ts";

const project = join(import.meta.dirname, "..");
const example = join(project, "tests", "fixtures", "service");
const config = "src/runtime/workers/config.ts";
type Edit = (text: string) => string;

/** A folder that is a service root, where a run with a `--root` starts. */
const home = serviceFolder("secrets-check-cwd-");
const roots: string[] = [home];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** The README line of the manual secret the fixture service has, as its README gives it. */
const contractKeyLine =
  "- `CONTRACT_READ_KEY`: the bearer key `GET /contract` takes. `wrangler secret put CONTRACT_READ_KEY --name <Worker name>`";

/** The README line of `EXAMPLE_WEBHOOK_SECRET`, for a test that makes that secret manual. */
const exampleKeyLine =
  "- `EXAMPLE_WEBHOOK_SECRET`: the sender's key. `wrangler secret put EXAMPLE_WEBHOOK_SECRET`";

const readme = (manual: string): string =>
  [
    "# service",
    "",
    "## Deploying for the first time",
    "",
    "### Manual secrets",
    "",
    manual,
    "",
    "## CI",
    "",
  ].join("\n");

interface Edits {
  readonly "secrets.json"?: Edit;
  readonly "wrangler.jsonc"?: Edit;
  readonly "README.md"?: string;
  readonly "src/runtime/workers/config.ts"?: Edit;
}

/**
 * A service folder with the fixture service's secrets.json, wrangler.jsonc and config.ts, a README
 * whose list gives the one manual secret the fixture service has, and `edits` made to them.
 * `node_modules` is the project's, so config.ts can import zod.
 */
const fixture = (edits: Edits = {}): string => {
  const root = mkdtempSync(join(tmpdir(), "secrets-check-test-"));
  roots.push(root);
  for (const name of ["secrets.json", "wrangler.jsonc", config]) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    cpSync(join(example, name), join(root, name));
  }
  writeStubConfig(root);
  writeFileSync(join(root, "README.md"), edits["README.md"] ?? readme(contractKeyLine));
  for (const name of ["secrets.json", "wrangler.jsonc", config] as const) {
    const edit = edits[name];
    if (edit !== undefined) {
      const before = readFileSync(join(root, name), "utf8");
      const after = edit(before);
      expect(after, `the edit to ${name} changed nothing`).not.toBe(before);
      writeFileSync(join(root, name), after);
    }
  }
  symlinkSync(join(project, "node_modules"), join(root, "node_modules"));
  return root;
};

const check = (
  args: readonly string[],
  cwd?: string,
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } => {
  return serviceKit("secrets-check", args, { cwd: cwd ?? home });
};

const refused = (root: string): { readonly status: number | null; readonly stderr: string } => {
  const run = check(["--root", root]);
  expect(run.stdout).toBe("");
  return run;
};

describe("service-kit secrets-check", () => {
  it("passes for a service whose secrets agree", () => {
    const run = check(["--root", fixture()]);
    expect(run).toEqual({ status: 0, stdout: "secrets-check: ok\n", stderr: "" });
  });

  it("checks the current folder when it is given no --root", () => {
    const run = check([], fixture());
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("secrets-check: ok\n");
  });

  it("refuses a secret added to the schema in config.ts that secrets.json lacks, naming it", () => {
    const root = fixture({
      [config]: (text) =>
        text.replace(
          "  EXAMPLE_WEBHOOK_SECRET: z.string().min(1),\n",
          "  EXAMPLE_WEBHOOK_SECRET: z.string().min(1),\n  PARTNER_API_KEY: z.string().min(1),\n",
        ),
    });
    const run = refused(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      [
        "secrets-check: The code reads the secret PARTNER_API_KEY, but secrets.json does not list it.",
        "secrets-check: FAIL (1 refused)",
        "",
      ].join("\n"),
    );
  });

  it("refuses a secret removed from secrets.json while the code still reads it, naming it", () => {
    const root = fixture({ "secrets.json": () => `{ "secrets": [] }\n` });
    const run = refused(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "secrets-check: The code reads the secret EXAMPLE_WEBHOOK_SECRET, but secrets.json does not list it.",
    );
    expect(run.stderr).toContain(
      "secrets-check: secrets.required in wrangler.jsonc lists EXAMPLE_WEBHOOK_SECRET, but secrets.json does not mark it required.",
    );
  });

  it("refuses a secrets.json row the code never reads, naming it", () => {
    const root = fixture({
      "secrets.json": (text) =>
        text.replace(
          "\n  ]\n}",
          `,\n    { "name": "STALE_KEY", "usedBy": "nothing", "required": false, "source": "manual" }\n  ]\n}`,
        ),
    });
    const run = refused(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "secrets-check: secrets.json lists the secret STALE_KEY, but the code never reads it.",
    );
  });

  it("refuses a source that is neither generated nor manual, naming the row", () => {
    const root = fixture({
      "secrets.json": (text) => text.replace('"generated"', '"vault"'),
    });
    const run = refused(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `secrets-check: secrets.json row EXAMPLE_WEBHOOK_SECRET has source "vault". The source must be "generated" or "manual".`,
    );
  });

  it("refuses a wrangler.jsonc whose secrets.required lacks a required row, naming it", () => {
    const root = fixture({
      "wrangler.jsonc": (text) => text.replace(/"required": \[[^\]]*\]/u, '"required": []'),
    });
    const run = refused(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "secrets-check: secrets.json marks EXAMPLE_WEBHOOK_SECRET required, but secrets.required in wrangler.jsonc does not list it.",
    );
  });

  it("refuses a manual secret the README does not list, naming it", () => {
    const root = fixture({
      "secrets.json": (text) => text.replace('"generated"', '"manual"'),
    });
    const run = refused(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "secrets-check: secrets.json has the manual secret EXAMPLE_WEBHOOK_SECRET, but the README list does not give it.",
    );
  });

  it("passes when the README lists each manual secret with its command", () => {
    const root = fixture({
      "secrets.json": (text) => text.replace('"generated"', '"manual"'),
      "README.md": readme([exampleKeyLine, contractKeyLine].join("\n")),
    });
    expect(check(["--root", root])).toEqual({
      status: 0,
      stdout: "secrets-check: ok\n",
      stderr: "",
    });
  });

  it("refuses a README that says None. while a secret is manual", () => {
    const root = fixture({
      "secrets.json": (text) => text.replace('"generated"', '"manual"'),
      "README.md": readme("None."),
    });
    expect(refused(root).stderr).toContain(
      `secrets-check: The README list says "None.", but secrets.json has the manual secrets EXAMPLE_WEBHOOK_SECRET, CONTRACT_READ_KEY.`,
    );
  });

  it("takes CONTRACT_READ_KEY as a required manual secret that the README gives with its command", () => {
    const manifest = parseManifest(readFileSync(join(example, "secrets.json"), "utf8"));
    expect((manifest.rows ?? []).find((row) => row.name === "CONTRACT_READ_KEY")).toEqual({
      name: "CONTRACT_READ_KEY",
      usedBy: "GET /contract",
      required: true,
      source: "manual",
    });
    expect(check(["--root", example]).stdout).toBe("secrets-check: ok\n");
  });

  it("passes for a keyless service, which names no CONTRACT_READ_KEY in its code, secrets.json, wrangler.jsonc or README", () => {
    const root = fixture({
      "secrets.json": () =>
        `${JSON.stringify({
          secrets: [
            {
              name: "EXAMPLE_WEBHOOK_SECRET",
              usedBy: "POST /webhooks/example",
              required: true,
              source: "generated",
            },
          ],
        })}\n`,
      "wrangler.jsonc": (text) =>
        text.replace(
          '["EXAMPLE_WEBHOOK_SECRET", "CONTRACT_READ_KEY"]',
          '["EXAMPLE_WEBHOOK_SECRET"]',
        ),
      [config]: (text) => text.replace("  CONTRACT_READ_KEY: z.string().optional(),\n", ""),
      "README.md": readme("None."),
    });
    expect(check(["--root", root])).toEqual({
      status: 0,
      stdout: "secrets-check: ok\n",
      stderr: "",
    });
  });

  it("refuses a README that leaves out CONTRACT_READ_KEY, naming it", () => {
    const root = fixture({ "README.md": readme("None.") });
    const { stderr } = refused(root);
    expect(stderr).toContain(
      "secrets-check: secrets.json has the manual secret CONTRACT_READ_KEY, but the README list does not give it.",
    );
    expect(stderr).toContain(`The README list says "None."`);
  });

  it("refuses a README line for CONTRACT_READ_KEY that gives no command to set it", () => {
    const root = fixture({
      "README.md": readme("- `CONTRACT_READ_KEY`: the bearer key `GET /contract` takes."),
    });
    expect(refused(root).stderr).toContain(
      "secrets-check: The README line for the manual secret CONTRACT_READ_KEY does not give its command, wrangler secret put CONTRACT_READ_KEY.",
    );
  });

  it("refuses a wrangler.jsonc that does not list CONTRACT_READ_KEY in secrets.required, naming it", () => {
    const root = fixture({
      "wrangler.jsonc": (text) =>
        text.replace(
          '["EXAMPLE_WEBHOOK_SECRET", "CONTRACT_READ_KEY"]',
          '["EXAMPLE_WEBHOOK_SECRET"]',
        ),
    });
    const run = refused(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      [
        "secrets-check: secrets.json marks CONTRACT_READ_KEY required, but secrets.required in wrangler.jsonc does not list it.",
        "secrets-check: FAIL (1 refused)",
        "",
      ].join("\n"),
    );
  });

  it("refuses a README with no manual secrets list", () => {
    const root = fixture({ "README.md": "# service\n" });
    const run = refused(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `secrets-check: README.md has no "Manual secrets" list under "Deploying for the first time".`,
    );
  });

  it("names every disagreement in one run and counts them", () => {
    const root = fixture({
      "secrets.json": () => `{ "secrets": [] }\n`,
      "README.md": "# service\n",
    });
    const run = refused(root);
    expect(run.stderr.trimEnd().split("\n").at(-1)).toBe("secrets-check: FAIL (5 refused)");
  });

  it("refuses a folder with no secrets.json, saying the service could not be read", () => {
    const root = fixture();
    rmSync(join(root, "secrets.json"));
    const run = refused(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("secrets-check: secrets-check could not read the service: ");
    expect(run.stderr).toContain("secrets-check: FAIL (1 refused)");
  });

  it("refuses a wrangler.jsonc that is not JSON with comments", () => {
    const root = fixture({ "wrangler.jsonc": () => '{ "name": }' });
    const run = refused(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("wrangler.jsonc is not valid JSON with comments");
  });

  it("prints its usage for --help and exits 0", () => {
    const run = check(["--help"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Usage: service-kit secrets-check [--root <dir>]");
  });

  it("prints its usage and exits 2 for an option it does not know", () => {
    const run = check(["--nope"]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("Usage: service-kit secrets-check [--root <dir>]");
    expect(run.stdout).toBe("");
  });
});
