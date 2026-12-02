import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, modify } from "jsonc-parser";
import { afterEach, describe, expect, it } from "vitest";
import { type BootstrapRig, bootstrapRig } from "./support/bootstrap-run.ts";

/**
 * The command as `service-kit check-queues` runs it, a real process over a real `wrangler.jsonc` and
 * `subscriptions.json`, with `wrangler` standing in for the account as it does for bootstrap.
 */
const mainQueue = "example-service-to-calendar";

const rigs: BootstrapRig[] = [];

afterEach(() => {
  for (const rig of rigs.splice(0)) {
    rig.dispose();
  }
});

/** A publisher with one registered subscriber, `calendar`, and the producer binding that sends to it. */
const publisher = (): BootstrapRig => {
  const rig = bootstrapRig({
    "wrangler.jsonc": (text) =>
      applyEdits(
        text,
        modify(text, ["queues"], { producers: [{ binding: "TO_CALENDAR", queue: mainQueue }] }, {}),
      ),
  });
  rigs.push(rig);
  writeFileSync(
    join(rig.folder, "subscriptions.json"),
    JSON.stringify({
      subscriptions: [
        {
          subscriber: "calendar",
          types: ["example.item.created"],
          transport: "queue",
          binding: "TO_CALENDAR",
        },
      ],
      reads: [],
    }),
  );
  return rig;
};

/** The account holds `queue`, which its subscriber made. */
const withQueue = (rig: BootstrapRig, queue: string): void => {
  writeFileSync(
    join(rig.folder, "account.json"),
    JSON.stringify({ ...rig.account(), queues: [{ name: queue, retentionSeconds: 172_800 }] }),
  );
};

const check = (rig: BootstrapRig, ...flags: string[]): string[] => [
  "check-queues",
  ...flags,
  "--root",
  rig.folder,
];

describe("check-queues as a process", () => {
  it("fails naming the queue and its subscriber when the subscriber has not made it", () => {
    const rig = publisher();
    const run = rig.run({ command: check(rig) });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe(
      `check-queues: Queue ${mainQueue} does not exist. It is the queue of subscriber calendar, who creates it with make bootstrap. This service never creates a queue.\n` +
        "check-queues: FAIL (1 of 1 queue)\n",
    );
    expect(rig.calls()).toEqual([["queues", "info", mainQueue]]);
  });

  it("passes once the subscriber has made the queue, and still creates nothing", () => {
    const rig = publisher();
    withQueue(rig, mainQueue);
    const run = rig.run({ command: check(rig) });
    expect(run).toEqual({ status: 0, stdout: "check-queues: ok, 1 queue exist\n", stderr: "" });
    expect(rig.account().queues).toEqual([{ name: mainQueue, retentionSeconds: 172_800 }]);
    expect(rig.calls()).toEqual([["queues", "info", mainQueue]]);
  });

  it("does not take the subscriber's dead letter queue for its queue", () => {
    const rig = publisher();
    withQueue(rig, `${mainQueue}-dlq`);
    const run = rig.run({ command: check(rig) });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`Queue ${mainQueue} does not exist.`);
  });

  it("names Account, Queues, Read when the token may not look for a queue", () => {
    const rig = publisher();
    const run = rig.run({ command: check(rig), deny: "queues info" });
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      "check-queues: The API token needs Account, Queues, Read to look for a queue.\n" +
        "check-queues: FAIL (1 of 1 queue)\n",
    );
  });

  it("is skipped without the credentials, asking nothing, so make verify passes anywhere", () => {
    const rig = publisher();
    const run = rig.run({ command: check(rig), without: ["CLOUDFLARE_API_TOKEN"] });
    expect(run).toEqual({
      status: 0,
      stdout:
        "check-queues: skipped, CLOUDFLARE_API_TOKEN is not set, so the account was not asked\n",
      stderr: "",
    });
    expect(rig.calls()).toEqual([]);
  });

  it("fails under --require without the credentials, which is what a deploy needs", () => {
    const rig = publisher();
    const run = rig.run({
      command: check(rig, "--require"),
      without: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
    });
    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "check-queues: FAIL, CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are not set, so the account cannot be asked\n",
    });
    expect(rig.calls()).toEqual([]);
  });
});
