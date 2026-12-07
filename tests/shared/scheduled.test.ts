import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import { D1TimeoutError } from "../../src/core/adapters/d1/timeout.ts";
import { defineJob, type Job } from "../../src/core/jobs/job.ts";
import { runDueJobs } from "../../src/core/jobs/scheduled.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { collectLines } from "../support/lines.ts";
import { wiredOf } from "../support/wired.ts";

const everyDay = "0 6 * * *";
const everyHour = "0 * * * *";

const runWith = async (jobs: readonly Job[], cron: string) => {
  const lines = collectLines();
  const wired = wiredOf();
  await runDueJobs(
    { jobs, wired, log: createLogger(lines.sink, "01JZ0000000000000000000001") },
    cron,
  );
  return lines.entries.map((entry) => [entry.level, entry.fields.msg, entry.fields.job]);
};

const ran: string[] = [];

const recording = (name: string, cron: string): Job =>
  defineJob({
    name,
    cron,
    run: () => {
      ran.push(name);
      return Promise.resolve();
    },
  });

describe("the scheduled runner", () => {
  it("runs every job whose cron is the one that fired, and no other", async () => {
    ran.length = 0;
    await runWith(
      [
        recording("daily-a", everyDay),
        recording("hourly", everyHour),
        recording("daily-b", everyDay),
      ],
      everyDay,
    );
    expect(ran.toSorted((left, right) => left.localeCompare(right, "en"))).toEqual([
      "daily-a",
      "daily-b",
    ]);
  });

  it("runs nothing when no job has the cron that fired", async () => {
    ran.length = 0;
    expect(await runWith([recording("daily", everyDay)], "5 5 * * *")).toEqual([]);
    expect(ran).toEqual([]);
  });

  it("logs when each job started and finished, and the cron it started for", async () => {
    const lines = collectLines();
    const wired = wiredOf();
    await runDueJobs(
      {
        jobs: [recording("daily", everyDay)],
        wired,
        log: createLogger(lines.sink, "01JZ0000000000000000000001"),
      },
      everyDay,
    );
    expect(lines.entries).toMatchObject([
      { level: "info", fields: { msg: "job started", job: "daily", cron: everyDay } },
      { level: "info", fields: { msg: "job finished", job: "daily" } },
    ]);
  });

  it("does not stop the other jobs when one rejects, and logs the failure with the job's name and error", async () => {
    ran.length = 0;
    const lines = collectLines();
    const wired = wiredOf();
    const failing = defineJob({
      name: "failing",
      cron: everyDay,
      run: () => Promise.reject(new Error("the database is gone")),
    });
    await runDueJobs(
      {
        jobs: [recording("first", everyDay), failing, recording("last", everyDay)],
        wired,
        log: createLogger(lines.sink, "01JZ0000000000000000000001"),
      },
      everyDay,
    );
    expect(ran.toSorted((left, right) => left.localeCompare(right, "en"))).toEqual([
      "first",
      "last",
    ]);
    const failures = lines.entries.filter((entry) => entry.fields.msg === "job failed");
    expect(failures).toMatchObject([
      { level: "error", fields: { job: "failing", error: "Error: the database is gone" } },
    ]);
    expect(
      lines.entries
        .filter((entry) => entry.fields.msg === "job finished")
        .map((entry) => entry.fields.job),
    ).toEqual(["first", "last"]);
  });

  it("does not stop the other jobs when one throws before its first await", async () => {
    ran.length = 0;
    const lines = collectLines();
    const wired = wiredOf();
    const throwing = defineJob({
      name: "throwing",
      cron: everyDay,
      run: () => {
        throw new Error("no await here");
      },
    });
    await runDueJobs(
      {
        jobs: [throwing, recording("after", everyDay)],
        wired,
        log: createLogger(lines.sink, "01JZ0000000000000000000001"),
      },
      everyDay,
    );
    expect(ran).toEqual(["after"]);
    expect(lines.entries.filter((entry) => entry.fields.msg === "job failed")).toMatchObject([
      { fields: { job: "throwing", error: "Error: no await here" } },
    ]);
  });

  it.each([
    ["the timeout itself", () => new D1TimeoutError(5000)],
    [
      "a query error that holds the statement around it",
      () =>
        new Error('Failed query: select "name" from "items" where "id" = ?\nparams: Secret name', {
          cause: new D1TimeoutError(5000),
        }),
    ],
  ])("logs a D1 timeout, %s, with the job's name and no statement", async (_name, timeout) => {
    ran.length = 0;
    const lines = collectLines();
    const wired = wiredOf();
    const hung = defineJob({
      name: "hung",
      cron: everyDay,
      run: () => Promise.reject(timeout()),
    });
    await runDueJobs(
      {
        jobs: [hung, recording("after", everyDay)],
        wired,
        log: createLogger(lines.sink, "01JZ0000000000000000000001"),
      },
      everyDay,
    );
    expect(ran).toEqual(["after"]);
    const timeouts = lines.entries.filter((entry) => entry.fields.msg === "d1 timed out");
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toMatchObject({ level: "error", fields: { job: "hung" } });
    expect(lines.entries.filter((entry) => entry.fields.msg === "job failed")).toEqual([]);
    const logged = JSON.stringify(lines.entries);
    expect(logged).not.toMatch(/select|params|Failed query|Secret name/u);
    expect(timeouts[0]?.fields).not.toHaveProperty("error");
    expect(timeouts[0]?.fields).not.toHaveProperty("stack");
  });

  it("logs a failure that is not an Error, and carries on", async () => {
    const reason: unknown = "just a string";
    const lines = collectLines();
    const wired = wiredOf();
    const odd = defineJob({
      name: "odd",
      cron: everyDay,
      run: () => {
        throw reason;
      },
    });
    await runDueJobs(
      { jobs: [odd], wired, log: createLogger(lines.sink, "01JZ0000000000000000000001") },
      everyDay,
    );
    expect(lines.entries.filter((entry) => entry.fields.msg === "job failed")).toMatchObject([
      { fields: { job: "odd", error: "just a string" } },
    ]);
  });

  it("runs each due job in a call of `scoped` of its own, and none for a job that is not due", async () => {
    const scopes = new AsyncLocalStorage<string[]>();
    const opened: string[][] = [];
    const scoped = <T>(work: () => Promise<T>): Promise<T> => {
      const scope: string[] = [];
      opened.push(scope);
      return scopes.run(scope, work);
    };
    const inScope = (name: string, cron: string): Job =>
      defineJob({
        name,
        cron,
        run: async () => {
          await Promise.resolve();
          scopes.getStore()?.push(name);
          if (name === "failing") {
            throw new Error("the work failed");
          }
        },
      });
    const lines = collectLines();
    await runDueJobs(
      {
        jobs: [
          inScope("daily-a", everyDay),
          inScope("hourly", everyHour),
          inScope("failing", everyDay),
          inScope("daily-b", everyDay),
        ],
        wired: wiredOf(),
        log: createLogger(lines.sink, "01JZ0000000000000000000001"),
        scoped,
      },
      everyDay,
    );
    expect(opened).toEqual([["daily-a"], ["failing"], ["daily-b"]]);
    expect(lines.entries.filter((entry) => entry.fields.msg === "job failed")).toMatchObject([
      { fields: { job: "failing", error: "Error: the work failed" } },
    ]);
  });

  it("starts every due job before it waits for any of them, so a slow job does not hold the others back", async () => {
    const order: string[] = [];
    let release: (() => void) | undefined;
    const slow = defineJob({
      name: "slow",
      cron: everyDay,
      run: async () => {
        order.push("slow started");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        order.push("slow finished");
      },
    });
    const quick = defineJob({
      name: "quick",
      cron: everyDay,
      run: () => {
        order.push("quick ran");
        release?.();
        return Promise.resolve();
      },
    });
    await runWith([slow, quick], everyDay);
    expect(order).toEqual(["slow started", "quick ran", "slow finished"]);
  });

  it("waits for every job to finish before it answers", async () => {
    let finished = false;
    const slow = defineJob({
      name: "slow",
      cron: everyDay,
      run: async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 20);
        });
        finished = true;
      },
    });
    await runWith([slow], everyDay);
    expect(finished).toBe(true);
  });

  it("hands each job the wired use cases and ports of the service and a logger that tags the run", async () => {
    const lines = collectLines();
    const wired = wiredOf();
    let seen: unknown;
    const inspecting = defineJob({
      name: "inspecting",
      cron: everyDay,
      run: (given, log) => {
        seen = given;
        log.info("inside");
        return Promise.resolve();
      },
    });
    await runDueJobs(
      { jobs: [inspecting], wired, log: createLogger(lines.sink, "01JZ0000000000000000000007") },
      everyDay,
    );
    expect(seen).toBe(wired);
    expect(lines.entries.map((entry) => entry.fields.requestId)).toEqual([
      "01JZ0000000000000000000007",
      "01JZ0000000000000000000007",
      "01JZ0000000000000000000007",
    ]);
  });
});
