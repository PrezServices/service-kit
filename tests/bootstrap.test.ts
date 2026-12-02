import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, modify } from "jsonc-parser";
import { afterEach, describe, expect, it } from "vitest";
import { configProblems, namespaceId } from "../src/lib/worker-ids.ts";
import { type BootstrapRig, bootstrapRig } from "./support/bootstrap-run.ts";
import { serviceKit } from "./support/cli.ts";

const rigs: BootstrapRig[] = [];

afterEach(() => {
  for (const rig of rigs.splice(0)) {
    rig.dispose();
  }
});

const rigged = (edit: Readonly<Record<string, (text: string) => string>> = {}): BootstrapRig => {
  const rig = bootstrapRig(edit);
  rigs.push(rig);
  return rig;
};

const secret = "EXAMPLE_WEBHOOK_SECRET";
const worker = "example-service";
const existingId = "11111111-2222-4333-8444-555555555555";

const firstRun = [
  `D1 database ${worker}: created`,
  "wrangler.jsonc: updated",
  `D1 read replication ${worker}: turned on`,
  "Rate-limit namespace ITEM_CREATE_LIMIT: created",
  `Secret ${secret}: created`,
  "Bootstrap done. Commit wrangler.jsonc.",
  "",
].join("\n");

const secondRun = [
  `D1 database ${worker}: already present`,
  `D1 read replication ${worker}: already on`,
  "Rate-limit namespace ITEM_CREATE_LIMIT: already present",
  `Secret ${secret}: already present`,
  "Bootstrap done. Commit wrangler.jsonc.",
  "",
].join("\n");

const verbs = (rig: BootstrapRig): string[] =>
  rig.calls().map((args) => args.slice(0, 2).join(" "));

describe("make bootstrap", () => {
  it("creates the database, writes the ids, and sets the generated secret in an empty account", () => {
    const rig = rigged();
    const run = rig.run();
    expect(run).toEqual({ status: 0, stdout: firstRun, stderr: "" });
    expect(rig.account().databases).toHaveLength(1);
    expect(rig.account().databases[0]?.name).toBe(worker);
    expect(Object.keys(rig.account().workers[worker] ?? {})).toEqual([secret]);
    expect(rig.wrangler()).toContain(`"database_id": "${rig.account().databases[0]?.uuid ?? ""}"`);
    expect(rig.wrangler()).toContain(
      `"namespace_id": "${namespaceId(worker, "ITEM_CREATE_LIMIT")}"`,
    );
    expect(configProblems(rig.wrangler())).toEqual([]);
  });

  it("changes nothing on a second run and says every resource is already present", () => {
    const rig = rigged();
    rig.run();
    const before = { file: rig.wrangler(), account: rig.account(), calls: rig.calls().length };
    const run = rig.run();
    expect(run).toEqual({ status: 0, stdout: secondRun, stderr: "" });
    expect(rig.wrangler()).toBe(before.file);
    expect(rig.account()).toEqual(before.account);
    expect(verbs(rig).slice(before.calls)).toEqual(["d1 list", "curl GET", "secret list"]);
  });

  it("creates the database at WNAM and turns read replication on through the D1 API, naming the token only on input", () => {
    const rig = rigged();
    const run = rig.run();
    expect(run.status).toBe(0);
    const database = rig.account().databases[0];
    expect(database).toMatchObject({ name: worker, location: "wnam", replication: "auto" });
    expect(rig.calls()).toEqual([
      ["d1", "list", "--json"],
      ["d1", "create", worker, "--location", "wnam"],
      ["d1", "list", "--json"],
      [
        "curl",
        "GET",
        `https://api.cloudflare.com/client/v4/accounts/test-account/d1/database/${database?.uuid ?? ""}`,
      ],
      [
        "curl",
        "PUT",
        `https://api.cloudflare.com/client/v4/accounts/test-account/d1/database/${database?.uuid ?? ""}`,
        '{"read_replication":{"mode":"auto"}}',
      ],
      ["secret", "list", "--name", worker, "--format", "json"],
      ["secret", "put", secret, "--name", worker],
    ]);
    expect(JSON.stringify(rig.calls())).not.toContain("test-token-not-a-secret");
  });

  it("turns read replication on for a database that exists without it, and moves it nowhere", () => {
    const rig = rigged();
    writeFileSync(
      join(rig.folder, "account.json"),
      JSON.stringify({
        ...rig.account(),
        databases: [{ uuid: existingId, name: worker, location: "weur", replication: "disabled" }],
      }),
    );
    const run = rig.run();
    expect(run.stdout).toBe(
      [
        `D1 database ${worker}: already present`,
        "wrangler.jsonc: updated",
        `D1 read replication ${worker}: turned on`,
        "Rate-limit namespace ITEM_CREATE_LIMIT: created",
        `Secret ${secret}: created`,
        "Bootstrap done. Commit wrangler.jsonc.",
        "",
      ].join("\n"),
    );
    expect(rig.account().databases).toEqual([
      { uuid: existingId, name: worker, location: "weur", replication: "auto" },
    ]);
    expect(verbs(rig)).not.toContain("d1 create");
  });

  it("turns read replication on for a database the API reports no mode for, with a put of auto", () => {
    const rig = rigged();
    writeFileSync(
      join(rig.folder, "account.json"),
      JSON.stringify({
        ...rig.account(),
        databases: [{ uuid: existingId, name: worker, location: "wnam", replication: "disabled" }],
      }),
    );
    const run = rig.run({ noReplicationMode: true });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`D1 read replication ${worker}: turned on\n`);
    expect(rig.calls().filter((args) => args[0] === "curl")).toEqual([
      [
        "curl",
        "GET",
        `https://api.cloudflare.com/client/v4/accounts/test-account/d1/database/${existingId}`,
      ],
      [
        "curl",
        "PUT",
        `https://api.cloudflare.com/client/v4/accounts/test-account/d1/database/${existingId}`,
        '{"read_replication":{"mode":"auto"}}',
      ],
    ]);
    expect(rig.account().databases[0]?.replication).toBe("auto");
  });

  it("sets the secret from a 32-byte base64url value given on input, and never prints it", () => {
    const rig = rigged();
    const run = rig.run();
    const value = rig.account().workers[worker]?.[secret] ?? "";
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(Buffer.from(value, "base64url")).toHaveLength(32);
    expect(run.stdout).not.toContain(value);
    expect(run.stderr).not.toContain(value);
    expect(JSON.stringify(rig.calls())).not.toContain(value);
    expect(rig.wrangler()).not.toContain(value);
  });

  it("gives a second Worker its own secret value", () => {
    const first = rigged();
    const second = rigged();
    first.run();
    second.run();
    expect(first.account().workers[worker]?.[secret]).not.toBe(
      second.account().workers[worker]?.[secret],
    );
  });

  it("asks for Wrangler's secrets only when the manifest has a generated one", () => {
    const rig = rigged({ "secrets.json": () => `{ "secrets": [] }\n` });
    const run = rig.run();
    expect(run.status).toBe(0);
    expect(verbs(rig)).toEqual(["d1 list", "d1 create", "d1 list", "curl GET", "curl PUT"]);
  });

  it("leaves a manual secret to the operator", () => {
    const rig = rigged({
      "secrets.json": (text) => text.replace('"generated"', '"manual"'),
    });
    const run = rig.run();
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain("Secret ");
    expect(rig.account().workers).toEqual({});
  });

  it.each([
    {
      denied: "d1 list" as const,
      stdout: "",
      message: "Bootstrap stopped at D1: the API token needs Account, D1, Edit.",
      verbs: ["d1 list"],
    },
    {
      denied: "d1 create" as const,
      stdout: "",
      message: "Bootstrap stopped at D1: the API token needs Account, D1, Edit.",
      verbs: ["d1 list", "d1 create"],
    },
    {
      denied: "replication get" as const,
      stdout: `D1 database ${worker}: created\nwrangler.jsonc: updated\n`,
      message: "Bootstrap stopped at D1: the API token needs Account, D1, Edit.",
      verbs: ["d1 list", "d1 create", "d1 list", "curl GET"],
    },
    {
      denied: "replication put" as const,
      stdout: `D1 database ${worker}: created\nwrangler.jsonc: updated\n`,
      message: "Bootstrap stopped at D1: the API token needs Account, D1, Edit.",
      verbs: ["d1 list", "d1 create", "d1 list", "curl GET", "curl PUT"],
    },
    {
      denied: "secret list" as const,
      stdout: `D1 database ${worker}: created\nwrangler.jsonc: updated\nD1 read replication ${worker}: turned on\nRate-limit namespace ITEM_CREATE_LIMIT: created\n`,
      message: "Bootstrap stopped at Secrets: the API token needs Account, Workers Scripts, Edit.",
      verbs: ["d1 list", "d1 create", "d1 list", "curl GET", "curl PUT", "secret list"],
    },
    {
      denied: "secret put" as const,
      stdout: `D1 database ${worker}: created\nwrangler.jsonc: updated\nD1 read replication ${worker}: turned on\nRate-limit namespace ITEM_CREATE_LIMIT: created\n`,
      message: "Bootstrap stopped at Secrets: the API token needs Account, Workers Scripts, Edit.",
      verbs: [
        "d1 list",
        "d1 create",
        "d1 list",
        "curl GET",
        "curl PUT",
        "secret list",
        "secret put",
      ],
    },
  ])(
    "stops at the step whose permission the token lacks, exiting 1: $denied refused",
    ({ denied, stdout, message, verbs: expected }) => {
      const rig = rigged();
      const run = rig.run({ deny: denied });
      expect(run).toEqual({ status: 1, stdout, stderr: `${message}\n` });
      expect(verbs(rig)).toEqual(expected);
    },
  );

  it("stops without naming a permission when Cloudflare does not accept the token, and creates nothing", () => {
    const rig = rigged();
    const run = rig.run({ invalidToken: true });
    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "Bootstrap stopped at D1: Cloudflare does not accept CLOUDFLARE_API_TOKEN. Check that it is the whole token and has not been revoked or expired.\n",
    });
    expect(run.stderr).not.toContain("the API token needs");
    expect(verbs(rig)).toEqual(["d1 list"]);
    expect(rig.account().databases).toEqual([]);
  });

  it("is finished by a second run after the secret could not be set, creating no second database", () => {
    const rig = rigged();
    const failed = rig.run({ failPut: secret });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toBe(
      "Bootstrap stopped at Secrets: wrangler secret put exited 1: ✘ [ERROR] The stub was told to fail this secret.\n",
    );
    expect(rig.account().databases).toHaveLength(1);
    const done = rig.run();
    expect(done.status).toBe(0);
    expect(done.stdout).toBe(
      [
        `D1 database ${worker}: already present`,
        `D1 read replication ${worker}: already on`,
        "Rate-limit namespace ITEM_CREATE_LIMIT: already present",
        `Secret ${secret}: created`,
        "Bootstrap done. Commit wrangler.jsonc.",
        "",
      ].join("\n"),
    );
    expect(rig.account().databases).toHaveLength(1);
    expect(configProblems(rig.wrangler())).toEqual([]);
  });

  it("does not set a secret again that was stored when the answer was lost", () => {
    const rig = rigged();
    expect(rig.run({ putThenFail: secret }).status).toBe(1);
    const stored = rig.account().workers[worker]?.[secret];
    expect(stored).toBeDefined();
    expect(rig.run().status).toBe(0);
    expect(rig.account().workers[worker]?.[secret]).toBe(stored);
    expect(rig.calls().filter((args) => args[1] === "put")).toHaveLength(1);
  });

  it("derives the names from a Worker that was renamed after the template", () => {
    const rig = rigged({
      "wrangler.jsonc": (text) => text.replace('"name": "example-service"', '"name": "calendar"'),
    });
    expect(rig.run().status).toBe(0);
    expect(rig.account().databases.map((database) => database.name)).toEqual(["calendar"]);
    expect(Object.keys(rig.account().workers)).toEqual(["calendar"]);
    expect(rig.wrangler()).toContain('"database_name": "calendar"');
    expect(rig.wrangler()).toContain(
      `"namespace_id": "${namespaceId("calendar", "ITEM_CREATE_LIMIT")}"`,
    );
    expect(configProblems(rig.wrangler())).toEqual([]);
  });

  it("names the variable it needs when the environment lacks one, and calls nothing", () => {
    const rig = rigged();
    const run = rig.run({ without: ["CLOUDFLARE_API_TOKEN"] });
    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr: "Bootstrap needs CLOUDFLARE_API_TOKEN in the environment.\n",
    });
    expect(rig.calls()).toEqual([]);
    const both = rig.run({ without: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] });
    expect(both.stderr).toBe(
      "Bootstrap needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment.\n",
    );
  });

  it("refuses a secrets.json it cannot trust before it calls Wrangler", () => {
    const rig = rigged({ "secrets.json": (text) => text.replace('"generated"', '"vault"') });
    const run = rig.run();
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe(
      [
        `secrets.json row ${secret} has source "vault". The source must be "generated" or "manual".`,
        "Bootstrap needs a valid secrets.json. Run make secrets-check.",
        "",
      ].join("\n"),
    );
    expect(rig.calls()).toEqual([]);
  });

  it("prints its usage for --help and exits 0, and for an unknown option exits 2", () => {
    const rig = rigged();
    const help = serviceKit("bootstrap", ["--help"], { cwd: rig.folder });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: service-kit bootstrap");
    const bad = serviceKit("bootstrap", ["--nope"], { cwd: rig.folder });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("Usage: service-kit bootstrap");
    expect(bad.stdout).toBe("");
  });
});

const mainQueue = "example-service-to-calendar";
const deadQueue = `${mainQueue}-dlq`;

/** The template as the subscriber `calendar` of this publisher would have it: it consumes its queue and the dead letter queue. */
const subscriber = (text: string): string =>
  applyEdits(
    text,
    modify(
      text,
      ["queues"],
      {
        consumers: [
          { queue: mainQueue, max_retries: 30, dead_letter_queue: deadQueue },
          { queue: deadQueue, max_retries: 3 },
        ],
      },
      {},
    ),
  );

const asSubscriber = (): BootstrapRig => rigged({ "wrangler.jsonc": subscriber });

const subscriberFirstRun = [
  `D1 database ${worker}: created`,
  "wrangler.jsonc: updated",
  `D1 read replication ${worker}: turned on`,
  "Rate-limit namespace ITEM_CREATE_LIMIT: created",
  `Queue ${mainQueue}: created`,
  `Queue ${deadQueue}: created`,
  `Secret ${secret}: created`,
  "Bootstrap done. Commit wrangler.jsonc.",
  "",
].join("\n");

describe("make bootstrap, for a service that consumes a queue (requirement 13)", () => {
  it("creates the queue and its dead letter queue, each kept two days, with wrangler queues create", () => {
    const rig = asSubscriber();
    const run = rig.run();
    expect(run).toEqual({ status: 0, stdout: subscriberFirstRun, stderr: "" });
    expect(rig.account().queues).toEqual([
      { name: mainQueue, retentionSeconds: 172_800 },
      { name: deadQueue, retentionSeconds: 172_800 },
    ]);
    expect(rig.calls().filter((args) => args[0] === "queues" && args[1] === "create")).toEqual([
      ["queues", "create", mainQueue, "--message-retention-period-secs", "172800"],
      ["queues", "create", deadQueue, "--message-retention-period-secs", "172800"],
    ]);
  });

  it("finds each queue before it creates it", () => {
    const rig = asSubscriber();
    rig.run();
    expect(verbs(rig)).toEqual([
      "d1 list",
      "d1 create",
      "d1 list",
      "curl GET",
      "curl PUT",
      "queues info",
      "queues create",
      "queues info",
      "queues create",
      "secret list",
      "secret put",
    ]);
  });

  it("reports both queues present on a second run, and creates nothing", () => {
    const rig = asSubscriber();
    rig.run();
    const before = { account: rig.account(), calls: rig.calls().length };
    const run = rig.run();
    expect(run).toEqual({
      status: 0,
      stdout: [
        `D1 database ${worker}: already present`,
        `D1 read replication ${worker}: already on`,
        "Rate-limit namespace ITEM_CREATE_LIMIT: already present",
        `Queue ${mainQueue}: already present`,
        `Queue ${deadQueue}: already present`,
        `Secret ${secret}: already present`,
        "Bootstrap done. Commit wrangler.jsonc.",
        "",
      ].join("\n"),
      stderr: "",
    });
    expect(rig.account()).toEqual(before.account);
    expect(verbs(rig).slice(before.calls)).toEqual([
      "d1 list",
      "curl GET",
      "queues info",
      "queues info",
      "secret list",
    ]);
  });

  it("stops on Workers Free saying a retention of 172800 seconds needs Workers Paid, and makes no queue", () => {
    const rig = asSubscriber();
    const run = rig.run({ freePlan: true });
    expect(run).toEqual({
      status: 1,
      stdout: `D1 database ${worker}: created\nwrangler.jsonc: updated\nD1 read replication ${worker}: turned on\nRate-limit namespace ITEM_CREATE_LIMIT: created\n`,
      stderr: "Bootstrap stopped at Queues: a retention of 172800 seconds needs Workers Paid.\n",
    });
    expect(rig.account().queues).toEqual([]);
    expect(verbs(rig).slice(-2)).toEqual(["queues info", "queues create"]);
    expect(Object.keys(rig.account().workers)).toEqual([]);
  });

  it.each([
    { denied: "queues info" as const, verbs: ["queues info"] },
    { denied: "queues create" as const, verbs: ["queues info", "queues create"] },
  ])("names Account, Queues, Edit when $denied is refused", ({ denied, verbs: expected }) => {
    const rig = asSubscriber();
    const run = rig.run({ deny: denied });
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      "Bootstrap stopped at Queues: the API token needs Account, Queues, Edit.\n",
    );
    expect(verbs(rig).slice(5)).toEqual(expected);
  });

  it("is finished by a second run when a queue was made and the answer was lost, making no queue twice", () => {
    const rig = asSubscriber();
    const failed = rig.run({ createThenFail: mainQueue });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toBe(
      "Bootstrap stopped at Queues: wrangler queues create exited 1: ✘ [ERROR] The connection dropped after the queue was created.\n",
    );
    expect(rig.account().queues.map((queue) => queue.name)).toEqual([mainQueue]);
    const done = rig.run();
    expect(done.status).toBe(0);
    expect(done.stdout).toContain(`Queue ${mainQueue}: already present`);
    expect(done.stdout).toContain(`Queue ${deadQueue}: created`);
    expect(rig.account().queues.map((queue) => queue.name)).toEqual([mainQueue, deadQueue]);
  });

  it("never asks about a queue for a service that consumes none, and a publisher is one", () => {
    const publisher = rigged({
      "wrangler.jsonc": (text) =>
        applyEdits(
          text,
          modify(
            text,
            ["queues"],
            { producers: [{ binding: "TO_CALENDAR", queue: mainQueue }] },
            {},
          ),
        ),
    });
    expect(publisher.run()).toEqual({ status: 0, stdout: firstRun, stderr: "" });
    expect(verbs(publisher).some((verb) => verb.startsWith("queues"))).toBe(false);
    expect(publisher.account().queues).toEqual([]);
  });
});
