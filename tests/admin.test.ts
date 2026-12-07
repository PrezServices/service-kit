import { afterEach, describe, expect, it } from "vitest";
import { type ApiKeys, authenticate, parseApiKey } from "../src/core/http/api-keys.ts";
import { parseStoredApiKey } from "../src/core/schemas/stored-api-key.ts";
import { type AdminRig, adminRig } from "./support/admin-run.ts";

const rigs: AdminRig[] = [];

const newRig = (): AdminRig => {
  const rig = adminRig();
  rigs.push(rig);
  return rig;
};

afterEach(() => {
  for (const rig of rigs.splice(0)) {
    rig.dispose();
  }
});

/** The key `keys create` printed, taken from the line that starts `Key: `. */
const printedKey = (stdout: string): string => {
  const line = stdout.split("\n").find((candidate) => candidate.startsWith("Key: "));
  expect(line, `no "Key: " line in ${stdout}`).toBeDefined();
  return (line ?? "").slice("Key: ".length);
};

const created = (rig: AdminRig, name: string): { readonly key: string; readonly keyId: string } => {
  const run = rig.run(["keys", "create", name]);
  expect(run.status, run.stderr).toBe(0);
  const key = printedKey(run.stdout);
  const parsed = parseApiKey(key);
  expect(parsed).toBeDefined();
  return { key, keyId: parsed?.keyId ?? "" };
};

/** The operator-key lookup the Worker uses, over the rows the stubbed database holds. */
const storedKeys = (rig: AdminRig): ApiKeys => ({
  get: (keyId) => {
    const [row] = rig.query(`SELECT * FROM api_keys WHERE id = '${keyId}'`);
    return Promise.resolve(
      row === undefined
        ? undefined
        : parseStoredApiKey({
            keyId: row["id"],
            name: row["name"],
            secretHash: row["secret_hash"],
            createdAt: row["created_at"],
            revokedAt: row["revoked_at"],
          }),
    );
  },
});

describe("service-kit admin keys create", () => {
  it("stores a row, prints the key once, and the key opens the door the Worker guards", async () => {
    const rig = newRig();
    const run = rig.run(["keys", "create", "dev"]);
    expect(run.status, run.stderr).toBe(0);
    const key = printedKey(run.stdout);
    expect(run.stdout.split(key)).toHaveLength(2);
    const parsed = parseApiKey(key);
    expect(parsed?.keyId).toBeDefined();

    const [row] = rig.query("SELECT * FROM api_keys");
    expect(row).toMatchObject({ id: parsed?.keyId, name: "dev", revoked_at: null });
    expect(JSON.stringify(row)).not.toContain(parsed?.secret ?? "missing");
    expect(run.stdout).toContain(`Created key ${parsed?.keyId ?? "missing"} (dev).`);

    const outcome = await authenticate(storedKeys(rig), `Bearer ${key}`);
    expect(outcome).toEqual({ ok: true, value: parsed?.keyId });
  });

  it("makes a different key every time", () => {
    const rig = newRig();
    const first = created(rig, "dev");
    const second = created(rig, "dev");
    expect(second.key).not.toBe(first.key);
    expect(second.keyId).not.toBe(first.keyId);
    expect(rig.query("SELECT id FROM api_keys")).toHaveLength(2);
  });

  it("keeps a name with quotes and SQL in it byte for byte, and prints it on one line", () => {
    const rig = newRig();
    const name = "it's \"me\"'); DROP TABLE api_keys; --";
    const { keyId } = created(rig, name);
    expect(rig.query(`SELECT name FROM api_keys WHERE id = '${keyId}'`)).toEqual([{ name }]);
    const listed = rig.run(["keys", "list"]);
    expect(listed.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(listed.stdout).toContain(name);
  });

  it("keeps a name that holds the transaction words wrangler removes from a statement", async () => {
    const rig = newRig();
    const name = "ops BEGIN TRANSACTION; bot COMMIT; BEGIN TRANSACTION; end";
    const run = rig.run(["keys", "create", name]);
    expect(run.status, run.stderr).toBe(0);
    const key = printedKey(run.stdout);
    const parsed = parseApiKey(key);
    expect(run.stdout).toContain(`(${name}).`);
    expect(rig.query("SELECT name, typeof(name) AS type FROM api_keys")).toEqual([
      { name, type: "text" },
    ]);
    expect(rig.run(["keys", "list"]).stdout).toContain(`  ${name}  created `);
    expect(await authenticate(storedKeys(rig), `Bearer ${key}`)).toEqual({
      ok: true,
      value: parsed?.keyId,
    });
  });
});

describe("service-kit admin keys revoke", () => {
  it("revokes an active key, says so, and the key stops working", async () => {
    const rig = newRig();
    const { key, keyId } = created(rig, "dev");
    const before = await authenticate(storedKeys(rig), `Bearer ${key}`);
    expect(before.ok).toBe(true);

    const run = rig.run(["keys", "revoke", keyId]);
    expect(run).toEqual({ status: 0, stdout: `Revoked ${keyId}.\n`, stderr: "" });
    const [row] = rig.query("SELECT revoked_at FROM api_keys");
    expect(row?.["revoked_at"]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);

    const after = await authenticate(storedKeys(rig), `Bearer ${key}`);
    expect(after).toEqual({ ok: false, error: "unauthorized" });
  });

  it("does nothing for a key that does not exist: exit 1, no output but the message", () => {
    const rig = newRig();
    created(rig, "dev");
    const before = rig.query("SELECT * FROM api_keys");
    const run = rig.run(["keys", "revoke", "01JZ0000000000000000000000"]);
    expect(run).toEqual({ status: 1, stdout: "", stderr: "No active key has that id.\n" });
    expect(rig.query("SELECT * FROM api_keys")).toEqual(before);
  });

  it("does nothing for a key that is already revoked, and leaves the first revoked time", () => {
    const rig = newRig();
    const { keyId } = created(rig, "dev");
    expect(rig.run(["keys", "revoke", keyId]).status).toBe(0);
    const revoked = rig.query("SELECT * FROM api_keys");
    const again = rig.run(["keys", "revoke", keyId]);
    expect(again).toEqual({ status: 1, stdout: "", stderr: "No active key has that id.\n" });
    expect(rig.query("SELECT * FROM api_keys")).toEqual(revoked);
  });

  it("reads an id with a quote in it as an id, not as SQL", () => {
    const rig = newRig();
    const { keyId } = created(rig, "dev");
    const run = rig.run(["keys", "revoke", `${keyId}' OR '1'='1`]);
    expect(run.status).toBe(1);
    expect(rig.query("SELECT revoked_at FROM api_keys")).toEqual([{ revoked_at: null }]);
  });
});

describe("service-kit admin keys list", () => {
  it("prints nothing when there are no keys", () => {
    expect(newRig().run(["keys", "list"])).toEqual({ status: 0, stdout: "", stderr: "" });
  });

  it("prints one line per key with id, name, created and revoked or active, and no secret", () => {
    const rig = newRig();
    const live = created(rig, "web app");
    const gone = created(rig, "old laptop");
    rig.run(["keys", "revoke", gone.keyId]);

    const run = rig.run(["keys", "list"]);
    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
    const lines = run.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    const rows = rig.query("SELECT id, name, created_at, revoked_at, secret_hash FROM api_keys");
    const row = (keyId: string): Record<string, unknown> =>
      rows.find((candidate) => candidate["id"] === keyId) ?? {};
    const line = (keyId: string): string =>
      lines.find((candidate) => candidate.startsWith(keyId)) ?? "";

    expect(line(live.keyId)).toBe(
      `${live.keyId}  web app  created ${String(row(live.keyId)["created_at"])}  active`,
    );
    expect(line(gone.keyId)).toBe(
      `${gone.keyId}  old laptop  created ${String(row(gone.keyId)["created_at"])}  revoked ${String(row(gone.keyId)["revoked_at"])}`,
    );
    for (const { key } of [live, gone]) {
      expect(run.stdout).not.toContain(parseApiKey(key)?.secret ?? "missing");
    }
    for (const stored of rows) {
      expect(run.stdout).not.toContain(String(stored["secret_hash"]));
    }
  });

  it("asks the database only for the columns it prints", () => {
    const rig = newRig();
    created(rig, "dev");
    rig.run(["keys", "list"]);
    const statements = rig.calls().map((args) => args[args.indexOf("--command") + 1] ?? "");
    const listing = statements.at(-1) ?? "";
    expect(listing).toMatch(/^SELECT id, name, created_at, revoked_at FROM api_keys/u);
    expect(listing).not.toMatch(/secret_hash|\*/u);
  });

  it("prints a name with a line break in it on one line", () => {
    const rig = newRig();
    created(rig, "two\nlines\tand\u0007bell");
    const run = rig.run(["keys", "list"]);
    expect(run.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(run.stdout).toContain("two\\u000alines\\u0009and\\u0007bell");
  });
});

describe("service-kit admin command line", () => {
  const unusable = [
    { says: "no arguments", args: [] as string[] },
    { says: "only the group", args: ["keys"] },
    { says: "an unknown group", args: ["users", "list"] },
    { says: "an unknown action", args: ["keys", "frob"] },
    { says: "create with no name", args: ["keys", "create"] },
    { says: "create with an empty name", args: ["keys", "create", ""] },
    { says: "create with a blank name", args: ["keys", "create", "   "] },
    { says: "create with two names", args: ["keys", "create", "a", "b"] },
    { says: "revoke with no id", args: ["keys", "revoke"] },
    { says: "revoke with two ids", args: ["keys", "revoke", "a", "b"] },
    { says: "list with an argument", args: ["keys", "list", "extra"] },
    { says: "an option it does not know", args: ["keys", "list", "--bogus"] },
    { says: "--persist-to with --remote", args: ["keys", "list", "--remote", "--persist-to", "x"] },
  ];

  it.each(unusable)(
    "refuses $says with the usage and exit 2, and never calls wrangler",
    ({ args }) => {
      const rig = newRig();
      const run = rig.run(args);
      expect(run.status).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("Usage:");
      expect(rig.calls()).toEqual([]);
    },
  );

  it("runs against the local database unless passed --remote", () => {
    const rig = newRig();
    rig.run(["keys", "list"]);
    rig.run(["keys", "list", "--remote"]);
    const [local, remote] = rig.calls();
    expect(local?.slice(0, 4)).toEqual(["d1", "execute", "DB", "--local"]);
    expect(remote?.slice(0, 4)).toEqual(["d1", "execute", "DB", "--remote"]);
    expect(local).not.toContain("--remote");
    expect(remote).not.toContain("--local");
  });

  it("passes --persist-to through for a local database", () => {
    const rig = newRig();
    rig.run(["keys", "list", "--persist-to", "somewhere"]);
    const [call] = rig.calls();
    const at = call?.indexOf("--persist-to") ?? -1;
    expect(at).toBeGreaterThan(-1);
    expect(call?.[at + 1]).toMatch(/somewhere$/u);
  });

  it("takes a name that starts with a dash after --", () => {
    const rig = newRig();
    const run = rig.run(["keys", "create", "--", "-dev"]);
    expect(run.status, run.stderr).toBe(0);
    expect(rig.query("SELECT name FROM api_keys")).toEqual([{ name: "-dev" }]);
  });
});

describe("service-kit admin when wrangler does not do the work", () => {
  it("prints no key and exits 1 when the insert behind keys create fails", () => {
    const rig = newRig();
    const run = rig.run(["keys", "create", "dev"], { failOn: "INSERT" });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("the stub was told to fail INSERT");
    expect(run.stderr).not.toMatch(/sk_[0-9A-Z]{26}_/u);
    expect(rig.query("SELECT * FROM api_keys")).toEqual([]);
  });

  const odd = [
    { says: "something that is not JSON", answer: "text" as const, why: "did not print JSON" },
    {
      says: "a statement that did not succeed",
      answer: "failed" as const,
      why: "failed statement",
    },
    { says: "two results for one statement", answer: "two" as const, why: "does not know" },
  ];

  it.each(odd)("prints no key and exits 1 when wrangler answers $says", ({ answer, why }) => {
    const rig = newRig();
    const run = rig.run(["keys", "create", "dev"], { answer });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(why);
  });

  it("says revoke failed, not that no key matched, when the update fails", () => {
    const rig = newRig();
    const { keyId } = created(rig, "dev");
    const run = rig.run(["keys", "revoke", keyId], { failOn: "UPDATE" });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("the stub was told to fail UPDATE");
    expect(run.stderr).not.toContain("No active key");
  });

  it("exits 1 and prints no key when wrangler cannot be started", () => {
    const rig = newRig();
    const run = rig.run(["keys", "create", "dev"], { missing: true });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("could not start wrangler");
  });
});
