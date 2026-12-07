import { describe, expect, it } from "vitest";
import type { ApiRan, ApiRequest } from "../src/lib/cloudflare-api.ts";
import { PermissionDenied } from "../src/lib/permission-denied.ts";
import { WorkersPaidRequired } from "../src/lib/workers-paid-required.ts";
import type { Ran } from "../src/lib/wrangler.ts";
import { WranglerFailed, wranglerPort } from "../src/lib/wrangler-port.ts";

/** What `work` throws. A call that does not throw fails the test. */
const thrown = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error("the call did not fail");
};

/** Expects `work` to fail as `WranglerFailed`, saying `message`. */
const expectFailed = (work: () => unknown, message: string): void => {
  const error = thrown(work);
  expect(error).toBeInstanceOf(WranglerFailed);
  expect(error).toHaveProperty("message", message);
};

interface Call {
  readonly args: readonly string[];
  readonly capture: boolean;
  readonly input: string | undefined;
}

const ok = (stdout: string): Ran => ({ status: 0, stdout, stderr: "", error: undefined });
const failed = (stderr: string, stdout = "", status: number | null = 1): Ran => ({
  status,
  stdout,
  stderr,
  error: undefined,
});

/** A port over a runner that answers each call with `answer` and keeps the calls it got. */
const rig = (answer: Ran): { port: ReturnType<typeof wranglerPort>; calls: Call[] } => {
  const calls: Call[] = [];
  return {
    port: wranglerPort((args, capture, input) => {
      calls.push({ args, capture, input });
      return answer;
    }),
    calls,
  };
};

const listing = JSON.stringify([
  { uuid: "11111111-1111-4111-8111-111111111111", name: "example-service", version: "production" },
  { uuid: "22222222-2222-4222-8222-222222222222", name: "other" },
]);

describe("listDatabases", () => {
  it("runs wrangler d1 list --json, captured, and returns each database's id and name", () => {
    const { port, calls } = rig(ok(listing));
    expect(port.listDatabases()).toEqual([
      { id: "11111111-1111-4111-8111-111111111111", name: "example-service" },
      { id: "22222222-2222-4222-8222-222222222222", name: "other" },
    ]);
    expect(calls).toEqual([{ args: ["d1", "list", "--json"], capture: true, input: undefined }]);
  });

  it("returns no databases for an empty account", () => {
    expect(rig(ok("[]")).port.listDatabases()).toEqual([]);
  });

  it.each([
    {
      says: "text that is not JSON",
      out: "No databases here.",
      message: "something that is not JSON.",
    },
    { says: "JSON that is not a list", out: "{}", message: "no list of databases." },
    {
      says: "a database without an id",
      out: JSON.stringify([{ name: "x" }]),
      message: "no list of databases.",
    },
    {
      says: "a database without a name",
      out: JSON.stringify([{ uuid: "u" }]),
      message: "no list of databases.",
    },
    {
      says: "a database with an empty id",
      out: JSON.stringify([{ uuid: "", name: "x" }]),
      message: "no list of databases.",
    },
    {
      says: "a database with an empty name",
      out: JSON.stringify([{ uuid: "u", name: "" }]),
      message: "no list of databases.",
    },
  ])("fails, saying so, when wrangler prints $says", ({ out, message }) => {
    const error = thrown(() => rig(ok(out)).port.listDatabases());
    expect(error).toBeInstanceOf(WranglerFailed);
    expect(error).toHaveProperty("message", `wrangler d1 list --json printed ${message}`);
  });
});

describe("createDatabase", () => {
  it("runs wrangler d1 create with the name and the location hint, captured, and no input", () => {
    const { port, calls } = rig(ok("created"));
    port.createDatabase("example-service", "wnam");
    expect(calls).toEqual([
      {
        args: ["d1", "create", "example-service", "--location", "wnam"],
        capture: true,
        input: undefined,
      },
    ]);
  });
});

const databaseId = "11111111-1111-4111-8111-111111111111";
const credentials = { CLOUDFLARE_API_TOKEN: "the-token", CLOUDFLARE_ACCOUNT_ID: "acct1" };

const replicationAnswer = (mode: string): string =>
  JSON.stringify({
    success: true,
    errors: [],
    result: {
      uuid: databaseId,
      name: "example-service",
      running_in_region: "WNAM",
      read_replication: { mode },
    },
  });

const answered = (status: number | null, body: string): ApiRan => ({
  status,
  body,
  error: undefined,
});

const apiRig = (
  answer: ApiRan,
  env: Readonly<Record<string, string | undefined>> = credentials,
): { port: ReturnType<typeof wranglerPort>; requests: ApiRequest[] } => {
  const requests: ApiRequest[] = [];
  return {
    port: wranglerPort(
      () => {
        throw new Error("wrangler must not run");
      },
      (request) => {
        requests.push(request);
        return answer;
      },
      env,
    ),
    requests,
  };
};

const url = `https://api.cloudflare.com/client/v4/accounts/acct1/d1/database/${databaseId}`;

describe("readReplication", () => {
  it("gets the database from the D1 API with the token and returns the mode", () => {
    const { port, requests } = apiRig(answered(200, replicationAnswer("auto")));
    expect(port.readReplication(databaseId)).toBe("auto");
    expect(requests).toEqual([{ method: "GET", url, token: "the-token", body: undefined }]);
  });

  it("returns a mode that is not auto as it is", () => {
    expect(
      apiRig(answered(200, replicationAnswer("disabled"))).port.readReplication(databaseId),
    ).toBe("disabled");
  });

  it("puts the account id and the database id in the path as one segment each", () => {
    const { port, requests } = apiRig(answered(200, replicationAnswer("auto")), {
      ...credentials,
      CLOUDFLARE_ACCOUNT_ID: "a/b",
    });
    port.readReplication("c d");
    expect(requests[0]?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/a%2Fb/d1/database/c%20d",
    );
  });

  it.each([
    {
      says: "no token",
      env: { CLOUDFLARE_ACCOUNT_ID: "acct1" },
      missing: "CLOUDFLARE_API_TOKEN is not set",
    },
    {
      says: "an empty token",
      env: { ...credentials, CLOUDFLARE_API_TOKEN: "" },
      missing: "CLOUDFLARE_API_TOKEN is not set",
    },
    {
      says: "no account id",
      env: { CLOUDFLARE_API_TOKEN: "the-token" },
      missing: "CLOUDFLARE_ACCOUNT_ID is not set",
    },
    {
      says: "an empty account id",
      env: { ...credentials, CLOUDFLARE_ACCOUNT_ID: "" },
      missing: "CLOUDFLARE_ACCOUNT_ID is not set",
    },
    {
      says: "neither",
      env: {},
      missing: "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are not set",
    },
  ])("is refused, naming what is missing, and calls nothing, with $says", ({ env, missing }) => {
    const { port, requests } = apiRig(answered(200, replicationAnswer("auto")), env);
    const error = thrown(() => port.readReplication(databaseId));
    expect(error).toBeInstanceOf(PermissionDenied);
    expect(error).toHaveProperty("reason", missing);
    expect(error).toHaveProperty("message", missing);
    expect(requests).toEqual([]);
  });

  it("is refused like a token without the permission on a 403", () => {
    const body = JSON.stringify({ success: false, errors: [{ code: 10_000, message: "Auth" }] });
    expect(
      thrown(() => apiRig(answered(403, body)).port.readReplication(databaseId)),
    ).toBeInstanceOf(PermissionDenied);
  });

  it.each([
    { says: "a 401", status: 401, body: "{}" },
    {
      says: "a 403 that says the token is invalid",
      status: 403,
      body: JSON.stringify({ errors: [{ code: 9109, message: "Invalid access token" }] }),
    },
  ])("names the token and no permission on $says", ({ status, body }) => {
    const error = thrown(() => apiRig(answered(status, body)).port.readReplication(databaseId));
    expect(error).toBeInstanceOf(WranglerFailed);
    expect(error).toHaveProperty(
      "message",
      "Cloudflare does not accept CLOUDFLARE_API_TOKEN. Check that it is the whole token and has not been revoked or expired.",
    );
  });

  it.each([
    {
      says: "the messages of a failed answer",
      status: 500,
      body: JSON.stringify({
        errors: [
          { code: 1, message: "boom" },
          { code: 2, message: "bang" },
        ],
      }),
      message: "the Cloudflare API answered 500 to GET d1/database: boom; bang",
    },
    {
      says: "the end of an answer that is not JSON",
      status: 502,
      body: "<html>Bad gateway</html>",
      message: "the Cloudflare API answered 502 to GET d1/database: <html>Bad gateway</html>",
    },
    {
      says: "the end of an answer with no errors",
      status: 404,
      body: JSON.stringify({ errors: [] }),
      message: 'the Cloudflare API answered 404 to GET d1/database: {"errors":[]}',
    },
  ])("fails with $says", ({ status, body, message }) => {
    expectFailed(() => apiRig(answered(status, body)).port.readReplication(databaseId), message);
  });

  it.each([
    { says: "text that is not JSON", body: "ok" },
    { says: "an answer with no result", body: "{}" },
    {
      says: "an empty mode",
      body: JSON.stringify({ result: { read_replication: { mode: "" } } }),
    },
  ])("fails when the API answers 200 with $says", ({ body }) => {
    expectFailed(
      () => apiRig(answered(200, body)).port.readReplication(databaseId),
      "the Cloudflare API answered GET d1/database without a read replication mode.",
    );
  });

  it.each([
    {
      says: "a database with no read replication",
      body: JSON.stringify({ success: true, result: {} }),
    },
    {
      says: "a read replication with no mode",
      body: JSON.stringify({ success: true, result: { read_replication: {} } }),
    },
    {
      says: "a database that reports only its name",
      body: JSON.stringify({
        success: true,
        result: { uuid: databaseId, name: "example-service" },
      }),
    },
  ])("returns no mode, which is not on, when the API answers 200 with $says", ({ body }) => {
    expect(apiRig(answered(200, body)).port.readReplication(databaseId)).toBeUndefined();
  });

  it("fails, saying so, when the call could not be made", () => {
    const unreached: ApiRan = { status: null, body: "", error: new Error("curl exited 6") };
    expectFailed(
      () => apiRig(unreached).port.readReplication(databaseId),
      "could not call the Cloudflare API: curl exited 6",
    );
  });
});

describe("enableReadReplication", () => {
  it("puts read replication auto to the D1 API with the token", () => {
    const { port, requests } = apiRig(answered(200, replicationAnswer("auto")));
    port.enableReadReplication(databaseId);
    expect(requests).toEqual([
      {
        method: "PUT",
        url,
        token: "the-token",
        body: JSON.stringify({ read_replication: { mode: "auto" } }),
      },
    ]);
  });

  it("fails when the answer leaves replication at another mode", () => {
    expectFailed(() => {
      apiRig(answered(200, replicationAnswer("disabled"))).port.enableReadReplication(databaseId);
    }, "the Cloudflare API left read replication at disabled after it was asked for auto.");
  });

  it("fails when the answer to the put has no read replication mode, as when it left it at another", () => {
    for (const result of [{}, { read_replication: {} }]) {
      expectFailed(() => {
        apiRig(answered(200, JSON.stringify({ success: true, result }))).port.enableReadReplication(
          databaseId,
        );
      }, "the Cloudflare API answered PUT d1/database without a read replication mode.");
    }
  });

  it("is refused like a token without the permission on a 403", () => {
    const error = thrown(() => {
      apiRig(answered(403, "{}")).port.enableReadReplication(databaseId);
    });
    expect(error).toBeInstanceOf(PermissionDenied);
    expect(error).toHaveProperty("message", "The API token lacks a permission.");
    expect(error).not.toHaveProperty("reason", expect.any(String));
  });

  it("is refused, naming what is missing, on a missing token, and calls nothing", () => {
    const { port, requests } = apiRig(answered(200, "{}"), {});
    const error = thrown(() => {
      port.enableReadReplication(databaseId);
    });
    expect(error).toBeInstanceOf(PermissionDenied);
    expect(error).toHaveProperty(
      "reason",
      "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are not set",
    );
    expect(requests).toEqual([]);
  });

  it("names the method in a failure", () => {
    expectFailed(() => {
      apiRig(answered(500, "{}")).port.enableReadReplication(databaseId);
    }, "the Cloudflare API answered 500 to PUT d1/database: {}");
  });
});

describe("listSecrets", () => {
  it("runs wrangler secret list as JSON for the Worker and returns the names", () => {
    const { port, calls } = rig(
      ok(JSON.stringify([{ name: "A_KEY", type: "secret_text" }, { name: "B_KEY" }])),
    );
    expect(port.listSecrets("example-service")).toEqual(["A_KEY", "B_KEY"]);
    expect(calls).toEqual([
      {
        args: ["secret", "list", "--name", "example-service", "--format", "json"],
        capture: true,
        input: undefined,
      },
    ]);
  });

  it.each([
    'X [ERROR] Worker "example-service" not found.\n\nIf this is a new Worker, run `wrangler deploy` first.',
    'Worker "example-service" (env: staging) not found.',
  ])("returns no secrets for a Worker that does not exist yet: %s", (stderr) => {
    expect(rig(failed(stderr)).port.listSecrets("example-service")).toEqual([]);
  });

  it("reads the list of a call that succeeded, whatever its error output says", () => {
    const ran: Ran = {
      status: 0,
      stdout: JSON.stringify([{ name: "A_KEY" }]),
      stderr: 'Worker "w" not found.',
      error: undefined,
    };
    expect(wranglerPort(() => ran).listSecrets("w")).toEqual(["A_KEY"]);
  });

  it("does not take a failure that merely says not found for a missing Worker", () => {
    expectFailed(
      () => rig(failed("The account was not found.")).port.listSecrets("w"),
      "wrangler secret list exited 1: The account was not found.",
    );
  });

  it("does not take a Worker that is not found on stdout for a missing Worker", () => {
    expectFailed(
      () => rig(failed("", 'Worker "w" not found.')).port.listSecrets("w"),
      'wrangler secret list exited 1: Worker "w" not found.',
    );
  });

  it("does not take a missing Worker in a run that could not start for one", () => {
    const unstarted: Ran = {
      status: 1,
      stdout: "",
      stderr: 'Worker "w" not found.',
      error: new Error("spawn ENOENT"),
    };
    expectFailed(
      () => rig(unstarted).port.listSecrets("w"),
      "could not start wrangler: spawn ENOENT",
    );
  });

  it.each([
    { says: "text that is not JSON", out: "nothing", message: "something that is not JSON." },
    { says: "JSON that is not a list", out: "{}", message: "no list of secrets." },
    {
      says: "a secret without a name",
      out: JSON.stringify([{ type: "secret_text" }]),
      message: "no list of secrets.",
    },
    {
      says: "a secret with an empty name",
      out: JSON.stringify([{ name: "" }]),
      message: "no list of secrets.",
    },
  ])("fails when wrangler prints $says", ({ out, message }) => {
    const error = thrown(() => rig(ok(out)).port.listSecrets("w"));
    expect(error).toBeInstanceOf(WranglerFailed);
    expect(error).toHaveProperty("message", `wrangler secret list printed ${message}`);
  });
});

describe("putSecret", () => {
  it("runs wrangler secret put with the name and gives the value as input, never as an argument", () => {
    const { port, calls } = rig(ok("done"));
    port.putSecret("example-service", "A_KEY", "the-value-123");
    expect(calls).toEqual([
      {
        args: ["secret", "put", "A_KEY", "--name", "example-service"],
        capture: true,
        input: "the-value-123",
      },
    ]);
    expect(JSON.stringify(calls[0]?.args)).not.toContain("the-value-123");
  });

  it("does not repeat the value in the error of a failed put", () => {
    const { port } = rig(failed("something broke"));
    expectFailed(() => {
      port.putSecret("w", "A_KEY", "the-value-123");
    }, "wrangler secret put exited 1: something broke");
  });
});

const info = (name: string): string =>
  `Queue Name: ${name}\nQueue ID: 33333333-3333-4333-8333-333333333333\nCreated On: 2026-11-01T00:00:00.000Z\nNumber of Consumers: 1\n`;

describe("queueExists", () => {
  it("runs wrangler queues info with the name, captured, and no input", () => {
    const { port, calls } = rig(ok(info("a-queue")));
    expect(port.queueExists("a-queue")).toBe(true);
    expect(calls).toEqual([
      { args: ["queues", "info", "a-queue"], capture: true, input: undefined },
    ]);
  });

  it("reads the queue's name past the lines wrangler prints before it", () => {
    expect(rig(ok(`⛅️ wrangler 4.168.0\n\n${info("a-queue")}`)).port.queueExists("a-queue")).toBe(
      true,
    );
  });

  it("says a queue is missing when wrangler says it does not exist, on stderr", () => {
    const stderr =
      '✘ [ERROR] Queue "a-queue" does not exist. To create it, run: wrangler queues create a-queue';
    expect(rig(failed(stderr)).port.queueExists("a-queue")).toBe(false);
  });

  it("says a queue is missing when wrangler says it does not exist, on stdout", () => {
    expect(rig(failed("", 'Queue "a-queue" does not exist.')).port.queueExists("a-queue")).toBe(
      false,
    );
  });

  it("does not take another queue for the one asked for, whose name only contains it", () => {
    // Wrangler looks a queue up by a name filter and prints the first that matches.
    expect(rig(ok(info("a-queue-dlq"))).port.queueExists("a-queue")).toBe(false);
    expect(rig(ok(info("prefix-a-queue"))).port.queueExists("a-queue")).toBe(false);
  });

  it.each([
    ["a line that holds the label but does not start with it", "Old Queue Name: a-queue\n"],
    ["a name that is followed by more words", "Queue Name: a-queue and more\n"],
  ])("finds no queue name in %s", (_label, printed) => {
    expectFailed(
      () => rig(ok(printed)).port.queueExists("a-queue"),
      "wrangler queues info printed no queue name.",
    );
  });

  it("takes the name from a line with blanks after it, and a carriage return", () => {
    expect(rig(ok("Queue Name: a-queue  \r\nQueue ID: x\n")).port.queueExists("a-queue")).toBe(
      true,
    );
  });

  it("does not take a missing queue of another name for a missing queue", () => {
    expectFailed(
      () => rig(failed('Queue "other" does not exist.')).port.queueExists("a-queue"),
      'wrangler queues info exited 1: Queue "other" does not exist.',
    );
  });

  it("does not take a run that succeeded for a missing queue, whatever it printed", () => {
    expectFailed(
      () => rig(ok('Queue "a-queue" does not exist.\n')).port.queueExists("a-queue"),
      "wrangler queues info printed no queue name.",
    );
  });

  it("does not take a run that could not start for a missing queue", () => {
    const unstarted: Ran = {
      status: 1,
      stdout: "",
      stderr: 'Queue "a-queue" does not exist.',
      error: new Error("spawn ENOENT"),
    };
    expectFailed(
      () => rig(unstarted).port.queueExists("a-queue"),
      "could not start wrangler: spawn ENOENT",
    );
  });

  it("fails when wrangler succeeds and prints no queue name", () => {
    expectFailed(
      () => rig(ok("Created On: today\n")).port.queueExists("a-queue"),
      "wrangler queues info printed no queue name.",
    );
  });
});

describe("createQueue", () => {
  it("runs wrangler queues create with the name and the retention in seconds, captured, and no input", () => {
    const { port, calls } = rig(ok("Created queue"));
    port.createQueue("a-queue", 172_800);
    expect(calls).toEqual([
      {
        args: ["queues", "create", "a-queue", "--message-retention-period-secs", "172800"],
        capture: true,
        input: undefined,
      },
    ]);
  });

  it.each([
    {
      says: "the settings error wrangler prints for it",
      stderr: "✘ [ERROR] The specified queue settings are invalid.",
    },
    { says: "only the code of that error", stderr: "failed [code: 100128]" },
  ])("says Workers Paid is needed when wrangler prints $says", ({ stderr }) => {
    const error = thrown(() => {
      rig(failed(stderr)).port.createQueue("a-queue", 172_800);
    });
    expect(error).toBeInstanceOf(WorkersPaidRequired);
    expect(error).toHaveProperty("message", "a retention of 172800 seconds needs Workers Paid.");
  });

  it("says the retention it was given, whatever it is", () => {
    expect(() => {
      rig(failed("The specified queue settings are invalid.")).port.createQueue("q", 90_000);
    }).toThrow("a retention of 90000 seconds needs Workers Paid.");
  });

  it("does not take a run that succeeded for a refusal, whatever it printed", () => {
    expect(() => {
      rig(ok("The specified queue settings are invalid.")).port.createQueue("q", 172_800);
    }).not.toThrow();
  });

  it("does not take a run that could not start for a refusal", () => {
    const unstarted: Ran = {
      status: 1,
      stdout: "",
      stderr: "The specified queue settings are invalid.",
      error: new Error("spawn ENOENT"),
    };
    expectFailed(() => {
      rig(unstarted).port.createQueue("q", 172_800);
    }, "could not start wrangler: spawn ENOENT");
  });

  it("fails with what wrangler said for any other error", () => {
    expectFailed(() => {
      rig(failed("A queue with this name already exists.")).port.createQueue("q", 172_800);
    }, "wrangler queues create exited 1: A queue with this name already exists.");
  });
});

describe("the errors it raises", () => {
  it("name themselves, so a log line says which they are", () => {
    expect(new WorkersPaidRequired(172_800)).toMatchObject({
      name: "WorkersPaidRequired",
      message: "a retention of 172800 seconds needs Workers Paid.",
    });
    expect(new WranglerFailed("it broke")).toMatchObject({
      name: "WranglerFailed",
      message: "it broke",
    });
    expect(new PermissionDenied()).toMatchObject({
      name: "PermissionDenied",
      message: "The API token lacks a permission.",
      reason: undefined,
    });
    expect(new PermissionDenied("CLOUDFLARE_API_TOKEN is not set")).toMatchObject({
      name: "PermissionDenied",
      message: "CLOUDFLARE_API_TOKEN is not set",
      reason: "CLOUDFLARE_API_TOKEN is not set",
    });
  });
});

describe("a failed wrangler call", () => {
  const calls: readonly {
    readonly name: string;
    readonly call: (answer: Ran) => unknown;
  }[] = [
    { name: "d1 list --json", call: (answer) => rig(answer).port.listDatabases() },
    {
      name: "d1 create",
      call: (answer) => {
        rig(answer).port.createDatabase("db", "wnam");
      },
    },
    { name: "secret list", call: (answer) => rig(answer).port.listSecrets("w") },
    {
      name: "secret put",
      call: (answer) => {
        rig(answer).port.putSecret("w", "K", "v");
      },
    },
    { name: "queues info", call: (answer) => rig(answer).port.queueExists("q") },
    {
      name: "queues create",
      call: (answer) => {
        rig(answer).port.createQueue("q", 172_800);
      },
    },
  ];

  const refusals = [
    {
      says: "Authentication error [code: 10000] on stderr",
      answer: failed(
        "✘ [ERROR] A request to the Cloudflare API (/accounts/a/d1/database) failed.\n\n  Authentication error [code: 10000]",
      ),
    },
    { says: "only the code 10000", answer: failed("something [code: 10000]") },
    { says: "only the words Authentication error", answer: failed("Authentication error") },
    { says: "the words in lower case", answer: failed("authentication error") },
    { says: "Forbidden", answer: failed("403 Forbidden") },
    { says: "the refusal on stdout", answer: failed("", "Authentication error [code: 10000]") },
  ];

  const notAccepted = [
    {
      says: "Authentication error, then Invalid access token, as it does for a made-up token",
      answer: failed(
        "✘ [ERROR] A request to the Cloudflare API (/accounts/a/d1/database) failed.\n\n  Authentication error [code: 10000]\n\n✘ [ERROR] A request to the Cloudflare API (/accounts) failed.\n\n  Invalid access token [code: 9109]",
      ),
    },
    { says: "only the words Invalid access token", answer: failed("Invalid access token") },
    { says: "the words in lower case", answer: failed("invalid access token") },
    {
      says: "the answer on stdout",
      answer: failed("", "Authentication error [code: 10000]\nInvalid access token [code: 9109]"),
    },
  ];

  for (const { name, call } of calls) {
    it.each(refusals)(
      `is a refused permission for ${name} when wrangler prints $says`,
      ({ answer }) => {
        expect(() => call(answer)).toThrow(PermissionDenied);
      },
    );

    it.each(notAccepted)(
      `is no refused permission for ${name} when wrangler prints $says, and says the token is not accepted`,
      ({ answer }) => {
        expect(() => call(answer)).not.toThrow(PermissionDenied);
        expectFailed(
          () => call(answer),
          "Cloudflare does not accept CLOUDFLARE_API_TOKEN. Check that it is the whole token and has not been revoked or expired.",
        );
      },
    );

    it(`is a failure of its own, with the exit status and what wrangler said, for ${name}`, () => {
      expectFailed(
        () => call(failed("line one\n\n  line two  \n", "", 7)),
        `wrangler ${name} exited 7: line one line two`,
      );
    });

    it(`is a failure of its own, not a token Cloudflare does not accept, for the code 9109 alone, for ${name}`, () => {
      expectFailed(
        () => call(failed("Unauthorized to access requested resource [code: 9109]")),
        `wrangler ${name} exited 1: Unauthorized to access requested resource [code: 9109]`,
      );
    });

    it(`says wrangler was stopped when it has no exit status, for ${name}`, () => {
      expectFailed(() => call(failed("killed", "", null)), `wrangler ${name} was stopped: killed`);
    });

    it(`says wrangler could not start when it could not, for ${name}`, () => {
      const unstarted: Ran = {
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("spawn wrangler ENOENT"),
      };
      expectFailed(() => call(unstarted), "could not start wrangler: spawn wrangler ENOENT");
    });
  }

  it("keeps the last six lines of what wrangler said, at most 600 characters", () => {
    const lines = Array.from({ length: 10 }, (_, at) => `line ${String(at)}`);
    const { port } = rig(failed(lines.join("\n")));
    expectFailed(() => {
      port.createDatabase("db", "wnam");
    }, "wrangler d1 create exited 1: line 4 line 5 line 6 line 7 line 8 line 9");
    const long = rig(failed("x".repeat(700))).port;
    expectFailed(
      () => {
        long.createDatabase("db", "wnam");
      },
      `wrangler d1 create exited 1: ${"x".repeat(600)}`,
    );
  });

  it("reads a refusal anywhere in what wrangler said, not only at the end", () => {
    const said = `Authentication error [code: 10000]\n${"more\n".repeat(20)}`;
    expect(() => {
      rig(failed(said)).port.createDatabase("db", "wnam");
    }).toThrow(PermissionDenied);
  });
});
