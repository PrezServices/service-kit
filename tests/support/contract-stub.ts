import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";

export interface ContractStubOptions {
  readonly service: string;
  /** A JSON file holding the `reads` array. It is read on each request. */
  readonly readsFile: string;
  readonly key: string;
  /**
   * A JSON file holding the `events` array, as `contract.json` has it. It is read on each request. A
   * stub without one publishes nothing, which is what a subscriber does.
   */
  readonly eventsFile?: string;
}

/**
 * Stands in for the live `/contract` of one subscriber, for the delivery journeys of
 * `.claude/skills/verify-service`. It answers `GET /contract` to the bearer key it was given with
 * the body the route of a service answers, `ContractBodySchema` in `core/zod/contract.ts`: the
 * `service`, a `version`, the `reads` of a file, the `events` of another when it has one, and an
 * empty `api` and `subscriptions`, which the journeys never look at. Everything else it answers 404.
 * The files are read on each request, so a journey can have the subscriber join (the file holds its
 * reads) or leave (the file holds `[]`), or a publisher serve one more version, without restarting
 * this server.
 */
export const createContractStub = ({
  service,
  readsFile,
  key,
  eventsFile,
}: ContractStubOptions): Server =>
  createServer((request, response) => {
    if (request.url === "/contract" && request.headers.authorization === `Bearer ${key}`) {
      const reads: unknown = JSON.parse(readFileSync(readsFile, "utf8"));
      const events: unknown =
        eventsFile === undefined ? [] : JSON.parse(readFileSync(eventsFile, "utf8"));
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({ service, version: "stub", events, api: {}, subscriptions: [], reads }),
      );
      return;
    }
    response.statusCode = 404;
    response.end("{}");
  });

/**
 * Run as `node tests/support/contract-stub.ts <port> <service name> <reads file> <key file>
 * [events file]`. The key is read from a file, and not taken from an argument or the environment, so
 * it is not in `ps`.
 */
if (import.meta.main) {
  const [port, service, readsFile, keyFile, eventsFile] = process.argv.slice(2);
  if (
    port === undefined ||
    service === undefined ||
    readsFile === undefined ||
    keyFile === undefined
  ) {
    process.stderr.write(
      "usage: contract-stub.ts <port> <service name> <reads file> <key file> [events file]\n",
    );
    process.exitCode = 2;
  } else {
    createContractStub({
      service,
      readsFile,
      key: readFileSync(keyFile, "utf8").trim(),
      ...(eventsFile === undefined ? {} : { eventsFile }),
    }).listen(Number(port), "127.0.0.1");
  }
}
