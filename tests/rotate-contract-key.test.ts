import { describe, expect, it } from "vitest";
import type { RegistryConfig } from "../src/lib/kit-config.ts";
import type { ContractAnswer } from "../src/ops/bindings.ts";
import {
  type Io,
  main,
  repoArgs,
  repoOf,
  type Tool,
  workerArgs,
} from "../src/ops/rotate-contract-key.ts";
import { registryOwner, registryRepository } from "./support/cli.ts";
import { registryExactly, service } from "./support/contracts-run.ts";

/**
 * `service-kit rotate-contract-key` against a fake runner: no key is made, no secret written and no
 * service asked. The fake records each call of `wrangler` and `gh` with what it was given on its
 * standard input, which is where the key must be and nowhere else.
 */
interface Call {
  readonly tool: Tool;
  readonly args: readonly string[];
  readonly input: string;
}

interface Setup {
  readonly argv?: readonly string[];
  readonly registry?: string | Error;
  /** The `registry` of `kit.config.ts`, or an error for a config that cannot be loaded. */
  readonly settings?: RegistryConfig | Error;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Why a call fails, or nothing when it works. */
  readonly failing?: (call: Call) => string | undefined;
  /** What a service answers to the contract read with the new key, by the number of the attempt. */
  readonly answer?: (url: string, key: string, attempt: number) => ContractAnswer | Error;
  /** The keys made, one for each run of the command. */
  readonly keys?: readonly string[];
}

interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly calls: readonly Call[];
  /** The repository the registry was read from, each time it was read. */
  readonly read: readonly string[];
  readonly asked: readonly { url: string; key: string }[];
  readonly slept: readonly number[];
  readonly made: number;
}

const cloudflare = { CLOUDFLARE_API_TOKEN: "cf-token", CLOUDFLARE_ACCOUNT_ID: "cf-account" };
const alphaAndBeta = registryExactly(service("alpha"), service("beta"));
const ok = (): ContractAnswer => ({ status: 200, body: "{}" });

const rotate = async ({
  argv = [],
  registry = alphaAndBeta,
  settings = { repository: registryRepository, owner: registryOwner },
  env = cloudflare,
  failing = () => undefined,
  answer = ok,
  keys = ["new-key-1"],
}: Setup = {}): Promise<Ran> => {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Call[] = [];
  const read: string[] = [];
  const asked: { url: string; key: string }[] = [];
  const slept: number[] = [];
  const attempts = new Map<string, number>();
  let made = 0;
  const io: Io = {
    env,
    settings: () =>
      settings instanceof Error ? Promise.reject(settings) : Promise.resolve(settings),
    registry: (repository) => {
      read.push(repository);
      if (registry instanceof Error) {
        throw registry;
      }
      return registry;
    },
    run: (tool, args, input) => {
      const call = { tool, args, input };
      calls.push(call);
      const why = failing(call);
      if (why !== undefined) {
        throw new Error(why);
      }
    },
    contract: (url, key) => {
      asked.push({ url, key });
      const attempt = (attempts.get(url) ?? 0) + 1;
      attempts.set(url, attempt);
      const given = answer(url, key, attempt);
      return given instanceof Error ? Promise.reject(given) : Promise.resolve(given);
    },
    sleep: (milliseconds) => {
      slept.push(milliseconds);
      return Promise.resolve();
    },
    newKey: () => {
      const key = keys[made] ?? `new-key-${String(made + 1)}`;
      made += 1;
      return key;
    },
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
  };
  const code = await main(argv, io);
  return { code, out: out.join(""), err: err.join(""), calls, read, asked, slept, made };
};

describe("the arguments that write a key", () => {
  it("puts the Worker secret of a service by its name, and sets the secret of its repository", () => {
    expect(workerArgs("alpha")).toEqual(["secret", "put", "CONTRACT_READ_KEY", "--name", "alpha"]);
    expect(repoOf(registryOwner, "alpha")).toBe("acme/alpha");
    expect(repoOf("other-owner", "alpha")).toBe("other-owner/alpha");
    expect(repoArgs(registryOwner, "alpha")).toEqual([
      "secret",
      "set",
      "CONTRACT_READ_KEY",
      "--repo",
      "acme/alpha",
    ]);
  });
});

describe("rotate-contract-key", () => {
  it("writes one new key to the Worker and the repository of each service, then asks each for its contract with it", async () => {
    const ran = await rotate();
    expect(ran.code).toBe(0);
    expect(ran.calls).toEqual([
      { tool: "wrangler", args: workerArgs("alpha"), input: "new-key-1" },
      { tool: "wrangler", args: workerArgs("beta"), input: "new-key-1" },
      { tool: "gh", args: repoArgs(registryOwner, "alpha"), input: "new-key-1" },
      { tool: "gh", args: repoArgs(registryOwner, "beta"), input: "new-key-1" },
    ]);
    expect(ran.asked).toEqual([
      { url: "https://alpha.example.com/contract", key: "new-key-1" },
      { url: "https://beta.example.com/contract", key: "new-key-1" },
    ]);
    expect(ran.out).toBe(
      [
        "rotate-contract-key: wrote the Worker secret CONTRACT_READ_KEY of alpha",
        "rotate-contract-key: wrote the Worker secret CONTRACT_READ_KEY of beta",
        "rotate-contract-key: wrote the repository secret CONTRACT_READ_KEY of acme/alpha",
        "rotate-contract-key: wrote the repository secret CONTRACT_READ_KEY of acme/beta",
        "rotate-contract-key: alpha answers its contract with the new key",
        "rotate-contract-key: beta answers its contract with the new key",
        "rotate-contract-key: ok, 2 services have the new key",
        "",
      ].join("\n"),
    );
    expect(ran.err).toBe("");
  });

  it("gives the key on standard input and nowhere else", async () => {
    const ran = await rotate({ keys: ["the-secret-key-value"] });
    for (const call of ran.calls) {
      expect(call.input).toBe("the-secret-key-value");
      expect(call.args.join(" ")).not.toContain("the-secret-key-value");
    }
    expect(ran.out + ran.err).not.toContain("the-secret-key-value");
  });

  it("makes a new key on each run, so a run again puts right a run that stopped half way", async () => {
    const first = await rotate({ keys: ["first-key"] });
    const second = await rotate({ keys: ["second-key"] });
    expect(new Set(first.calls.map(({ input }) => input))).toEqual(new Set(["first-key"]));
    expect(new Set(second.calls.map(({ input }) => input))).toEqual(new Set(["second-key"]));
    expect(first.made).toBe(1);
    expect(second.calls).toHaveLength(4);
    expect(second.code).toBe(0);
  });

  it("makes one key for every service of a run", async () => {
    const ran = await rotate({
      registry: registryExactly(service("alpha"), service("beta"), service("gamma")),
    });
    expect(ran.made).toBe(1);
    expect(new Set(ran.calls.map(({ input }) => input)).size).toBe(1);
    expect(ran.calls).toHaveLength(6);
    expect(ran.out.endsWith("rotate-contract-key: ok, 3 services have the new key\n")).toBe(true);
  });

  describe("a target that cannot be written", () => {
    it("is named, the others are still written, and the run fails", async () => {
      const ran = await rotate({
        failing: ({ tool, args }) =>
          tool === "wrangler" && args.includes("beta") ? "wrangler secret put exited 1" : undefined,
      });
      expect(ran.code).toBe(1);
      expect(ran.calls.map(({ tool, args }) => `${tool} ${args.at(-1) ?? ""}`)).toEqual([
        "wrangler alpha",
        "wrangler beta",
        "gh acme/alpha",
        "gh acme/beta",
      ]);
      expect(ran.err).toBe(
        [
          "rotate-contract-key: Cannot write the Worker secret CONTRACT_READ_KEY of beta: wrangler secret put exited 1.",
          "rotate-contract-key: FAIL (1 problem). Run it again: every run writes a new key to every target.",
          "",
        ].join("\n"),
      );
    });

    it("is not asked for its contract when its Worker did not take the key", async () => {
      const ran = await rotate({
        failing: ({ tool, args }) =>
          tool === "wrangler" && args.includes("beta") ? "no" : undefined,
      });
      expect(ran.asked).toEqual([{ url: "https://alpha.example.com/contract", key: "new-key-1" }]);
    });

    it("is asked for its contract when only its repository secret failed, the Worker did take the key", async () => {
      const ran = await rotate({
        failing: ({ tool }) => (tool === "gh" ? "HTTP 403" : undefined),
      });
      expect(ran.asked).toHaveLength(2);
      expect(ran.code).toBe(1);
      expect(ran.err).toContain(
        "rotate-contract-key: Cannot write the repository secret CONTRACT_READ_KEY of acme/alpha: HTTP 403.\n",
      );
      expect(ran.err).toContain(
        "rotate-contract-key: Cannot write the repository secret CONTRACT_READ_KEY of acme/beta: HTTP 403.\n",
      );
      expect(ran.err).toContain("FAIL (2 problems).");
    });

    it("never prints the key, even when the tool says it in its error", async () => {
      const ran = await rotate({
        keys: ["leaky-key-123"],
        failing: ({ input }) => `bad secret ${input}`,
      });
      expect(ran.code).toBe(1);
      expect(ran.err).toContain("bad secret [redacted].");
      expect(ran.out + ran.err).not.toContain("leaky-key-123");
    });
  });

  describe("asking a service for its contract with the new key", () => {
    it("tries again, with a pause, until the Worker has the key", async () => {
      const ran = await rotate({
        registry: registryExactly(service("alpha")),
        answer: (_url, _key, attempt) => (attempt < 3 ? { status: 401, body: "" } : ok()),
      });
      expect(ran.code).toBe(0);
      expect(ran.asked).toHaveLength(3);
      expect(ran.slept).toEqual([2000, 2000]);
    });

    it("gives up after five attempts and four pauses, and says what it saw", async () => {
      const ran = await rotate({
        registry: registryExactly(service("alpha")),
        answer: () => ({ status: 401, body: "" }),
      });
      expect(ran.code).toBe(1);
      expect(ran.asked).toHaveLength(5);
      expect(ran.slept).toEqual([2000, 2000, 2000, 2000]);
      expect(ran.err).toContain(
        "rotate-contract-key: alpha does not answer its contract at https://alpha.example.com/contract with the new key: HTTP 401.\n",
      );
      expect(ran.out).toBe(
        "rotate-contract-key: wrote the Worker secret CONTRACT_READ_KEY of alpha\nrotate-contract-key: wrote the repository secret CONTRACT_READ_KEY of acme/alpha\n",
      );
    });

    it("says why when the service cannot be reached, and never says the key", async () => {
      const ran = await rotate({
        keys: ["verify-key-xyz"],
        registry: registryExactly(service("alpha")),
        answer: (_url, key) => new Error(`connect ECONNREFUSED, sent ${key}`),
      });
      expect(ran.code).toBe(1);
      expect(ran.err).toContain("with the new key: connect ECONNREFUSED, sent [redacted].\n");
      expect(ran.out + ran.err).not.toContain("verify-key-xyz");
    });

    it("keeps the name of an error that ends in Error, which is only an Error to be told apart", async () => {
      const ran = await rotate({
        registry: registryExactly(service("alpha")),
        answer: () => new TypeError("fetch failed"),
      });
      expect(ran.err).toContain(
        "rotate-contract-key: alpha does not answer its contract at https://alpha.example.com/contract with the new key: TypeError: fetch failed.\n",
      );
    });

    it("takes any 2xx as proof", async () => {
      const ran = await rotate({
        registry: registryExactly(service("alpha")),
        answer: () => ({ status: 299, body: "" }),
      });
      expect(ran.code).toBe(0);
      expect(ran.asked).toHaveLength(1);
    });

    it.each([199, 300])("does not take a %i as proof", async (status) => {
      const ran = await rotate({
        registry: registryExactly(service("alpha")),
        answer: () => ({ status, body: "" }),
      });
      expect(ran.code).toBe(1);
      expect(ran.err).toContain(`HTTP ${String(status)}.`);
    });

    it("skips a service that has no production URL, which is no problem", async () => {
      const ran = await rotate({
        registry: registryExactly({ name: "alpha", urls: {} }, service("beta")),
      });
      expect(ran.code).toBe(0);
      expect(ran.asked).toEqual([{ url: "https://beta.example.com/contract", key: "new-key-1" }]);
      expect(ran.out).toContain(
        "rotate-contract-key: SKIP alpha: no production URL in services.json.\n",
      );
      expect(ran.out.endsWith("rotate-contract-key: ok, 2 services have the new key\n")).toBe(true);
    });
  });

  describe("what it needs to write", () => {
    it("fails naming each of CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID that is not set, and writes nothing", async () => {
      const both = await rotate({ env: {} });
      expect(both).toMatchObject({
        code: 1,
        out: "",
        err: "rotate-contract-key: FAIL, CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set to write a Worker secret\n",
        calls: [],
        made: 0,
      });
      const token = await rotate({ env: { CLOUDFLARE_ACCOUNT_ID: "cf-account" } });
      expect(token.err).toBe(
        "rotate-contract-key: FAIL, CLOUDFLARE_API_TOKEN must be set to write a Worker secret\n",
      );
      const account = await rotate({ env: { CLOUDFLARE_API_TOKEN: "cf-token" } });
      expect(account.err).toBe(
        "rotate-contract-key: FAIL, CLOUDFLARE_ACCOUNT_ID must be set to write a Worker secret\n",
      );
      const empty = await rotate({ env: { ...cloudflare, CLOUDFLARE_ACCOUNT_ID: "" } });
      expect(empty.err).toContain("CLOUDFLARE_ACCOUNT_ID must be set");
      expect(empty.calls).toEqual([]);
    });

    it("reads the registry from the repository kit.config.ts names, and writes to the repositories of its owner", async () => {
      const ran = await rotate({
        settings: { repository: "other-owner/other-registry", owner: "other-owner" },
      });
      expect(ran.code).toBe(0);
      expect(ran.read).toEqual(["other-owner/other-registry"]);
      expect(ran.calls.filter((call) => call.tool === "gh").map((call) => call.args)).toEqual([
        repoArgs("other-owner", "alpha"),
        repoArgs("other-owner", "beta"),
      ]);
    });

    it("fails, and writes nothing, when kit.config.ts cannot be loaded, before it reads the registry", async () => {
      const ran = await rotate({ settings: new Error("kit.config.ts has no registry") });
      expect(ran).toMatchObject({ code: 1, out: "", calls: [], read: [], asked: [], made: 0 });
      expect(ran.err).toBe("rotate-contract-key: kit.config.ts has no registry\n");
    });

    it("fails, and writes nothing, when the registry cannot be read", async () => {
      const ran = await rotate({ registry: new Error("gh: HTTP 404") });
      expect(ran).toMatchObject({ code: 1, out: "", calls: [], asked: [], made: 0 });
      expect(ran.err).toContain("gh: HTTP 404");
      expect(ran.err).toContain(
        "rotate-contract-key: FAIL, the registered services are not known\n",
      );
    });
  });

  describe("--dry-run", () => {
    it("names each secret it would write, and makes no key, writes nothing and asks nothing", async () => {
      const ran = await rotate({ argv: ["--dry-run"], env: {} });
      expect(ran).toMatchObject({ code: 0, err: "", calls: [], asked: [], slept: [], made: 0 });
      expect(ran.out).toBe(
        [
          "rotate-contract-key: would write the Worker secret CONTRACT_READ_KEY of alpha",
          "rotate-contract-key: would write the repository secret CONTRACT_READ_KEY of acme/alpha",
          "rotate-contract-key: would write the Worker secret CONTRACT_READ_KEY of beta",
          "rotate-contract-key: would write the repository secret CONTRACT_READ_KEY of acme/beta",
          "rotate-contract-key: dry run, 2 services, no key made and nothing written",
          "",
        ].join("\n"),
      );
    });

    it("still needs the registry", async () => {
      const ran = await rotate({ argv: ["--dry-run"], registry: new Error("no gh") });
      expect(ran.code).toBe(1);
      expect(ran.calls).toEqual([]);
    });
  });

  describe("usage", () => {
    it("prints the usage for --help and exits 0", async () => {
      const ran = await rotate({ argv: ["--help"] });
      expect(ran.code).toBe(0);
      expect(ran.out).toContain("Usage: service-kit rotate-contract-key [--dry-run]");
      expect(ran.calls).toEqual([]);
    });

    it.each([
      ["a flag it does not know", ["--force"], "Unknown option '--force'."],
      ["an argument", ["alpha"], "It takes no argument but --dry-run.\n\nUsage:"],
    ])("exits 2 with the usage for %s", async (_what, argv, said) => {
      const ran = await rotate({ argv });
      expect(ran.code).toBe(2);
      expect(ran.err.startsWith(said)).toBe(true);
      expect(ran.err).toContain("Usage: service-kit rotate-contract-key [--dry-run]");
      expect(ran.calls).toEqual([]);
      expect(ran.made).toBe(0);
    });
  });
});
