import { describe, expect, it } from "vitest";
import { createFeedReader, type FeedBinding } from "../../src/core/adapters/workers/feed-reader.ts";
import { readFeedPage, readPrunedFeed } from "../../src/core/schemas/feed-page.ts";
import { probeEvent } from "../support/probe.ts";

const event = probeEvent({ number: 1, subject: 1, seq: 1 });

const binding = (answer: () => Response) => {
  const requests: Request[] = [];
  const served: FeedBinding = {
    fetch: (request) => {
      requests.push(request);
      return Promise.resolve(answer());
    },
  };
  return { served, requests };
};

describe("readFeedPage", () => {
  it("answers the events of a page whole, with the fields it has no use for kept", () => {
    const page = { events: [{ ...event, extra: "kept" }], nextAfter: 1 };
    expect(readFeedPage(page)).toEqual({ ok: true, value: [{ ...event, extra: "kept" }] });
  });

  it("answers no events for an empty page", () => {
    expect(readFeedPage({ events: [], nextAfter: 0 })).toEqual({ ok: true, value: [] });
  });

  it("keeps an event that is not an envelope, for handle to ignore, so long as it has a pos", () => {
    expect(readFeedPage({ events: [{ pos: 4, hello: "world" }] })).toEqual({
      ok: true,
      value: [{ pos: 4, hello: "world" }],
    });
  });

  it.each([
    ["a body that is not an object", "secret-value", ["(body): invalid_type"]],
    ["a page without events", { nextAfter: 1 }, ["events: invalid_type"]],
    ["events that are not a list", { events: "secret-value" }, ["events: invalid_type"]],
    [
      "an event without a pos",
      { events: [{ id: "secret-value" }] },
      ["events.0.pos: invalid_type"],
    ],
    ["an event with a pos of 0", { events: [{ pos: 0 }] }, ["events.0.pos: too_small"]],
    [
      "an event with a pos that is not whole",
      { events: [{ pos: 1.5 }] },
      ["events.0.pos: invalid_type"],
    ],
  ])("names where %s went wrong, and never the value", (_name, body, problems) => {
    const read = readFeedPage(body);
    expect(read).toEqual({ ok: false, error: problems });
    expect(JSON.stringify(read)).not.toContain("secret-value");
  });
});

describe("readPrunedFeed", () => {
  it("answers how far the feed was pruned", () => {
    expect(readPrunedFeed({ prunedThrough: 12 })).toEqual({ ok: true, value: 12 });
  });

  it("takes a prunedThrough of 0, which is a feed nothing was pruned from", () => {
    expect(readPrunedFeed({ prunedThrough: 0 })).toEqual({ ok: true, value: 0 });
  });

  it("ignores a field it has no use for", () => {
    expect(readPrunedFeed({ prunedThrough: 3, extra: "kept nowhere" })).toEqual({
      ok: true,
      value: 3,
    });
  });

  it.each([
    ["a body that is not an object", "secret-value", ["(body): invalid_type"]],
    ["a body without prunedThrough", { other: 1 }, ["prunedThrough: invalid_type"]],
    [
      "a prunedThrough that is not a number",
      { prunedThrough: "secret-value" },
      ["prunedThrough: invalid_type"],
    ],
    ["a prunedThrough below 0", { prunedThrough: -1 }, ["prunedThrough: too_small"]],
    ["a prunedThrough that is not whole", { prunedThrough: 1.5 }, ["prunedThrough: invalid_type"]],
  ])("names where %s went wrong, and never the value", (_name, body, problems) => {
    const read = readPrunedFeed(body);
    expect(read).toEqual({ ok: false, error: problems });
    expect(JSON.stringify(read)).not.toContain("secret-value");
  });
});

describe("createFeedReader", () => {
  it("asks the binding for the events after a pos, of the types and versions the subscriber reads", async () => {
    const feed = binding(() => Response.json({ events: [event], nextAfter: 1 }));
    const answer = await createFeedReader(feed.served, [
      { type: "a.created", version: 1 },
      { type: "a.changed", version: 2 },
    ]).read(7);
    expect(answer).toEqual({ kind: "events", events: [event] });
    expect(feed.requests).toHaveLength(1);
    expect(feed.requests[0]?.method).toBe("GET");
    const url = new URL(feed.requests[0]?.url ?? "");
    expect(url.pathname).toBe("/events");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      after: "7",
      types: "a.created@1,a.changed@2",
    });
  });

  it("asks for every type when the subscriber names none", async () => {
    const feed = binding(() => Response.json({ events: [], nextAfter: 0 }));
    await createFeedReader(feed.served, []).read(0);
    expect(Object.fromEntries(new URL(feed.requests[0]?.url ?? "").searchParams)).toEqual({
      after: "0",
    });
  });

  it("throws the status when the feed does not answer 200", async () => {
    const feed = binding(() => new Response("ana@example.test", { status: 503 }));
    await expect(createFeedReader(feed.served, []).read(0)).rejects.toThrow(
      new Error("The feed answered 503."),
    );
  });

  it("throws that it was not JSON, and not the start of what it was", async () => {
    const feed = binding(() => new Response("ana@example.test is not json"));
    const failure = await createFeedReader(feed.served, [])
      .read(0)
      .catch((error: unknown) => error);
    expect(failure).toEqual(new Error("The feed did not answer JSON."));
  });

  it("throws the fields of a page that is not the feed's, and not their values", async () => {
    const feed = binding(() => Response.json({ events: [{ pos: 0, email: "ana@example.test" }] }));
    const failure = await createFeedReader(feed.served, [])
      .read(0)
      .catch((error: unknown) => error);
    expect(failure).toEqual(
      new Error("The feed's page is not one the subscriber can read: events.0.pos: too_small."),
    );
  });

  it("throws every field of a page that is wrong in more than one place, one after the other", async () => {
    const feed = binding(() => Response.json({ events: [{ pos: 0 }, { pos: "two" }] }));
    const failure = await createFeedReader(feed.served, [])
      .read(0)
      .catch((error: unknown) => error);
    expect(failure).toEqual(
      new Error(
        "The feed's page is not one the subscriber can read: events.0.pos: too_small, events.1.pos: invalid_type.",
      ),
    );
  });

  it("answers pruned, with how far, when the feed answers 410", async () => {
    const feed = binding(() => Response.json({ prunedThrough: 40 }, { status: 410 }));
    expect(await createFeedReader(feed.served, []).read(3)).toEqual({
      kind: "pruned",
      prunedThrough: 40,
    });
  });

  it("throws the fields of a 410 that is not the feed's, and not their values", async () => {
    const feed = binding(() => Response.json({ prunedThrough: "secret-value" }, { status: 410 }));
    const failure = await createFeedReader(feed.served, [])
      .read(0)
      .catch((error: unknown) => error);
    expect(failure).toEqual(
      new Error(
        "The feed answered 410 with a body the subscriber cannot read: prunedThrough: invalid_type.",
      ),
    );
  });

  it("throws that a 410 was not JSON, and not the start of what it was", async () => {
    const feed = binding(() => new Response("ana@example.test", { status: 410 }));
    const failure = await createFeedReader(feed.served, [])
      .read(0)
      .catch((error: unknown) => error);
    expect(failure).toEqual(new Error("The feed did not answer JSON."));
  });

  it("still throws the status of another answer that is not a 200", async () => {
    const feed = binding(() => Response.json({ prunedThrough: 4 }, { status: 409 }));
    await expect(createFeedReader(feed.served, []).read(0)).rejects.toThrow(
      new Error("The feed answered 409."),
    );
  });
});
