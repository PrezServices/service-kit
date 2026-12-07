import { isD1Timeout } from "../adapters/d1/timeout.ts";
import type { Ids } from "../shared/ids.ts";
import { createLogger, errorFields, type Logger, type Sink } from "../shared/log/log.ts";
import type { Principal } from "./principal.ts";

/** What an entry hands the app with each request: who sent it, and where its log lines go. */
export interface Arrival {
  readonly principal: Principal;
  readonly log: Logger;
}

export interface App {
  readonly fetch: (request: Request, arrival: Arrival) => Response | Promise<Response>;
}

export interface ServeDeps {
  readonly app: App;
  readonly ids: Ids;
  readonly sink: Sink;
}

/**
 * What every entry does with a request: gives it a request id, a ULID that every line logged for
 * it carries, hands it to the app with its principal, and logs that it came and how it was answered.
 * It answers even when the app throws, so an entry never lets an error out of the Worker.
 */
export const serve = async (
  { app, ids, sink }: ServeDeps,
  request: Request,
  principal: Principal,
): Promise<Response> => {
  const log = createLogger(sink, ids.next());
  const { pathname } = new URL(request.url);
  const who = principal.kind === "internal" ? { caller: principal.caller } : {};
  log.info("request received", {
    method: request.method,
    path: pathname,
    via: principal.kind,
    ...who,
  });
  try {
    const response = await app.fetch(request, { principal, log });
    log.info("request answered", { status: response.status });
    return response;
  } catch (error) {
    if (isD1Timeout(error)) {
      log.error("d1 timed out");
      return new Response("Service Unavailable", { status: 503 });
    }
    log.error("request failed", errorFields(error));
    return new Response("Internal Server Error", { status: 500 });
  }
};
