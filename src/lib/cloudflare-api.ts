import { runCurl } from "./curl.ts";
import type { Ran } from "./wrangler.ts";

/**
 * The few calls `make bootstrap` makes to the Cloudflare REST API, because Wrangler has no command
 * for them. They run through `curl` and not `fetch`, so the steps stay synchronous like every other
 * call of the port. The token goes to curl on its standard input, never as an argument, so it is
 * not in the process list.
 */

export interface ApiRequest {
  readonly method: "GET" | "PUT";
  readonly url: string;
  readonly token: string;
  /** The JSON body, or `undefined` for a call without one. */
  readonly body: string | undefined;
}

export interface ApiRan {
  /** The HTTP status, or `null` when no answer came. */
  readonly status: number | null;
  readonly body: string;
  /** Set when the call could not be made at all. */
  readonly error: Error | undefined;
}

export type Api = (request: ApiRequest) => ApiRan;

/** Runs `curl <args>`, feeding it `input` on its standard input. */
export type Curl = (args: readonly string[], input: string) => Ran;

const maxSeconds = 30;

/** Control characters. In the token they would add a line to the config curl reads. */
const controlCharacter = /\p{Cc}/u;

const failure = (message: string): ApiRan => ({
  status: null,
  body: "",
  error: new Error(message),
});

/** The config line that sends the token. A quote or a backslash in it is escaped. */
const tokenConfig = (token: string): string =>
  `header = "Authorization: Bearer ${token.replaceAll(/[\\"]/gu, "\\$&")}"\n`;

/** An `Api` that makes each call with `curl`. The answer's status is the last line curl writes. */
export const curlApi =
  (curl: Curl = runCurl): Api =>
  ({ method, url, token, body }) => {
    if (controlCharacter.test(token)) {
      return failure("the token holds a control character");
    }
    const run = curl(
      [
        "--silent",
        "--show-error",
        "--proto",
        "=https",
        "--max-time",
        String(maxSeconds),
        "--config",
        "-",
        "--request",
        method,
        "--header",
        "Content-Type: application/json",
        ...(body === undefined ? [] : ["--data", body]),
        "--write-out",
        "\n%{http_code}",
        url,
      ],
      tokenConfig(token),
    );
    if (run.error !== undefined) {
      return failure(`could not start curl: ${run.error.message}`);
    }
    if (run.status !== 0) {
      const said = run.stderr.trim();
      const ended = run.status === null ? "curl was stopped" : `curl exited ${String(run.status)}`;
      return failure(said === "" ? ended : said);
    }
    const cut = run.stdout.lastIndexOf("\n");
    const status = Number(run.stdout.slice(cut + 1));
    if (cut < 0 || !Number.isInteger(status) || status < 100) {
      return failure("curl printed no HTTP status");
    }
    return { status, body: run.stdout.slice(0, cut), error: undefined };
  };
