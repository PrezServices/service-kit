import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { ContractBodySchema, ContractSchema } from "../core/schemas/contract.ts";
import { Health } from "../core/schemas/health.ts";
import type { Route } from "../core/schemas/route.ts";
import { startBuiltWorker } from "../lib/built-worker.ts";
import { loadKitConfig } from "../lib/kit-config.ts";
import {
  type Entry,
  expectedStatus,
  internalBodyCheck,
  judge,
  type Verdict,
} from "../lib/smoke-check.ts";
import { usages } from "../lib/usage.ts";
import { runWrangler, targetFlags } from "../lib/wrangler.ts";

const sampleId = "01JZ0000000000000000000000";

const usage = usages.smoke;

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const entryOf = (route: Route): Entry => (route.internal ? "internal" : "public");

/** `service-kit smoke`: 0 when every check passes, 1 when one fails, 2 for a wrong command line. */
export const run = async (argv: readonly string[], root: string): Promise<number> => {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { help: { type: "boolean", short: "h" } },
      strict: true,
    });
    if (values.help === true) {
      process.stdout.write(usage);
      return 0;
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 2;
  }
  const { api, smoke } = await loadKitConfig(root);
  const table: Readonly<Record<string, Route>> = api.routes;

  /** Set when `GET /contract` asks for a key. A contract route that sets none is public. */
  const { ownKey } = api.routes.contract;

  /** What a public caller without the contract read key is told, when the contract route asks for one. */
  const refusedContract =
    ownKey === undefined ? undefined : { error: { code: "unauthorized", message: ownKey.message } };

  /**
   * The contract read key of `.dev.vars.example`, the one a person copies to `.dev.vars`, so the smoke
   * proves that the key the README hands out opens `GET /contract` on the built worker. Only a
   * service whose contract route sets `ownKey` has one.
   */
  const devContractKey = async (): Promise<string> => {
    const example = await readFile(join(root, ".dev.vars.example"), "utf8");
    const key = /^CONTRACT_READ_KEY=(.+)$/mu.exec(example)?.[1]?.trim();
    if (key === undefined || key === "") {
      throw new Error(".dev.vars.example has no CONTRACT_READ_KEY line.");
    }
    return key;
  };

  /**
   * What the empty call to a route answers through `entry`: what the service states in
   * `smoke.answers`, else the kit's default. By default `GET /contract` has no API key and, when its
   * route sets `ownKey`, a rule of its own that refuses a public caller.
   */
  const expectedAnswer = (entry: Entry, name: string, route: Route): number =>
    expectedStatus(entry, { name, route, contract: route === api.routes.contract }, smoke.answers);

  const contractKey = ownKey === undefined ? undefined : await devContractKey();
  const state = await mkdtemp(join(tmpdir(), "service-smoke-"));
  const verdicts: Verdict[] = [];
  try {
    const migrated = runWrangler(
      root,
      ["d1", "migrations", "apply", "DB", ...targetFlags({ remote: false, persistTo: state })],
      true,
    );
    if (migrated.status !== 0) {
      throw new Error(`The migrations did not apply.\n${migrated.stdout}${migrated.stderr}`);
    }
    const worker = await startBuiltWorker(root, {
      front: "tests/smoke/wrangler.jsonc",
      readyPath: "/public/health",
      persistTo: state,
      secrets: {
        ...smoke.secrets,
        ...(contractKey === undefined ? {} : { CONTRACT_READ_KEY: contractKey }),
      },
    });
    const call = (
      entry: Entry,
      route: Route,
      init: RequestInit = {},
      search = "",
    ): Promise<Response> =>
      fetch(
        `${worker.url}/${entry}${route.path.replaceAll(/:[A-Za-z0-9_]+/gu, sampleId)}${search}`,
        {
          method: route.method,
          ...init,
        },
      );
    try {
      const publicVerdicts = await Promise.all(
        Object.entries(table).map(async ([name, route]): Promise<Verdict> => {
          const response = await call("public", route, {
            headers: { "content-type": "application/json" },
            ...(route.method === "GET" ? {} : { body: "{}" }),
          });
          const text = await response.text();
          const expected = expectedAnswer("public", name, route);
          const readsHealth = route === api.routes.health && expected === 200;
          const verdict = judge(
            `${route.method} ${route.path} (${name}) as a public caller`,
            response,
            text,
            expected,
            readsHealth ? (body) => Health.safeParse(body).success : undefined,
          );
          return readsHealth && verdict.failure === undefined
            ? { line: `${verdict.line}\n     health body ${text}`, failure: undefined }
            : verdict;
        }),
      );
      const internalVerdicts = await Promise.all(
        Object.entries(table)
          .filter(([, route]) => entryOf(route) === "internal")
          .map(async ([name, route]): Promise<Verdict> => {
            const response = await call("internal", route, {
              headers: { "content-type": "application/json" },
            });
            const text = await response.text();
            const expected = expectedAnswer("internal", name, route);
            return judge(
              `${route.method} ${route.path} (${name}) as an internal caller`,
              response,
              text,
              expected,
              internalBodyCheck(route, expected),
            );
          }),
      );
      verdicts.push(...publicVerdicts, ...internalVerdicts);
      const generated: unknown = JSON.parse(
        await readFile(join(root, "contract", "generated", "contract.json"), "utf8"),
      );
      const bundled = ContractSchema.parse(generated);
      /**
       * A contract route that sets no `ownKey` answers anyone, so what it shows a public caller is the
       * service's choice: the body its route declares for 200, which may hold less than the contract.
       * The internal caller, and a public caller with the key, still read the whole contract.
       */
      const publicContractCheck = internalBodyCheck(api.routes.contract, 200) ?? (() => false);
      const contractCall = async (
        entry: Entry,
        label: string,
        expected: number,
        headers: Record<string, string> = {},
      ): Promise<Verdict> => {
        const response = await call(entry, api.routes.contract, { headers });
        const text = await response.text();
        return judge(
          `GET /contract (contract) ${label}`,
          response,
          text,
          expected,
          expected === 200
            ? entry === "public" && ownKey === undefined
              ? publicContractCheck
              : (body) => {
                  const parsed = ContractBodySchema.safeParse(body);
                  return (
                    parsed.success &&
                    parsed.data.service !== "" &&
                    isDeepStrictEqual(
                      {
                        events: parsed.data.events,
                        api: parsed.data.api,
                        subscriptions: parsed.data.subscriptions,
                        reads: parsed.data.reads,
                      },
                      bundled,
                    )
                  );
                }
            : (body) => isDeepStrictEqual(body, refusedContract),
        );
      };
      /** A keyless contract is read with no key. A keyed one is read with its key, and refused with a wrong one. */
      const publicContractVerdicts = async (): Promise<Verdict[]> =>
        contractKey === undefined
          ? [await contractCall("public", "as a public caller with no key", 200)]
          : [
              await contractCall("public", "as a public caller with the contract read key", 200, {
                authorization: `Bearer ${contractKey}`,
              }),
              await contractCall("public", "as a public caller with a wrong key", 401, {
                authorization: `Bearer ${contractKey}-no`,
              }),
            ];
      verdicts.push(
        ...(await publicContractVerdicts()),
        await contractCall("internal", "as an internal caller with no key", 200),
        ...(await smoke.scenario({ call })),
      );
    } finally {
      await worker.stop();
    }
  } finally {
    await rm(state, { recursive: true, force: true });
  }
  for (const { line } of verdicts) {
    say(line);
  }
  const failures = verdicts.flatMap(({ failure }) => (failure === undefined ? [] : [failure]));
  if (failures.length > 0) {
    process.stderr.write(`smoke: ${failures.length} check(s) failed\n${failures.join("\n")}\n`);
    return 1;
  }
  say(`smoke: ${verdicts.length} checks passed against the built worker`);
  return 0;
};
