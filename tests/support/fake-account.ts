import type { ConfigFile, Context } from "../../src/lib/bootstrap-steps.ts";
import { PermissionDenied } from "../../src/lib/permission-denied.ts";
import { WorkersPaidRequired } from "../../src/lib/workers-paid-required.ts";
import type { Database, WranglerPort } from "../../src/lib/wrangler-port.ts";

/** A call that may be made to fail: each port call and each write of `wrangler.jsonc`, in the order made. */
export type Call =
  | "listDatabases"
  | "createDatabase"
  | "readReplication"
  | "enableReadReplication"
  | "listSecrets"
  | "putSecret"
  | "queueExists"
  | "createQueue"
  | "write";

/** The longest a message may stay in a queue on the Workers Free plan: one day. */
const freePlanRetentionSeconds = 86_400;

export interface Fault {
  /** The call to fail, counting from 0 over every call of the run. */
  readonly at: number;
  /** The call does its work first and then fails, as a crash after the API answered would. */
  readonly after: boolean;
}

const injected = new Error("injected failure");

/**
 * A Cloudflare account and a `wrangler.jsonc` kept in memory, behind the ports the steps use. It
 * counts what was created and set, so a test can say that nothing was made twice, and it fails the
 * call a test names.
 */
export class FakeAccount {
  public readonly databases: Database[] = [];
  public readonly secrets = new Map<string, Set<string>>();
  /** `worker/name` of each secret put, in order. */
  public readonly puts: string[] = [];
  /** The value each secret was last put with, by `worker/name`. */
  public readonly stored = new Map<string, string>();
  /** The name of each database created, in order. */
  public readonly creates: string[] = [];
  /** The location hint each database was created with, in the order of `creates`. */
  public readonly locations: string[] = [];
  /** The read replication mode of each database, by id. A database not listed has it off, as a new one does. */
  public readonly replication = new Map<string, "auto" | "disabled">();
  /** The databases the API reports no read replication mode for, as it does for one that has never had it set. */
  public readonly unreported = new Set<string>();
  /** The id of each database read replication was turned on for, in order. */
  public readonly enables: string[] = [];
  /** The queues of the account, by name. */
  public readonly queues: string[] = [];
  /** Each queue created, in order, with the retention it was asked for. */
  public readonly queueCreates: { readonly name: string; readonly retentionSeconds: number }[] = [];
  /** The account is on Workers Free, which refuses a retention of more than a day. */
  public freePlan = false;
  public readonly lines: string[] = [];
  public readonly writes: string[] = [];
  public readonly calls: Call[] = [];
  public text: string;
  public fault: Fault | undefined;
  public denied = new Set<Call>();
  /** Hide a database from `listDatabases` after it is created, as an eventually consistent list would. */
  public hideCreated = false;
  private counter = 0;

  public constructor(text: string) {
    this.text = text;
  }

  /** The values `generate` has handed out, in order. */
  public readonly values: string[] = [];

  /** Runs `work` as a call of kind `call`, failing it if a test asked. */
  private call<T>(call: Call, work: () => T): T {
    if (this.denied.has(call)) {
      this.calls.push(call);
      throw new PermissionDenied();
    }
    const at = this.calls.length;
    this.calls.push(call);
    if (this.fault?.at === at) {
      if (this.fault.after) {
        work();
      }
      throw injected;
    }
    return work();
  }

  public readonly wrangler: WranglerPort = {
    listDatabases: () =>
      this.call("listDatabases", () =>
        this.hideCreated
          ? this.databases.filter((database) => !this.creates.includes(database.name))
          : [...this.databases],
      ),
    createDatabase: (name, location) => {
      this.call("createDatabase", () => {
        this.databases.push({ id: `id-of-${name}`, name });
        this.creates.push(name);
        this.locations.push(location);
      });
    },
    readReplication: (databaseId) =>
      this.call("readReplication", () =>
        this.unreported.has(databaseId)
          ? undefined
          : (this.replication.get(databaseId) ?? "disabled"),
      ),
    enableReadReplication: (databaseId) => {
      this.call("enableReadReplication", () => {
        this.replication.set(databaseId, "auto");
        this.enables.push(databaseId);
      });
    },
    listSecrets: (worker) => this.call("listSecrets", () => [...(this.secrets.get(worker) ?? [])]),
    queueExists: (name) => this.call("queueExists", () => this.queues.includes(name)),
    createQueue: (name, retentionSeconds) => {
      this.call("createQueue", () => {
        if (this.freePlan && retentionSeconds > freePlanRetentionSeconds) {
          throw new WorkersPaidRequired(retentionSeconds);
        }
        this.queues.push(name);
        this.queueCreates.push({ name, retentionSeconds });
      });
    },
    putSecret: (worker, name, value) => {
      this.call("putSecret", () => {
        this.secrets.set(worker, (this.secrets.get(worker) ?? new Set<string>()).add(name));
        this.puts.push(`${worker}/${name}`);
        this.stored.set(`${worker}/${name}`, value);
      });
    },
  };

  public readonly file: ConfigFile = {
    read: () => this.text,
    write: (next) => {
      this.call("write", () => {
        this.text = next;
        this.writes.push(next);
      });
    },
  };

  /** A step context over this account, setting `generated` and handing out numbered values. */
  public context(generated: readonly string[]): Context {
    return {
      wrangler: this.wrangler,
      file: this.file,
      generated,
      generate: () => {
        this.counter += 1;
        const value = `generated-value-${String(this.counter)}`;
        this.values.push(value);
        return value;
      },
      say: (line) => {
        this.lines.push(line);
      },
    };
  }
}
