import * as fc from "fast-check";
import { applyEdits, modify } from "jsonc-parser";
import { describe, expect, it } from "vitest";
import {
  missingCredentials,
  queueRetentionSeconds,
  runSteps,
  type Step,
  steps,
} from "../src/lib/bootstrap-steps.ts";
import { PermissionDenied } from "../src/lib/permission-denied.ts";
import { configProblems, namespaceId } from "../src/lib/worker-ids.ts";
import { WranglerFailed } from "../src/lib/wrangler-port.ts";
import { type Call, FakeAccount } from "./support/fake-account.ts";
import { fixtureConfig as template } from "./support/fixture-config.ts";

/** Throws what it is given, whatever it is: `throw` on a literal is refused by the linters. */
const raise = (thrown: unknown): never => {
  throw thrown;
};

const secret = "EXAMPLE_WEBHOOK_SECRET";

/** A fresh account holding `text`, which defaults to the template's `wrangler.jsonc` as it ships. */
const account = (text = template): FakeAccount => new FakeAccount(text);

const d1Refusal = "Bootstrap stopped at D1: the API token needs Account, D1, Edit.";
const secretsRefusal =
  "Bootstrap stopped at Secrets: the API token needs Account, Workers Scripts, Edit.";

describe("the bootstrap steps", () => {
  it("run D1, then the rate-limit namespaces, then the queues, then the secrets, each with the permission it needs", () => {
    expect(steps.map(({ step, permission }) => ({ step, permission }))).toEqual([
      { step: "D1", permission: "Account, D1, Edit" },
      { step: "Rate-limit namespace", permission: "None" },
      { step: "Queues", permission: "Account, Queues, Edit" },
      { step: "Secrets", permission: "Account, Workers Scripts, Edit" },
    ]);
  });

  it("make everything an empty account lacks, say so, and leave a wrangler.jsonc a deploy accepts", () => {
    const cloud = account();
    expect(runSteps(cloud.context([secret]))).toBeUndefined();
    expect(cloud.lines).toEqual([
      "D1 database example-service: created",
      "wrangler.jsonc: updated",
      "D1 read replication example-service: turned on",
      "Rate-limit namespace ITEM_CREATE_LIMIT: created",
      `Secret ${secret}: created`,
    ]);
    expect(cloud.creates).toEqual(["example-service"]);
    expect(cloud.locations).toEqual(["wnam"]);
    expect(cloud.enables).toEqual(["id-of-example-service"]);
    expect(cloud.puts).toEqual([`example-service/${secret}`]);
    expect(cloud.text).toContain('"database_id": "id-of-example-service"');
    expect(cloud.text).toContain(
      `"namespace_id": "${namespaceId("example-service", "ITEM_CREATE_LIMIT")}"`,
    );
    expect(configProblems(cloud.text)).toEqual([]);
  });

  it("change nothing and report every resource as already present on a second run", () => {
    const cloud = account();
    runSteps(cloud.context([secret]));
    const after = { text: cloud.text, writes: cloud.writes.length };
    cloud.lines.length = 0;
    expect(runSteps(cloud.context([secret]))).toBeUndefined();
    expect(cloud.lines).toEqual([
      "D1 database example-service: already present",
      "D1 read replication example-service: already on",
      "Rate-limit namespace ITEM_CREATE_LIMIT: already present",
      `Secret ${secret}: already present`,
    ]);
    expect(cloud.text).toBe(after.text);
    expect(cloud.writes).toHaveLength(after.writes);
    expect(cloud.creates).toHaveLength(1);
    expect(cloud.enables).toHaveLength(1);
    expect(cloud.puts).toHaveLength(1);
  });

  it("write the id of a database that already exists, and say it did", () => {
    const cloud = account();
    cloud.databases.push({ id: "found-id", name: "example-service" });
    expect(runSteps(cloud.context([]))).toBeUndefined();
    expect(cloud.lines.slice(0, 2)).toEqual([
      "D1 database example-service: already present",
      "wrangler.jsonc: updated",
    ]);
    expect(cloud.creates).toEqual([]);
    expect(cloud.text).toContain('"database_id": "found-id"');
  });

  it("derive the names from the Worker as it is now, not the one the template shipped", () => {
    const renamed = template.replace('"name": "example-service"', '"name": "calendar-service"');
    const cloud = account(renamed);
    cloud.databases.push({ id: "template-id", name: "example-service" });
    expect(runSteps(cloud.context([secret]))).toBeUndefined();
    expect(cloud.creates).toEqual(["calendar-service"]);
    expect(cloud.puts).toEqual([`calendar-service/${secret}`]);
    expect(cloud.text).toContain('"database_name": "calendar-service"');
    expect(cloud.text).toContain('"database_id": "id-of-calendar-service"');
    expect(cloud.text).not.toContain("template-id");
    expect(cloud.text).toContain(
      `"namespace_id": "${namespaceId("calendar-service", "ITEM_CREATE_LIMIT")}"`,
    );
    expect(configProblems(cloud.text)).toEqual([]);
  });

  it("keep every byte of wrangler.jsonc it does not own, comments included", () => {
    const commented = template.replace(
      '  "compatibility_flags"',
      '  // Kept as it is.\n  "compatibility_flags"',
    );
    const cloud = account(commented);
    runSteps(cloud.context([]));
    expect(cloud.text).toContain("  // Kept as it is.\n");
    const derived = namespaceId("example-service", "ITEM_CREATE_LIMIT");
    const restored = cloud.text
      .replace("id-of-example-service", "REPLACE_WITH_D1_DATABASE_ID_FROM_BOOTSTRAP")
      .replace(`"${derived}"`, '"1001"');
    expect(restored).toBe(commented);
  });

  it("set each generated secret the Worker lacks with a value of its own, and no other", () => {
    const cloud = account();
    cloud.secrets.set("example-service", new Set(["KEEP"]));
    expect(runSteps(cloud.context(["A_KEY", "B_KEY"]))).toBeUndefined();
    expect(cloud.puts).toEqual(["example-service/A_KEY", "example-service/B_KEY"]);
    expect(cloud.stored.get("example-service/A_KEY")).toBe(cloud.values[0]);
    expect(cloud.stored.get("example-service/B_KEY")).toBe(cloud.values[1]);
    expect(cloud.values[0]).not.toBe(cloud.values[1]);
  });

  it("set only the generated secret that is missing when another is already there", () => {
    const cloud = account();
    cloud.secrets.set("example-service", new Set(["A_KEY"]));
    runSteps(cloud.context(["A_KEY", "B_KEY"]));
    expect(cloud.puts).toEqual(["example-service/B_KEY"]);
    expect(cloud.lines.slice(-2)).toEqual([
      "Secret A_KEY: already present",
      "Secret B_KEY: created",
    ]);
  });

  it("never print a secret value, in a line or in a refusal", () => {
    const cloud = account();
    // Call 8 is the first put: D1 makes 6 calls, the namespaces write once, and listing secrets is 7.
    cloud.fault = { at: 8, after: false };
    const stopped = runSteps(cloud.context(["A_KEY", "B_KEY"]));
    expect(stopped).toBeDefined();
    expect(cloud.values.length).toBeGreaterThan(0);
    for (const value of cloud.values) {
      expect(cloud.lines.join("\n")).not.toContain(value);
      expect(stopped).not.toContain(value);
    }
  });

  it("ask Cloudflare nothing about secrets when the manifest generates none", () => {
    const cloud = account();
    expect(runSteps(cloud.context([]))).toBeUndefined();
    expect(cloud.calls).not.toContain("listSecrets");
    expect(cloud.lines.some((line) => line.startsWith("Secret "))).toBe(false);
  });
});

describe("a token without a permission", () => {
  const cases: readonly {
    readonly denied: Call;
    readonly message: string;
    readonly calls: readonly Call[];
    readonly lines: readonly string[];
  }[] = [
    { denied: "listDatabases", message: d1Refusal, calls: ["listDatabases"], lines: [] },
    {
      denied: "createDatabase",
      message: d1Refusal,
      calls: ["listDatabases", "createDatabase"],
      lines: [],
    },
    {
      denied: "readReplication",
      message: d1Refusal,
      calls: ["listDatabases", "createDatabase", "listDatabases", "write", "readReplication"],
      lines: ["D1 database example-service: created", "wrangler.jsonc: updated"],
    },
    {
      denied: "enableReadReplication",
      message: d1Refusal,
      calls: [
        "listDatabases",
        "createDatabase",
        "listDatabases",
        "write",
        "readReplication",
        "enableReadReplication",
      ],
      lines: ["D1 database example-service: created", "wrangler.jsonc: updated"],
    },
    {
      denied: "listSecrets",
      message: secretsRefusal,
      calls: [
        "listDatabases",
        "createDatabase",
        "listDatabases",
        "write",
        "readReplication",
        "enableReadReplication",
        "write",
        "listSecrets",
      ],
      lines: [
        "D1 database example-service: created",
        "wrangler.jsonc: updated",
        "D1 read replication example-service: turned on",
        "Rate-limit namespace ITEM_CREATE_LIMIT: created",
      ],
    },
    {
      denied: "putSecret",
      message: secretsRefusal,
      calls: [
        "listDatabases",
        "createDatabase",
        "listDatabases",
        "write",
        "readReplication",
        "enableReadReplication",
        "write",
        "listSecrets",
        "putSecret",
      ],
      lines: [
        "D1 database example-service: created",
        "wrangler.jsonc: updated",
        "D1 read replication example-service: turned on",
        "Rate-limit namespace ITEM_CREATE_LIMIT: created",
      ],
    },
  ];

  it.each(cases)(
    "stops at the step that needs it when $denied is refused, naming the permission",
    ({ denied, message, calls, lines }) => {
      const cloud = account();
      cloud.denied.add(denied);
      expect(runSteps(cloud.context([secret]))).toBe(message);
      expect(cloud.calls).toEqual(calls);
      expect(cloud.lines).toEqual(lines);
    },
  );
});

describe("the D1 step, by what the account holds and what the API answers", () => {
  const id = "found-id";

  interface Row {
    readonly says: string;
    readonly database: "missing" | "present";
    readonly replication: "off" | "on" | "unreported";
    readonly refused?: "readReplication" | "enableReadReplication";
    /** The databases the run created, by name. Each is made at WNAM. */
    readonly creates: readonly string[];
    readonly enabled: boolean;
    readonly stopped: string | undefined;
    readonly lines: readonly string[];
    readonly calls: readonly Call[];
  }

  const rows: readonly Row[] = [
    {
      says: "makes a missing database at WNAM and turns replication on",
      database: "missing",
      replication: "off",
      creates: ["example-service"],
      enabled: true,
      stopped: undefined,
      lines: [
        "D1 database example-service: created",
        "wrangler.jsonc: updated",
        "D1 read replication example-service: turned on",
      ],
      calls: [
        "listDatabases",
        "createDatabase",
        "listDatabases",
        "write",
        "readReplication",
        "enableReadReplication",
      ],
    },
    {
      says: "leaves a present database where it is and turns replication on",
      database: "present",
      replication: "off",
      creates: [],
      enabled: true,
      stopped: undefined,
      lines: [
        "D1 database example-service: already present",
        "wrangler.jsonc: updated",
        "D1 read replication example-service: turned on",
      ],
      calls: ["listDatabases", "write", "readReplication", "enableReadReplication"],
    },
    {
      says: "turns replication on for a present database the API reports no mode for",
      database: "present",
      replication: "unreported",
      creates: [],
      enabled: true,
      stopped: undefined,
      lines: [
        "D1 database example-service: already present",
        "wrangler.jsonc: updated",
        "D1 read replication example-service: turned on",
      ],
      calls: ["listDatabases", "write", "readReplication", "enableReadReplication"],
    },
    {
      says: "changes nothing in the account for a present database with replication on",
      database: "present",
      replication: "on",
      creates: [],
      enabled: false,
      stopped: undefined,
      lines: [
        "D1 database example-service: already present",
        "wrangler.jsonc: updated",
        "D1 read replication example-service: already on",
      ],
      calls: ["listDatabases", "write", "readReplication"],
    },
    {
      says: "names Account, D1, Edit when reading the replication is refused",
      database: "present",
      replication: "off",
      refused: "readReplication",
      creates: [],
      enabled: false,
      stopped: d1Refusal,
      lines: ["D1 database example-service: already present", "wrangler.jsonc: updated"],
      calls: ["listDatabases", "write", "readReplication"],
    },
    {
      says: "names Account, D1, Edit when turning the replication on is refused",
      database: "present",
      replication: "off",
      refused: "enableReadReplication",
      creates: [],
      enabled: false,
      stopped: d1Refusal,
      lines: ["D1 database example-service: already present", "wrangler.jsonc: updated"],
      calls: ["listDatabases", "write", "readReplication", "enableReadReplication"],
    },
    {
      says: "keeps the id it wrote when the API refuses the read of a new database",
      database: "missing",
      replication: "off",
      refused: "readReplication",
      creates: ["example-service"],
      enabled: false,
      stopped: d1Refusal,
      lines: ["D1 database example-service: created", "wrangler.jsonc: updated"],
      calls: ["listDatabases", "createDatabase", "listDatabases", "write", "readReplication"],
    },
  ];

  it.each(rows)("$says", (row) => {
    const cloud = account();
    if (row.database === "present") {
      cloud.databases.push({ id, name: "example-service" });
      if (row.replication === "on") {
        cloud.replication.set(id, "auto");
      }
      if (row.replication === "unreported") {
        cloud.unreported.add(id);
      }
    }
    if (row.refused !== undefined) {
      cloud.denied.add(row.refused);
    }
    expect(runSteps(cloud.context([]), [steps[0] ?? raise("no D1 step")])).toBe(row.stopped);
    expect(cloud.calls).toEqual(row.calls);
    expect(cloud.lines).toEqual(row.lines);
    expect(cloud.creates).toEqual(row.creates);
    expect(cloud.locations).toEqual(row.creates.map(() => "wnam"));
    expect(cloud.enables).toHaveLength(row.enabled ? 1 : 0);
  });

  it("is finished by the next run when the API turned replication on and the answer was lost", () => {
    const cloud = account();
    cloud.databases.push({ id, name: "example-service" });
    // Call 0 lists, 1 writes the id, 2 reads the replication, 3 turns it on.
    cloud.fault = { at: 3, after: true };
    expect(runSteps(cloud.context([]), [steps[0] ?? raise("no D1 step")])).toBe(
      "Bootstrap stopped at D1: injected failure",
    );
    expect(cloud.replication.get(id)).toBe("auto");
    cloud.fault = undefined;
    cloud.lines.length = 0;
    expect(runSteps(cloud.context([]), [steps[0] ?? raise("no D1 step")])).toBeUndefined();
    expect(cloud.lines).toEqual([
      "D1 database example-service: already present",
      "D1 read replication example-service: already on",
    ]);
    expect(cloud.enables).toEqual([id]);
  });
});

const mainQueue = "example-service-to-calendar";
const deadQueue = "example-service-to-calendar-dlq";

/** `text` with `queues` as its `queues` section. */
const withQueues = (text: string, queues: unknown): string =>
  applyEdits(text, modify(text, ["queues"], queues, {}));

/** The template as a subscriber's: it consumes its queue, with the dead letter queue it names. */
const subscriber = (): string =>
  withQueues(template, {
    consumers: [
      { queue: mainQueue, max_retries: 30, dead_letter_queue: deadQueue },
      { queue: deadQueue, max_retries: 3 },
    ],
  });

/** The template as a publisher's: it sends to its subscriber's queue and consumes none. */
const publisher = (): string =>
  withQueues(template, { producers: [{ binding: "TO_CALENDAR", queue: mainQueue }] });

const queueRefusal = "Bootstrap stopped at Queues: the API token needs Account, Queues, Edit.";

describe("the Queues step (requirement 13)", () => {
  it("keeps a message two days", () => {
    expect(queueRetentionSeconds).toBe(172_800);
  });

  it("creates the queue the Worker consumes and its dead letter queue, each kept two days, and says so", () => {
    const cloud = account(subscriber());
    expect(runSteps(cloud.context([]))).toBeUndefined();
    expect(cloud.queueCreates).toEqual([
      { name: mainQueue, retentionSeconds: 172_800 },
      { name: deadQueue, retentionSeconds: 172_800 },
    ]);
    expect(cloud.lines.slice(-2)).toEqual([
      `Queue ${mainQueue}: created`,
      `Queue ${deadQueue}: created`,
    ]);
  });

  it("reports both queues as already present on a second run, and creates none", () => {
    const cloud = account(subscriber());
    runSteps(cloud.context([]));
    cloud.lines.length = 0;
    expect(runSteps(cloud.context([]))).toBeUndefined();
    expect(cloud.lines).toEqual([
      "D1 database example-service: already present",
      "D1 read replication example-service: already on",
      "Rate-limit namespace ITEM_CREATE_LIMIT: already present",
      `Queue ${mainQueue}: already present`,
      `Queue ${deadQueue}: already present`,
    ]);
    expect(cloud.queueCreates).toHaveLength(2);
  });

  it("creates only the queue that is missing", () => {
    const cloud = account(subscriber());
    cloud.queues.push(mainQueue);
    expect(runSteps(cloud.context([]))).toBeUndefined();
    expect(cloud.queueCreates).toEqual([{ name: deadQueue, retentionSeconds: 172_800 }]);
    expect(cloud.lines.slice(-2)).toEqual([
      `Queue ${mainQueue}: already present`,
      `Queue ${deadQueue}: created`,
    ]);
  });

  it("looks each queue up before it creates it", () => {
    const cloud = account(subscriber());
    runSteps(cloud.context([]));
    expect(cloud.calls.slice(-4)).toEqual([
      "queueExists",
      "createQueue",
      "queueExists",
      "createQueue",
    ]);
  });

  it("creates a dead letter queue that two consumers share once", () => {
    const text = withQueues(template, {
      consumers: [
        { queue: "a", dead_letter_queue: "shared-dlq" },
        { queue: "b", dead_letter_queue: "shared-dlq" },
      ],
    });
    const cloud = account(text);
    expect(runSteps(cloud.context([]))).toBeUndefined();
    expect(cloud.queueCreates.map(({ name }) => name)).toEqual(["a", "shared-dlq", "b"]);
  });

  it("stops on Workers Free with the plan to upgrade, naming the step, and makes no queue", () => {
    const cloud = account(subscriber());
    cloud.freePlan = true;
    expect(runSteps(cloud.context([secret]))).toBe(
      "Bootstrap stopped at Queues: a retention of 172800 seconds needs Workers Paid.",
    );
    expect(cloud.queues).toEqual([]);
    expect(cloud.calls.slice(-2)).toEqual(["queueExists", "createQueue"]);
    expect(cloud.puts).toEqual([]);
  });

  it.each(["queueExists", "createQueue"] as const)(
    "names Account, Queues, Edit when %s is refused",
    (denied) => {
      const cloud = account(subscriber());
      cloud.denied.add(denied);
      expect(runSteps(cloud.context([secret]))).toBe(queueRefusal);
      expect(cloud.puts).toEqual([]);
    },
  );

  it("does nothing for a Worker that consumes no queue", () => {
    const cloud = account();
    runSteps(cloud.context([]));
    expect(cloud.calls).not.toContain("queueExists");
    expect(cloud.calls).not.toContain("createQueue");
    expect(cloud.lines.some((line) => line.startsWith("Queue "))).toBe(false);
  });

  it("never creates a queue for a publisher, which only sends to the queue its subscriber made", () => {
    const cloud = account(publisher());
    expect(runSteps(cloud.context([secret]))).toBeUndefined();
    expect(cloud.calls).not.toContain("queueExists");
    expect(cloud.calls).not.toContain("createQueue");
    expect(cloud.queues).toEqual([]);
    expect(cloud.lines.some((line) => line.startsWith("Queue "))).toBe(false);
  });

  it("is finished by the next run when a queue was made and the answer was lost, making no queue twice", () => {
    const cloud = account(subscriber());
    // Calls 0 to 6 are D1 and the two writes, 7 is the look for the main queue, 8 is its creation.
    cloud.fault = { at: 8, after: true };
    expect(runSteps(cloud.context([]))).toBe("Bootstrap stopped at Queues: injected failure");
    expect(cloud.queues).toEqual([mainQueue]);
    cloud.fault = undefined;
    cloud.lines.length = 0;
    expect(runSteps(cloud.context([]))).toBeUndefined();
    expect(cloud.queueCreates.map(({ name }) => name)).toEqual([mainQueue, deadQueue]);
    expect(cloud.lines.slice(-2)).toEqual([
      `Queue ${mainQueue}: already present`,
      `Queue ${deadQueue}: created`,
    ]);
  });

  it("makes every queue the Worker consumes exactly once, with whatever was there before", () => {
    const name = fc.constantFrom("a", "b", "c", "d", "e");
    const consumer = fc.record({ queue: name, dead: fc.option(name, { nil: undefined }) });
    fc.assert(
      fc.property(
        fc.array(consumer, { maxLength: 5 }),
        fc.subarray(["a", "b", "c", "d", "e"]),
        (consumers, already) => {
          const text = withQueues(template, {
            consumers: consumers.map(({ queue, dead }) =>
              dead === undefined ? { queue } : { queue, dead_letter_queue: dead },
            ),
          });
          const cloud = account(text);
          cloud.queues.push(...already);
          const wanted = new Set(
            consumers.flatMap(({ queue, dead }) => (dead === undefined ? [queue] : [queue, dead])),
          );
          expect(runSteps(cloud.context([]))).toBeUndefined();
          expect(new Set(cloud.queues)).toEqual(new Set([...wanted, ...already]));
          expect(new Set(cloud.queues).size).toBe(cloud.queues.length);
          expect(
            cloud.queueCreates
              .map(({ name: created }) => created)
              .toSorted((a, b) => a.localeCompare(b, "en")),
          ).toEqual(
            [...wanted]
              .filter((queue) => !already.includes(queue))
              .toSorted((a, b) => a.localeCompare(b, "en")),
          );
          for (const { retentionSeconds } of cloud.queueCreates) {
            expect(retentionSeconds).toBe(172_800);
          }
          const made = cloud.queueCreates.length;
          expect(runSteps(cloud.context([]))).toBeUndefined();
          expect(cloud.queueCreates).toHaveLength(made);
        },
      ),
    );
  });
});

describe("a step that fails for another reason", () => {
  it("stops with what went wrong, naming the step", () => {
    const cloud = account();
    cloud.fault = { at: 0, after: false };
    expect(runSteps(cloud.context([secret]))).toBe("Bootstrap stopped at D1: injected failure");
    expect(cloud.calls).toEqual(["listDatabases"]);
  });

  it("stops at the first failed step and runs none after it", () => {
    const cloud = account();
    const ran: string[] = [];
    const table: Step[] = [
      {
        step: "First",
        permission: "P1",
        run: () => {
          ran.push("First");
        },
      },
      {
        step: "Second",
        permission: "P2",
        run: () => {
          ran.push("Second");
          throw new WranglerFailed("wrangler said no");
        },
      },
      {
        step: "Third",
        permission: "P3",
        run: () => {
          ran.push("Third");
        },
      },
    ];
    expect(runSteps(cloud.context([]), table)).toBe(
      "Bootstrap stopped at Second: wrangler said no",
    );
    expect(ran).toEqual(["First", "Second"]);
  });

  it("names the permission of the step that was refused, whatever the step", () => {
    const table: Step[] = [
      {
        step: "Queue",
        permission: "Account, Queues, Edit",
        run: () => {
          throw new PermissionDenied();
        },
      },
    ];
    expect(runSteps(account().context([]), table)).toBe(
      "Bootstrap stopped at Queue: the API token needs Account, Queues, Edit.",
    );
  });

  it("says what is missing before the permission when the refusal gives a reason", () => {
    const table: Step[] = [
      {
        step: "D1",
        permission: "Account, D1, Edit",
        run: () => {
          throw new PermissionDenied("CLOUDFLARE_API_TOKEN is not set");
        },
      },
    ];
    expect(runSteps(account().context([]), table)).toBe(
      "Bootstrap stopped at D1: CLOUDFLARE_API_TOKEN is not set; the API token needs Account, D1, Edit.",
    );
  });

  it("says something that is not an Error as text", () => {
    const table: Step[] = [
      {
        step: "Odd",
        permission: "None",
        run: () => {
          raise("plain text");
        },
      },
    ];
    expect(runSteps(account().context([]), table)).toBe("Bootstrap stopped at Odd: plain text");
  });

  it("finishes with nothing to report when there are no steps", () => {
    expect(runSteps(account().context([]), [])).toBeUndefined();
  });

  it("creates nothing in the account when wrangler.jsonc has no D1 database bound as DB", () => {
    const cloud = account(template.replace('"binding": "DB"', '"binding": "OTHER"'));
    expect(runSteps(cloud.context([secret]))).toBe(
      "Bootstrap stopped at D1: wrangler.jsonc has no d1_databases entry bound as DB.",
    );
    expect(cloud.calls).toEqual([]);
  });

  it("stops when a created database is not in the list", () => {
    const cloud = account();
    cloud.hideCreated = true;
    expect(runSteps(cloud.context([]))).toBe(
      "Bootstrap stopped at D1: The D1 database example-service was created, but wrangler d1 list does not show it.",
    );
    expect(cloud.writes).toEqual([]);
  });

  it("stops when wrangler.jsonc cannot be read as JSON with comments", () => {
    const cloud = account('{ "name": ');
    const stopped = runSteps(cloud.context([]));
    expect(stopped).toMatch(/^Bootstrap stopped at D1: wrangler\.jsonc is not valid JSON/u);
    expect(cloud.calls).toEqual([]);
  });
});

describe("a run that stopped halfway", () => {
  it("is finished by the next run, which creates no second database", () => {
    const cloud = account();
    // The database is created, then the write of its id fails: call 3 is the first write.
    cloud.fault = { at: 3, after: false };
    expect(runSteps(cloud.context([secret]))).toBe("Bootstrap stopped at D1: injected failure");
    expect(cloud.creates).toEqual(["example-service"]);
    expect(cloud.text).toBe(template);
    cloud.fault = undefined;
    cloud.lines.length = 0;
    expect(runSteps(cloud.context([secret]))).toBeUndefined();
    expect(cloud.creates).toEqual(["example-service"]);
    expect(cloud.lines[0]).toBe("D1 database example-service: already present");
    expect(configProblems(cloud.text)).toEqual([]);
  });

  it("is finished by the next run, which sets no secret twice", () => {
    const cloud = account();
    // Listing secrets is call 7, the first put is call 8, the second put is call 9.
    cloud.fault = { at: 9, after: false };
    expect(runSteps(cloud.context(["A_KEY", "B_KEY"]))).toBe(
      "Bootstrap stopped at Secrets: injected failure",
    );
    expect(cloud.puts).toEqual(["example-service/A_KEY"]);
    cloud.fault = undefined;
    expect(runSteps(cloud.context(["A_KEY", "B_KEY"]))).toBeUndefined();
    expect(cloud.puts).toEqual(["example-service/A_KEY", "example-service/B_KEY"]);
  });

  it("is finished by the next run when a secret was stored and the answer was lost", () => {
    const cloud = account();
    cloud.fault = { at: 8, after: true };
    expect(runSteps(cloud.context([secret]))).toBe(
      "Bootstrap stopped at Secrets: injected failure",
    );
    expect(cloud.puts).toEqual([`example-service/${secret}`]);
    cloud.fault = undefined;
    expect(runSteps(cloud.context([secret]))).toBeUndefined();
    expect(cloud.puts).toEqual([`example-service/${secret}`]);
  });
});

const workerName = fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/u);
const bindingName = fc.stringMatching(/^[A-Z][A-Z_]{0,12}$/u);
const identifier = fc.stringMatching(/^[A-Za-z0-9_-]{0,24}$/u);

interface Start {
  readonly name: string;
  readonly limiters: readonly string[];
  readonly databaseName: string;
  readonly databaseId: string;
  readonly namespace: string;
  readonly generated: readonly string[];
}

const start: fc.Arbitrary<Start> = fc.record({
  name: workerName,
  limiters: fc.uniqueArray(bindingName, { maxLength: 3 }),
  databaseName: identifier,
  databaseId: identifier,
  namespace: fc.stringMatching(/^[0-9]{0,10}$/u),
  generated: fc.uniqueArray(bindingName, { maxLength: 3 }),
});

/** A `wrangler.jsonc` with comments and a trailing comma, as an operator may have left it. */
const configOf = (begin: Start): string =>
  `{
  // Names the Worker.
  "name": "${begin.name}",
  "d1_databases": [
    { "binding": "DB", "database_name": "${begin.databaseName}", "database_id": "${begin.databaseId}" }, // the database
  ],
  "ratelimits": [
${begin.limiters
  .map(
    (limiter) =>
      `    { "name": "${limiter}", "namespace_id": "${begin.namespace}", "simple": { "limit": 5, "period": 60 } }`,
  )
  .join(",\n")}
  ],
}
`;

describe("bootstrap, for any service", () => {
  it("leaves a wrangler.jsonc a deploy accepts, and a second run changes nothing", () => {
    fc.assert(
      fc.property(start, (begin) => {
        const cloud = account(configOf(begin));
        expect(runSteps(cloud.context(begin.generated))).toBeUndefined();
        expect(configProblems(cloud.text)).toEqual([]);
        expect(cloud.text).toContain("// Names the Worker.");
        expect(cloud.text).toContain("// the database");
        const done = { text: cloud.text, creates: cloud.creates.length, puts: cloud.puts.length };
        expect(runSteps(cloud.context(begin.generated))).toBeUndefined();
        expect(cloud.text).toBe(done.text);
        expect(cloud.creates).toHaveLength(done.creates);
        expect(cloud.enables).toHaveLength(1);
        expect(cloud.puts).toHaveLength(done.puts);
      }),
    );
  });

  it("is finished by a second run after a failure at any call, with nothing made twice", () => {
    fc.assert(
      fc.property(start, fc.integer({ min: 0, max: 16 }), fc.boolean(), (begin, at, after) => {
        const cloud = account(configOf(begin));
        cloud.fault = { at, after };
        const first = runSteps(cloud.context(begin.generated));
        if (first !== undefined) {
          expect(first).toMatch(
            /^Bootstrap stopped at (D1|Rate-limit namespace|Secrets): injected failure$/u,
          );
        }
        cloud.fault = undefined;
        expect(runSteps(cloud.context(begin.generated))).toBeUndefined();
        expect(cloud.creates.filter((name) => name === begin.name)).toHaveLength(1);
        expect(cloud.enables).toHaveLength(1);
        expect(new Set(cloud.puts).size).toBe(cloud.puts.length);
        expect(cloud.puts).toHaveLength(begin.generated.length);
        expect(configProblems(cloud.text)).toEqual([]);
      }),
    );
  });
});

describe("missingCredentials", () => {
  it.each([
    { env: {}, missing: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] },
    { env: { CLOUDFLARE_API_TOKEN: "t" }, missing: ["CLOUDFLARE_ACCOUNT_ID"] },
    { env: { CLOUDFLARE_ACCOUNT_ID: "a" }, missing: ["CLOUDFLARE_API_TOKEN"] },
    {
      env: { CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "a" },
      missing: ["CLOUDFLARE_API_TOKEN"],
    },
    { env: { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" }, missing: [] },
  ])("names $missing for $env", ({ env, missing }) => {
    expect(missingCredentials(env)).toEqual(missing);
  });
});
