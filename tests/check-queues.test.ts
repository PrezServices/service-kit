import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { applyEdits, modify } from "jsonc-parser";
import { describe, expect, it, vi } from "vitest";
import type { Subscription } from "../src/core/events/delivery.ts";
import {
  type Io,
  main,
  missingQueues,
  processIo,
  run as runCheckQueues,
  subscriberQueues,
} from "../src/gates/check-queues.ts";
import { PermissionDenied } from "../src/lib/permission-denied.ts";
import { readWorkerConfig } from "../src/lib/worker-ids.ts";
import { WranglerFailed, type WranglerPort } from "../src/lib/wrangler-port.ts";
import { capturedSync } from "./support/capture.ts";
import { fixtureConfig } from "./support/fixture-config.ts";

const subscription = (subscriber: string, binding: string): Subscription => ({
  subscriber,
  types: ["example.item.created"],
  transport: "queue",
  binding,
});

const subscriptionsFile = (...entries: Subscription[]): string =>
  JSON.stringify({ subscriptions: entries, reads: [] });

/** The template's `wrangler.jsonc` with `producers` as its queue producer bindings. */
const publisher = (producers: readonly { binding: string; queue: string }[]): string =>
  applyEdits(fixtureConfig, modify(fixtureConfig, ["queues"], { producers }, {}));

const config = (producers: readonly { binding: string; queue: string }[]) =>
  readWorkerConfig(publisher(producers));

describe("subscriberQueues", () => {
  it("is empty when nobody subscribes", () => {
    expect(subscriberQueues(config([]), [])).toEqual([]);
  });

  it("names the queue the subscription's producer binding sends to", () => {
    expect(
      subscriberQueues(config([{ binding: "TO_CALENDAR", queue: "a-name-of-its-own" }]), [
        subscription("calendar", "TO_CALENDAR"),
      ]),
    ).toEqual([{ subscriber: "calendar", queue: "a-name-of-its-own" }]);
  });

  it("falls back to <publisher>-to-<subscriber> for a binding the file does not hold", () => {
    expect(subscriberQueues(config([]), [subscription("calendar", "TO_CALENDAR")])).toEqual([
      { subscriber: "calendar", queue: "example-service-to-calendar" },
    ]);
  });

  it("looks each binding up by its own name and keeps the order of the subscriptions", () => {
    expect(
      subscriberQueues(
        config([
          { binding: "TO_B", queue: "queue-b" },
          { binding: "TO_A", queue: "queue-a" },
        ]),
        [subscription("a", "TO_A"), subscription("c", "TO_C"), subscription("b", "TO_B")],
      ),
    ).toEqual([
      { subscriber: "a", queue: "queue-a" },
      { subscriber: "c", queue: "example-service-to-c" },
      { subscriber: "b", queue: "queue-b" },
    ]);
  });
});

describe("missingQueues", () => {
  const queues = [
    { subscriber: "a", queue: "q-a" },
    { subscriber: "b", queue: "q-b" },
  ];

  it("is empty when every queue exists", () => {
    expect(missingQueues(queues, () => true)).toEqual([]);
  });

  it("names the queue and its subscriber, and says this service never creates it", () => {
    expect(missingQueues(queues, (queue) => queue === "q-a")).toEqual([
      "Queue q-b does not exist. It is the queue of subscriber b, who creates it with make bootstrap. This service never creates a queue.",
    ]);
  });

  it("names each queue that is missing, in order", () => {
    expect(missingQueues(queues, () => false)).toEqual([
      expect.stringContaining("Queue q-a does not exist."),
      expect.stringContaining("Queue q-b does not exist."),
    ]);
  });
});

/** What a run printed and returned. */
interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  /** The queue each `queueExists` asked about, in order. */
  readonly asked: string[];
  /** Whether `createQueue` was ever called, which a publisher must never do. */
  readonly created: string[];
  /** How many times the account was opened. */
  readonly opened: number;
}

interface Setup {
  /** The files by name, relative to the folder the command runs in. */
  readonly files?: Record<string, string>;
  readonly env?: Record<string, string | undefined>;
  /** The queues that exist. */
  readonly queues?: readonly string[];
  /** The port call that fails, and how. */
  readonly failure?: Error;
  readonly argv?: readonly string[];
}

const credentials = { CLOUDFLARE_API_TOKEN: "token", CLOUDFLARE_ACCOUNT_ID: "account" };

const run = ({ files = {}, env = credentials, queues = [], failure, argv = [] }: Setup): Run => {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const created: string[] = [];
  let opened = 0;
  const io: Io = {
    cwd: "/work",
    read: (path) => {
      const name = path.replace(/^\/work\//u, "");
      const text = files[name];
      if (text === undefined) {
        throw new Error(`ENOENT: no such file, open '${path}'`);
      }
      return text;
    },
    env,
    wrangler: () => {
      opened += 1;
      const port: WranglerPort = {
        listDatabases: () => {
          throw new Error("a publisher does not list databases here");
        },
        createDatabase: () => {
          throw new Error("a publisher does not create databases here");
        },
        readReplication: () => {
          throw new Error("a publisher does not read replication here");
        },
        enableReadReplication: () => {
          throw new Error("a publisher does not enable replication here");
        },
        listSecrets: () => {
          throw new Error("a publisher does not list secrets here");
        },
        putSecret: () => {
          throw new Error("a publisher does not put secrets here");
        },
        queueExists: (name) => {
          asked.push(name);
          if (failure !== undefined) {
            throw failure;
          }
          return queues.includes(name);
        },
        createQueue: (name) => {
          created.push(name);
        },
      };
      return port;
    },
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
  };
  const code = main(argv, io);
  return {
    code,
    out: out.join(""),
    err: err.join(""),
    asked,
    created,
    get opened() {
      return opened;
    },
  };
};

const calendar = subscription("calendar", "TO_CALENDAR");
const mainQueue = "example-service-to-calendar";

const files = (
  entries: Subscription[],
  producers: { binding: string; queue: string }[] = entries.map(({ subscriber, binding }) => ({
    binding,
    queue: `example-service-to-${subscriber}`,
  })),
): Record<string, string> => ({
  "wrangler.jsonc": publisher(producers),
  "subscriptions.json": subscriptionsFile(...entries),
});

describe("check-queues", () => {
  it("passes, and says how many queues it found, when every subscriber's queue exists", () => {
    const result = run({ files: files([calendar]), queues: [mainQueue] });
    expect(result).toMatchObject({
      code: 0,
      out: "check-queues: ok, 1 queue exist\n",
      err: "",
      asked: [mainQueue],
    });
  });

  it("counts two queues in the plural", () => {
    const result = run({
      files: files([calendar, subscription("crm", "TO_CRM")]),
      queues: [mainQueue, "example-service-to-crm"],
    });
    expect(result.out).toBe("check-queues: ok, 2 queues exist\n");
    expect(result.asked).toEqual([mainQueue, "example-service-to-crm"]);
  });

  it("fails naming the queue that does not exist, and its subscriber", () => {
    const result = run({ files: files([calendar]), queues: [] });
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toBe(
      `check-queues: Queue ${mainQueue} does not exist. It is the queue of subscriber calendar, who creates it with make bootstrap. This service never creates a queue.\n` +
        "check-queues: FAIL (1 of 1 queue)\n",
    );
  });

  it("names every missing queue and counts them against the queues it looked for", () => {
    const result = run({
      files: files([calendar, subscription("crm", "TO_CRM"), subscription("ops", "TO_OPS")]),
      queues: ["example-service-to-crm"],
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain(`Queue ${mainQueue} does not exist.`);
    expect(result.err).toContain("Queue example-service-to-ops does not exist.");
    expect(result.err).not.toContain("Queue example-service-to-crm does not exist.");
    expect(result.err).toContain("check-queues: FAIL (2 of 3 queues)\n");
  });

  it("looks for the queue the producer binding names, not a name of its own making", () => {
    const result = run({
      files: files([calendar], [{ binding: "TO_CALENDAR", queue: "renamed-queue" }]),
      queues: [mainQueue],
    });
    expect(result.code).toBe(1);
    expect(result.asked).toEqual(["renamed-queue"]);
    expect(result.err).toContain("Queue renamed-queue does not exist.");
  });

  it("needs no credentials, and does not open the account, when nobody subscribes", () => {
    const result = run({ files: files([]), env: {} });
    expect(result).toMatchObject({
      code: 0,
      out: "check-queues: no subscriber is registered, so there is no queue to look for\n",
      err: "",
      opened: 0,
    });
  });

  it.each([
    { says: "both missing", env: {}, names: "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are" },
    {
      says: "the token missing",
      env: { CLOUDFLARE_ACCOUNT_ID: "account" },
      names: "CLOUDFLARE_API_TOKEN is",
    },
    {
      says: "the account id empty",
      env: { CLOUDFLARE_API_TOKEN: "token", CLOUDFLARE_ACCOUNT_ID: "" },
      names: "CLOUDFLARE_ACCOUNT_ID is",
    },
  ])("is skipped, not failed, with $says, and does not open the account", ({ env, names }) => {
    const result = run({ files: files([calendar]), env });
    expect(result).toMatchObject({
      code: 0,
      out: `check-queues: skipped, ${names} not set, so the account was not asked\n`,
      err: "",
      opened: 0,
    });
  });

  it("fails under --require when the credentials are missing, naming them", () => {
    const result = run({ files: files([calendar]), env: {}, argv: ["--require"] });
    expect(result).toMatchObject({
      code: 1,
      out: "",
      err: "check-queues: FAIL, CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are not set, so the account cannot be asked\n",
      opened: 0,
    });
  });

  it("asks the account under --require when it has the credentials", () => {
    const result = run({ files: files([calendar]), queues: [mainQueue], argv: ["--require"] });
    expect(result).toMatchObject({ code: 0, asked: [mainQueue] });
  });

  it("names Account, Queues, Read when the token may not look for a queue", () => {
    const result = run({ files: files([calendar]), failure: new PermissionDenied() });
    expect(result.code).toBe(1);
    expect(result.err).toBe(
      "check-queues: The API token needs Account, Queues, Read to look for a queue.\n" +
        "check-queues: FAIL (1 of 1 queue)\n",
    );
  });

  it("says what wrangler said when it fails", () => {
    const result = run({
      files: files([calendar]),
      failure: new WranglerFailed("wrangler queues info exited 1: boom"),
    });
    expect(result.code).toBe(1);
    expect(result.err).toBe(
      "check-queues: wrangler queues info exited 1: boom\ncheck-queues: FAIL (1 of 1 queue)\n",
    );
  });

  it("does not hide a failure it does not know", () => {
    expect(() => run({ files: files([calendar]), failure: new TypeError("a bug") })).toThrow(
      "a bug",
    );
  });

  it.each([
    {
      says: "a wrangler.jsonc that is not there",
      files: { "subscriptions.json": subscriptionsFile(calendar) },
      problem: "wrangler.jsonc could not be read: ENOENT",
    },
    {
      says: "a wrangler.jsonc with no Worker name",
      files: { "wrangler.jsonc": "{}", "subscriptions.json": subscriptionsFile(calendar) },
      problem: "wrangler.jsonc",
    },
    {
      says: "a subscriptions.json that is not there",
      files: { "wrangler.jsonc": publisher([]) },
      problem: "subscriptions.json could not be read: ENOENT",
    },
    {
      says: "a subscriptions.json that is not JSON",
      files: { "wrangler.jsonc": publisher([]), "subscriptions.json": "{ nope" },
      problem: "subscriptions.json could not be read: ",
    },
    {
      says: "a subscriptions.json of the wrong shape",
      files: { "wrangler.jsonc": publisher([]), "subscriptions.json": "{}" },
      problem: "subscriptions.json: subscriptions:",
    },
  ])("fails with FAIL and no account call for $says", ({ files: given, problem }) => {
    const result = run({ files: given });
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(`check-queues: ${problem}`);
    expect(result.err.endsWith("check-queues: FAIL\n")).toBe(true);
    expect(result.opened).toBe(0);
  });

  it("reads the files from --root", () => {
    const result = run({
      files: {
        "other/wrangler.jsonc": publisher([{ binding: "TO_CALENDAR", queue: mainQueue }]),
        "other/subscriptions.json": subscriptionsFile(calendar),
      },
      queues: [mainQueue],
      argv: ["--root", "/work/other"],
    });
    expect(result).toMatchObject({ code: 0, asked: [mainQueue] });
  });

  it.each([["--nonsense"], ["--root"], ["stray"]])(
    "is a usage error, exit 2, for %s",
    (...argv) => {
      const result = run({ files: files([calendar]), argv });
      expect(result.code).toBe(2);
      expect(result.out).toBe("");
      expect(result.err).toContain("Usage: service-kit check-queues");
      expect(result.opened).toBe(0);
    },
  );

  it.each([["--help"], ["-h"]])("prints the usage for %s and exits 0", (flag) => {
    const result = run({ argv: [flag] });
    expect(result.code).toBe(0);
    expect(result.out).toContain("Usage: service-kit check-queues");
    expect(result.out).toContain("never creates a queue");
    expect(result.err).toBe("");
  });

  it("fails exactly for the queues that are missing, and a publisher never creates one", () => {
    const subscribers = ["a", "b", "c", "d", "e"];
    fc.assert(
      fc.property(
        fc.subarray(subscribers, { minLength: 1 }),
        fc.subarray(subscribers.map((name) => `example-service-to-${name}`)),
        (registered, existing) => {
          const entries = registered.map((name) => subscription(name, `TO_${name.toUpperCase()}`));
          const result = run({ files: files(entries), queues: existing });
          const missing = registered.filter(
            (name) => !existing.includes(`example-service-to-${name}`),
          );
          expect(result.code).toBe(missing.length === 0 ? 0 : 1);
          const named = [...result.err.matchAll(/Queue (\S+) does not exist\./gu)].map(
            (found) => found[1],
          );
          expect(named).toEqual(missing.map((name) => `example-service-to-${name}`));
          expect(result.asked).toEqual(registered.map((name) => `example-service-to-${name}`));
          expect(result.created).toEqual([]);
        },
      ),
    );
  });
});

describe("processIo", () => {
  const root = join(tmpdir(), "a-service-folder");

  it("is the folder it is given and the process's environment", () => {
    const io = processIo(root);
    expect(io.cwd).toBe(root);
    const { env } = process;
    expect(io.env).toBe(env);
  });

  it("reads a file as text, the way it was written", () => {
    const folder = mkdtempSync(join(tmpdir(), "check-queues-io-"));
    try {
      const path = join(folder, "note.txt");
      writeFileSync(path, "queue \u00E9\n", "utf8");
      expect(processIo(root).read(path)).toBe("queue \u00E9\n");
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  it("cannot read a file that is not there, and says which", () => {
    expect(() => processIo(root).read("/no/such/check-queues-file")).toThrow(
      "/no/such/check-queues-file",
    );
  });

  it("writes to the process's output stream and to its error stream, each its own", () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const io = processIo(root);
      io.stdout("to out");
      io.stderr("to err");
      expect(out.mock.calls).toEqual([["to out"]]);
      expect(err.mock.calls).toEqual([["to err"]]);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("opens the account only when asked, and gives a port that can look for a queue", () => {
    expect(typeof processIo(root).wrangler().queueExists).toBe("function");
  });
});

describe("the check-queues run, as the CLI calls it", () => {
  const fixtureService = join(import.meta.dirname, "fixtures", "service");

  it("reads the service at the root it is given, and says on stdout that no subscriber needs a queue", () => {
    expect(capturedSync(() => runCheckQueues([], fixtureService))).toEqual({
      code: 0,
      stdout: "check-queues: no subscriber is registered, so there is no queue to look for\n",
      stderr: "",
    });
  });

  it("fails on stderr, naming the file, for a root with no service files", () => {
    const folder = mkdtempSync(join(tmpdir(), "check-queues-run-"));
    try {
      const ran = capturedSync(() => runCheckQueues([], folder));
      expect(ran.code).toBe(1);
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toMatch(
        /^check-queues: wrangler\.jsonc could not be read: .*ENOENT.*\ncheck-queues: FAIL\n$/u,
      );
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
