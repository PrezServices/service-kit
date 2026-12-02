import { describe, expect, it } from "vitest";
import { type Curl, curlApi } from "../src/lib/cloudflare-api.ts";
import type { Ran } from "../src/lib/wrangler.ts";

const url = "https://api.cloudflare.com/client/v4/accounts/a/d1/database/d";

interface Call {
  readonly args: readonly string[];
  readonly input: string;
}

const printed = (stdout: string): Ran => ({ status: 0, stdout, stderr: "", error: undefined });

const curl = (answer: Ran): { run: Curl; calls: Call[] } => {
  const calls: Call[] = [];
  return {
    run: (args, input) => {
      calls.push({ args, input });
      return answer;
    },
    calls,
  };
};

const get = (answer: Ran, token = "t"): ReturnType<ReturnType<typeof curlApi>> =>
  curlApi(curl(answer).run)({ method: "GET", url, token, body: undefined });

describe("curlApi", () => {
  it("reads the status from the last line curl prints, and the body from what comes before it", () => {
    expect(get(printed('{"success":true}\n200'))).toEqual({
      status: 200,
      body: '{"success":true}',
      error: undefined,
    });
  });

  it("keeps a body of several lines whole", () => {
    expect(get(printed("one\ntwo\n403"))).toMatchObject({ status: 403, body: "one\ntwo" });
  });

  it("reads an empty body", () => {
    expect(get(printed("\n204"))).toEqual({ status: 204, body: "", error: undefined });
  });

  it("gives the token to curl on its input as a header, and never as an argument", () => {
    const { run, calls } = curl(printed("{}\n200"));
    curlApi(run)({ method: "GET", url, token: "secret-token", body: undefined });
    expect(calls[0]?.input).toBe('header = "Authorization: Bearer secret-token"\n');
    expect(calls[0]?.args.join(" ")).not.toContain("secret-token");
  });

  it("escapes a quote and a backslash in the token, so it stays one header", () => {
    const { run, calls } = curl(printed("{}\n200"));
    curlApi(run)({ method: "GET", url, token: 'a"b\\c"d', body: undefined });
    expect(calls[0]?.input).toBe('header = "Authorization: Bearer a\\"b\\\\c\\"d"\n');
  });

  it("sends the method, the url and a JSON body, and only over https", () => {
    const { run, calls } = curl(printed("{}\n200"));
    curlApi(run)({
      method: "PUT",
      url,
      token: "t",
      body: '{"read_replication":{"mode":"auto"}}',
    });
    expect(calls).toEqual([
      {
        args: [
          "--silent",
          "--show-error",
          "--proto",
          "=https",
          "--max-time",
          "30",
          "--config",
          "-",
          "--request",
          "PUT",
          "--header",
          "Content-Type: application/json",
          "--data",
          '{"read_replication":{"mode":"auto"}}',
          "--write-out",
          "\n%{http_code}",
          url,
        ],
        input: 'header = "Authorization: Bearer t"\n',
      },
    ]);
  });

  it("sends no --data for a call without a body", () => {
    const { run, calls } = curl(printed("{}\n200"));
    curlApi(run)({ method: "GET", url, token: "t", body: undefined });
    expect(calls[0]?.args).not.toContain("--data");
    expect(calls[0]?.args).toContain("GET");
  });

  it.each([
    { says: "a newline", token: "a\nheader = x" },
    { says: "a carriage return", token: "a\rb" },
    { says: "a tab", token: "a\tb" },
    { says: "a NUL", token: "a\u0000b" },
    { says: "a DEL", token: "a\u007Fb" },
  ])("refuses a token with $says before it runs curl", ({ token }) => {
    const { run, calls } = curl(printed("{}\n200"));
    const ran = curlApi(run)({ method: "GET", url, token, body: undefined });
    expect(ran).toEqual({
      status: null,
      body: "",
      error: new Error("the token holds a control character"),
    });
    expect(calls).toEqual([]);
  });

  it("reports what curl said when it exits with an error", () => {
    const ran = get({
      status: 6,
      stdout: "",
      stderr: "curl: (6) Could not resolve host\n",
      error: undefined,
    });
    expect(ran).toEqual({
      status: null,
      body: "",
      error: new Error("curl: (6) Could not resolve host"),
    });
  });

  it("reports the exit status when curl exits with an error and says nothing", () => {
    expect(get({ status: 28, stdout: "", stderr: " \n", error: undefined }).error?.message).toBe(
      "curl exited 28",
    );
  });

  it("reports that curl was stopped when it has no exit status", () => {
    expect(get({ status: null, stdout: "", stderr: "", error: undefined }).error?.message).toBe(
      "curl was stopped",
    );
  });

  it("reports that curl could not start when it did not", () => {
    const ran = get({
      status: null,
      stdout: "",
      stderr: "",
      error: new Error("spawn curl ENOENT"),
    });
    expect(ran).toEqual({
      status: null,
      body: "",
      error: new Error("could not start curl: spawn curl ENOENT"),
    });
  });

  it.each([
    { says: "no status line", out: "{}" },
    { says: "a status that is not a number", out: "{}\nok" },
    { says: "a status that is not a whole number", out: "{}\n20.5" },
    { says: "a status below 100", out: "{}\n99" },
    { says: "an empty status", out: "{}\n" },
  ])("reports that curl printed no HTTP status when it printed $says", ({ out }) => {
    const ran = get(printed(out));
    expect(ran.status).toBeNull();
    expect(ran.error?.message).toBe("curl printed no HTTP status");
  });

  it("takes a status of exactly 100", () => {
    expect(get(printed("{}\n100")).status).toBe(100);
  });
});
