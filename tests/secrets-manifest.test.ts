import { describe, expect, it } from "vitest";
import {
  checkSecrets,
  generatedSecrets,
  manualSecrets,
  nonSecretBindings,
  parseManifest,
  readmeSecrets,
  requiredSecretNames,
  type SecretInputs,
  type SecretRow,
} from "../src/lib/secrets-manifest.ts";

const byName = (left: string, right: string): number => left.localeCompare(right, "en");

const row = (name: string, source = "generated", required = true): SecretRow => ({
  name,
  usedBy: "POST /somewhere",
  required,
  source,
});

const manifestOf = (...rows: readonly unknown[]): string => JSON.stringify({ secrets: rows });

/** A Wrangler config declaring the bindings the Worker reads, and `required` as its required secrets. */
const wranglerOf = (required: readonly string[], extra: Record<string, unknown> = {}): unknown => ({
  name: "billing",
  d1_databases: [{ binding: "DB" }],
  ratelimits: [{ name: "LIMIT", namespace_id: "1" }],
  version_metadata: { binding: "CF_VERSION_METADATA" },
  secrets: { required },
  ...extra,
});

const readmeOf = (manualLines: readonly string[], none = false): string =>
  [
    "# billing",
    "",
    "## Deploying for the first time",
    "",
    "1. Make an account.",
    "",
    "### Manual secrets",
    "",
    ...(none ? ["None."] : manualLines),
    "",
    "### Next",
    "",
    "- `NOT_A_SECRET` is in another list.",
    "",
    "## CI",
    "",
  ].join("\n");

const reads = ["DB", "LIMIT", "CF_VERSION_METADATA", "API_TOKEN"];

/** Inputs where everything agrees: one generated secret and one manual one. */
const agreeing = (): SecretInputs => ({
  manifest: manifestOf(row("API_TOKEN"), row("PARTNER_KEY", "manual")),
  codeReads: [...reads, "PARTNER_KEY"],
  wrangler: wranglerOf(["API_TOKEN", "PARTNER_KEY"]),
  readme: readmeOf(["- `PARTNER_KEY`: from the partner. `wrangler secret put PARTNER_KEY`"]),
});

describe("parseManifest", () => {
  it("gives the rows of a manifest and no problems", () => {
    expect(parseManifest(manifestOf(row("A"), row("B", "manual", false)))).toEqual({
      rows: [row("A"), row("B", "manual", false)],
      problems: [],
    });
  });

  it("gives no rows, and says why, for text that is not JSON", () => {
    const parsed = parseManifest("{ not json");
    expect(parsed.rows).toBeUndefined();
    expect(parsed.problems).toHaveLength(1);
    expect(parsed.problems[0]).toMatch(/^secrets\.json is not JSON: /u);
  });

  it.each([
    { says: "a bare array", text: "[]" },
    { says: "no secrets key", text: "{}" },
    { says: "a key that is not secrets", text: `{ "secrets": [], "extra": 1 }` },
    {
      says: "a row with no name",
      text: manifestOf({ usedBy: "x", required: true, source: "manual" }),
    },
    {
      says: "a row with no usedBy",
      text: manifestOf({ name: "A", required: true, source: "manual" }),
    },
    {
      says: "a row with an empty usedBy",
      text: manifestOf({ name: "A", usedBy: "", required: true, source: "manual" }),
    },
    {
      says: "a required that is not a boolean",
      text: manifestOf({ name: "A", usedBy: "x", required: "yes", source: "manual" }),
    },
    {
      says: "a source that is not text",
      text: manifestOf({ name: "A", usedBy: "x", required: true, source: 3 }),
    },
    { says: "a name that is not a variable name", text: manifestOf(row("two words")) },
    { says: "a name that starts with a digit", text: manifestOf(row("1ST")) },
    { says: "an extra field in a row", text: manifestOf({ ...row("A"), note: "x" }) },
  ])("gives no rows for $says", ({ text }) => {
    const parsed = parseManifest(text);
    expect(parsed.rows).toBeUndefined();
    expect(parsed.problems.length).toBeGreaterThan(0);
    for (const problem of parsed.problems) {
      expect(problem).toContain(`secrets.json is not { "secrets": [...] }`);
    }
  });

  it("names the place in the file that is not the shape, and what is wrong there", () => {
    const parsed = parseManifest(
      manifestOf(
        { name: "A", usedBy: "x", required: true },
        { name: "B", usedBy: "x", required: false, source: "manual" },
      ),
    );
    expect(parsed.rows).toBeUndefined();
    expect(parsed.problems).toEqual([
      expect.stringMatching(
        /^secrets\.json is not \{ "secrets": \[\.\.\.\] \} with a name, usedBy, required and source in each row: secrets\.0\.source: .+$/u,
      ),
    ]);
  });

  it("says text that is not JSON is not, with the reason the parser gave", () => {
    expect(parseManifest("{ nope").problems).toEqual([
      expect.stringMatching(/^secrets\.json is not JSON: .+$/u),
    ]);
  });

  it("names the secret when its source is neither generated nor manual", () => {
    const parsed = parseManifest(manifestOf(row("A", "vault")));
    expect(parsed.rows).toEqual([row("A", "vault")]);
    expect(parsed.problems).toEqual([
      `secrets.json row A has source "vault". The source must be "generated" or "manual".`,
    ]);
  });

  it("names the secret when it is listed twice, once for the second row", () => {
    const parsed = parseManifest(manifestOf(row("A"), row("B"), row("A", "manual")));
    expect(parsed.problems).toEqual(["secrets.json lists the secret A more than once."]);
  });

  it("names a secret listed three times twice", () => {
    const parsed = parseManifest(manifestOf(row("A"), row("A"), row("A")));
    expect(parsed.problems).toEqual([
      "secrets.json lists the secret A more than once.",
      "secrets.json lists the secret A more than once.",
    ]);
  });

  it("accepts no rows at all", () => {
    expect(parseManifest(manifestOf())).toEqual({ rows: [], problems: [] });
  });
});

describe("generatedSecrets and manualSecrets", () => {
  const rows = [row("G1"), row("M1", "manual"), row("X", "other"), row("G2")];

  it("picks the rows by their source, in order", () => {
    expect(generatedSecrets(rows).map((r) => r.name)).toEqual(["G1", "G2"]);
    expect(manualSecrets(rows).map((r) => r.name)).toEqual(["M1"]);
  });
});

describe("nonSecretBindings", () => {
  it("collects each binding key at any depth, each rate limiter, each Durable Object and each variable", () => {
    const found = nonSecretBindings({
      d1_databases: [{ binding: "DB" }, { binding: "DB2" }],
      version_metadata: { binding: "META" },
      services: [{ binding: "BILLING", service: "billing" }],
      ratelimits: [{ name: "LIMIT" }],
      durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] },
      vars: { MODE: "x" },
      nested: { deeper: [{ binding: "DEEP" }] },
    });
    expect([...found].toSorted(byName)).toEqual(
      ["BILLING", "DB", "DB2", "DEEP", "LIMIT", "META", "MODE", "ROOM"].toSorted(byName),
    );
  });

  it.each([
    { says: "only variables", config: { vars: { MODE: "x" } }, names: ["MODE"] },
    { says: "only rate limiters", config: { ratelimits: [{ name: "LIMIT" }] }, names: ["LIMIT"] },
    {
      says: "only Durable Objects",
      config: { durable_objects: { bindings: [{ name: "ROOM" }] } },
      names: ["ROOM"],
    },
    {
      says: "a Durable Objects section with no bindings, and variables",
      config: { durable_objects: {}, vars: { MODE: "x" } },
      names: ["MODE"],
    },
    {
      says: "required secrets and variables",
      config: { secrets: { required: ["API_TOKEN"] }, vars: { MODE: "x" } },
      names: ["MODE"],
    },
    {
      says: "empty sections",
      config: { ratelimits: [], vars: {}, durable_objects: { bindings: [] } },
      names: [],
    },
  ])("counts what a config with $says declares", ({ config, names }) => {
    expect([...nonSecretBindings(config)]).toEqual(names);
  });

  it.each([
    { says: "a rate limiter with no name", config: { ratelimits: [{}], vars: { MODE: "x" } } },
    {
      says: "a Durable Object binding with no name",
      config: { durable_objects: { bindings: [{}] }, vars: { MODE: "x" } },
    },
    { says: "a secrets section of the wrong shape", config: { secrets: 3, vars: { MODE: "x" } } },
  ])("counts only the bindings it can find in a config with $says", ({ config }) => {
    expect(nonSecretBindings(config).size).toBe(0);
  });

  it("does not count a secret that secrets.required lists", () => {
    expect(nonSecretBindings({ secrets: { required: ["API_TOKEN"] } }).size).toBe(0);
  });

  it("ignores a binding key that is not text", () => {
    expect(nonSecretBindings({ list: [{ binding: 3 }] }).size).toBe(0);
  });

  it.each([null, undefined, 4, "text", []])("gives nothing for %s", (config) => {
    expect(nonSecretBindings(config).size).toBe(0);
  });

  it("still finds the bindings of a config whose other sections are the wrong shape", () => {
    const found = nonSecretBindings({ d1_databases: [{ binding: "DB" }], ratelimits: "wrong" });
    expect([...found]).toEqual(["DB"]);
  });
});

describe("requiredSecretNames", () => {
  it.each([
    { says: "the names", config: { secrets: { required: ["A", "B"] } }, names: ["A", "B"] },
    { says: "no secrets section", config: {}, names: [] },
    { says: "no required list", config: { secrets: {} }, names: [] },
    {
      says: "a required list of the wrong shape",
      config: { secrets: { required: "A" } },
      names: [],
    },
    { says: "no config", config: undefined, names: [] },
    {
      says: "the names beside variables and no rate limiters",
      config: { vars: { MODE: "x" }, secrets: { required: ["A"] } },
      names: ["A"],
    },
    {
      says: "the names beside a Durable Objects section with no bindings",
      config: { durable_objects: {}, secrets: { required: ["A"] } },
      names: ["A"],
    },
    {
      says: "a rate limiter with no name, so the config cannot be read",
      config: { ratelimits: [{}], secrets: { required: ["A"] } },
      names: [],
    },
  ])("is $names for $says", ({ config, names }) => {
    expect(requiredSecretNames(config)).toEqual(names);
  });
});

describe("readmeSecrets", () => {
  it("reads each list item that starts with a name in backticks, with whether it gives its command", () => {
    const readme = readmeOf([
      "- `PARTNER_KEY`: from the partner. `wrangler secret put PARTNER_KEY`",
      "- `OTHER_KEY`: no command here.",
      "  continued text",
    ]);
    expect(readmeSecrets(readme)).toEqual({
      names: ["PARTNER_KEY", "OTHER_KEY"],
      withoutCommand: ["OTHER_KEY"],
      saysNone: false,
    });
  });

  it("says None. only for a line that is exactly that", () => {
    expect(readmeSecrets(readmeOf([], true))).toEqual({
      names: [],
      withoutCommand: [],
      saysNone: true,
    });
    expect(readmeSecrets(readmeOf(["None. Really."]))?.saysNone).toBe(false);
    expect(readmeSecrets(readmeOf(["  None.  "]))?.saysNone).toBe(true);
  });

  it("does not take a command for a longer name as the command for this one", () => {
    const readme = readmeOf(["- `KEY`: `wrangler secret put KEY_TWO`"]);
    expect(readmeSecrets(readme)?.withoutCommand).toEqual(["KEY"]);
  });

  it("takes the command wherever on the line it is, even after the command for a longer name", () => {
    const readme = readmeOf([
      "- `KEY`: `wrangler secret put KEY_TWO` is the other one, `wrangler secret put KEY` this one",
      "- `END`: run wrangler secret put END",
      "- `ODD`: run wrangler secret put ODD-",
    ]);
    expect(readmeSecrets(readme)).toEqual({
      names: ["KEY", "END", "ODD"],
      withoutCommand: [],
      saysNone: false,
    });
  });

  it("stops the list at the next heading, and does not read the lists of other headings", () => {
    const readme = readmeOf(["- `A`: `wrangler secret put A`"]);
    expect(readmeSecrets(readme)?.names).toEqual(["A"]);
  });

  it("reads a list under a deeper heading, and one that runs to the end of the section", () => {
    const readme = [
      "## Deploying for the first time",
      "#### Manual secrets",
      "- `A`: `wrangler secret put A`",
    ].join("\n");
    expect(readmeSecrets(readme)?.names).toEqual(["A"]);
  });

  it("ends the section at the next ## heading, so a list in a later section is not read", () => {
    const readme = [
      "## Deploying for the first time",
      "text",
      "## Later",
      "### Manual secrets",
      "- `A`: `wrangler secret put A`",
    ].join("\n");
    expect(readmeSecrets(readme)).toBeUndefined();
  });

  it("ends the section at a # heading too", () => {
    const readme = [
      "## Deploying for the first time",
      "# Another",
      "### Manual secrets",
      "- `A`: `wrangler secret put A`",
    ].join("\n");
    expect(readmeSecrets(readme)).toBeUndefined();
  });

  it("reads the list of the section, not an earlier list with the same title elsewhere", () => {
    const readme = [
      "## Other",
      "### Manual secrets",
      "- `ELSEWHERE`: `wrangler secret put ELSEWHERE`",
      "## Deploying for the first time",
      "### Manual secrets",
      "- `HERE`: `wrangler secret put HERE`",
    ].join("\n");
    expect(readmeSecrets(readme)?.names).toEqual(["HERE"]);
  });

  it("reads only the list under its heading, not an item of a subsection before it", () => {
    const readme = [
      "## Deploying for the first time",
      "### Before",
      "- `EARLIER`: `wrangler secret put EARLIER`",
      "### Manual secrets",
      "- `A`: `wrangler secret put A`",
    ].join("\n");
    expect(readmeSecrets(readme)).toEqual({ names: ["A"], withoutCommand: [], saysNone: false });
  });

  it("does not end the list at a line that has a heading's marks in the middle of it", () => {
    const readme = [
      "## Deploying for the first time",
      "### Manual secrets",
      "- `A`: `wrangler secret put A`, a key for C# ## code",
      "- `B`: `wrangler secret put B`",
    ].join("\n");
    expect(readmeSecrets(readme)?.names).toEqual(["A", "B"]);
  });

  it("does not end the section at a line that has a heading's marks in the middle of it", () => {
    const readme = [
      "## Deploying for the first time",
      "Written in C# ## and more.",
      "### Manual secrets",
      "- `A`: `wrangler secret put A`",
    ].join("\n");
    expect(readmeSecrets(readme)?.names).toEqual(["A"]);
  });

  it("takes a list item only when it starts the line", () => {
    const readme = [
      "## Deploying for the first time",
      "### Manual secrets",
      "see - `NOT_AN_ITEM`: `wrangler secret put NOT_AN_ITEM`",
      "  - `INDENTED`: `wrangler secret put INDENTED`",
      "- `A`: `wrangler secret put A`",
    ].join("\n");
    expect(readmeSecrets(readme)?.names).toEqual(["A"]);
  });

  it("is undefined with no section, and with a section that has no list", () => {
    expect(readmeSecrets("# billing\n\n### Manual secrets\n- `A`\n")).toBeUndefined();
    expect(readmeSecrets("## Deploying for the first time\n\ntext\n")).toBeUndefined();
  });

  it("matches a heading with trailing spaces and no other text after it", () => {
    expect(
      readmeSecrets("## Deploying for the first time  \n### Manual secrets \nNone.\n")?.saysNone,
    ).toBe(true);
    expect(
      readmeSecrets("## Deploying for the first time now\n### Manual secrets\nNone.\n"),
    ).toBeUndefined();
    expect(
      readmeSecrets("## Deploying for the first time\n### Manual secrets here\nNone.\n"),
    ).toBeUndefined();
  });

  it("does not take a heading with text before it, or one at a level that is not a heading", () => {
    expect(
      readmeSecrets("x ## Deploying for the first time\n### Manual secrets\nNone.\n"),
    ).toBeUndefined();
    expect(
      readmeSecrets("## Deploying for the first time\n## Manual secrets\nNone.\n"),
    ).toBeUndefined();
    expect(
      readmeSecrets("## Deploying for the first time\n x### Manual secrets\nNone.\n"),
    ).toBeUndefined();
  });
});

describe("checkSecrets, decision table", () => {
  it("accepts inputs that agree", () => {
    expect(checkSecrets(agreeing())).toEqual([]);
  });

  it("accepts a template with a generated secret and the README saying None.", () => {
    expect(
      checkSecrets({
        manifest: manifestOf(row("API_TOKEN")),
        codeReads: reads,
        wrangler: wranglerOf(["API_TOKEN"]),
        readme: readmeOf([], true),
      }),
    ).toEqual([]);
  });

  it("accepts a secret that is not required, left out of secrets.required", () => {
    expect(
      checkSecrets({
        manifest: manifestOf(row("API_TOKEN", "generated", false)),
        codeReads: reads,
        wrangler: wranglerOf([]),
        readme: readmeOf([], true),
      }),
    ).toEqual([]);
  });

  it("accepts a Worker that reads no secret at all", () => {
    expect(
      checkSecrets({
        manifest: manifestOf(),
        codeReads: ["DB", "LIMIT", "CF_VERSION_METADATA"],
        wrangler: wranglerOf([]),
        readme: readmeOf([], true),
      }),
    ).toEqual([]);
  });

  const broken: readonly {
    readonly says: string;
    readonly edit: (inputs: SecretInputs) => SecretInputs;
    readonly problems: readonly string[];
  }[] = [
    {
      says: "a secret the code reads and the manifest lacks",
      edit: (i) => ({ ...i, codeReads: [...i.codeReads, "NEW_SECRET"] }),
      problems: ["The code reads the secret NEW_SECRET, but secrets.json does not list it."],
    },
    {
      says: "a manifest row the code never reads",
      edit: (i) => ({
        ...i,
        manifest: manifestOf(row("API_TOKEN"), row("PARTNER_KEY", "manual"), row("GHOST")),
        wrangler: wranglerOf(["API_TOKEN", "PARTNER_KEY", "GHOST"]),
      }),
      problems: ["secrets.json lists the secret GHOST, but the code never reads it."],
    },
    {
      says: "a row for a name wrangler.jsonc declares as a binding",
      edit: (i) => ({
        ...i,
        manifest: manifestOf(row("API_TOKEN"), row("PARTNER_KEY", "manual"), row("DB")),
        wrangler: wranglerOf(["API_TOKEN", "PARTNER_KEY", "DB"]),
      }),
      problems: [
        "secrets.json lists DB, but wrangler.jsonc declares DB as a binding or a variable, not a secret.",
      ],
    },
    {
      says: "a source that is neither generated nor manual",
      edit: (i) => ({
        ...i,
        manifest: manifestOf(row("API_TOKEN", "vault"), row("PARTNER_KEY", "manual")),
      }),
      problems: [
        `secrets.json row API_TOKEN has source "vault". The source must be "generated" or "manual".`,
      ],
    },
    {
      says: "a required row that secrets.required lacks",
      edit: (i) => ({ ...i, wrangler: wranglerOf(["API_TOKEN"]) }),
      problems: [
        "secrets.json marks PARTNER_KEY required, but secrets.required in wrangler.jsonc does not list it.",
      ],
    },
    {
      says: "a secrets.required entry the manifest does not mark required",
      edit: (i) => ({
        ...i,
        manifest: manifestOf(row("API_TOKEN"), row("PARTNER_KEY", "manual", false)),
      }),
      problems: [
        "secrets.required in wrangler.jsonc lists PARTNER_KEY, but secrets.json does not mark it required.",
      ],
    },
    {
      says: "a secrets.required entry no row names",
      edit: (i) => ({ ...i, wrangler: wranglerOf(["API_TOKEN", "PARTNER_KEY", "STRAY"]) }),
      problems: [
        "secrets.required in wrangler.jsonc lists STRAY, but secrets.json does not mark it required.",
      ],
    },
    {
      says: "a manual row the README list lacks",
      edit: (i) => ({ ...i, readme: readmeOf(["- `OTHER`: `wrangler secret put OTHER`"]) }),
      problems: [
        "secrets.json has the manual secret PARTNER_KEY, but the README list does not give it.",
        "The README lists the manual secret OTHER, but secrets.json has no manual row for it.",
      ],
    },
    {
      says: "a README entry the manifest does not have as manual",
      edit: (i) => ({
        ...i,
        readme: readmeOf([
          "- `PARTNER_KEY`: `wrangler secret put PARTNER_KEY`",
          "- `API_TOKEN`: `wrangler secret put API_TOKEN`",
        ]),
      }),
      problems: [
        "The README lists the manual secret API_TOKEN, but secrets.json has no manual row for it.",
      ],
    },
    {
      says: "a README line with no command",
      edit: (i) => ({ ...i, readme: readmeOf(["- `PARTNER_KEY`: from the partner."]) }),
      problems: [
        "The README line for the manual secret PARTNER_KEY does not give its command, wrangler secret put PARTNER_KEY.",
      ],
    },
    {
      says: "a README with no manual list",
      edit: (i) => ({ ...i, readme: "# billing\n" }),
      problems: [`README.md has no "Manual secrets" list under "Deploying for the first time".`],
    },
    {
      says: "no manual rows and a README list that does not say None.",
      edit: (i) => ({
        ...i,
        manifest: manifestOf(row("API_TOKEN")),
        codeReads: reads,
        wrangler: wranglerOf(["API_TOKEN"]),
        readme: readmeOf([]),
      }),
      problems: [`secrets.json has no manual secrets, so the README list must say "None."`],
    },
    {
      says: "manual rows and a README list that says None.",
      edit: (i) => ({ ...i, readme: readmeOf([], true) }),
      problems: [
        "secrets.json has the manual secret PARTNER_KEY, but the README list does not give it.",
        `The README list says "None.", but secrets.json has the manual secrets PARTNER_KEY.`,
      ],
    },
    {
      says: "a duplicated row",
      edit: (i) => ({
        ...i,
        manifest: manifestOf(row("API_TOKEN"), row("PARTNER_KEY", "manual"), row("API_TOKEN")),
      }),
      problems: ["secrets.json lists the secret API_TOKEN more than once."],
    },
  ];

  it.each(broken)("names $says", ({ edit, problems }) => {
    expect(checkSecrets(edit(agreeing()))).toEqual(problems);
  });

  it("names every disagreement at once, in a fixed order", () => {
    const problems = checkSecrets({
      manifest: manifestOf(row("GHOST", "vault")),
      codeReads: [...reads, "NEW_SECRET"],
      wrangler: wranglerOf(["STRAY"]),
      readme: readmeOf([], true),
    });
    expect(problems).toEqual([
      `secrets.json row GHOST has source "vault". The source must be "generated" or "manual".`,
      "The code reads the secret API_TOKEN, but secrets.json does not list it.",
      "The code reads the secret NEW_SECRET, but secrets.json does not list it.",
      "secrets.json lists the secret GHOST, but the code never reads it.",
      "secrets.json marks GHOST required, but secrets.required in wrangler.jsonc does not list it.",
      "secrets.required in wrangler.jsonc lists STRAY, but secrets.json does not mark it required.",
    ]);
  });

  it("names every manual secret, separated by commas, when the README says None. over several", () => {
    const problems = checkSecrets({
      manifest: manifestOf(row("API_TOKEN"), row("PARTNER_KEY", "manual"), row("OTHER", "manual")),
      codeReads: [...reads, "PARTNER_KEY", "OTHER"],
      wrangler: wranglerOf(["API_TOKEN", "PARTNER_KEY", "OTHER"]),
      readme: readmeOf([], true),
    });
    expect(problems).toContain(
      `The README list says "None.", but secrets.json has the manual secrets PARTNER_KEY, OTHER.`,
    );
  });

  it("gives only the problems of a manifest it cannot read, and runs no other check", () => {
    expect(checkSecrets({ ...agreeing(), manifest: "{ nope" })).toEqual([
      expect.stringMatching(/^secrets\.json is not JSON: /u),
    ]);
    expect(checkSecrets({ ...agreeing(), manifest: "{}" })).toHaveLength(1);
  });

  it("says a README item that is not a manual row has no row, and not also that it lacks a command", () => {
    expect(
      checkSecrets({
        ...agreeing(),
        readme: readmeOf([
          "- `PARTNER_KEY`: `wrangler secret put PARTNER_KEY`",
          "- `STRAY`: no command at all.",
        ]),
      }),
    ).toEqual([
      "The README lists the manual secret STRAY, but secrets.json has no manual row for it.",
    ]);
  });

  it("does not take a binding the config declares as a secret the code reads", () => {
    const problems = checkSecrets({
      manifest: manifestOf(),
      codeReads: ["DB", "LIMIT", "CF_VERSION_METADATA", "MODE"],
      wrangler: wranglerOf([], { vars: { MODE: "x" } }),
      readme: readmeOf([], true),
    });
    expect(problems).toEqual([]);
  });
});
