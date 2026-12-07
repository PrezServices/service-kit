import { describe, expect, it } from "vitest";
import type { FeedBinding } from "../../src/core/adapters/workers/feed-reader.ts";
import { createSnapshotReader } from "../../src/core/adapters/workers/snapshot-reader.ts";
import { snapshotEntry } from "../../src/core/events/snapshot.ts";
import { UlidSchema } from "../../src/core/schemas/brands.ts";
import { readSnapshot } from "../../src/core/schemas/snapshot.ts";

const id = UlidSchema.parse("01JZ00000000000000000000A1");
const other = UlidSchema.parse("01JZ00000000000000000000A2");

describe("snapshotEntry", () => {
  it("lists a live subject with its fields, its seq and deleted false", () => {
    expect(
      snapshotEntry(
        { id, seq: 3, deleted: false, fields: { name: "Ana", email: "a@x.test", score: 1 } },
        ["name", "email"],
      ),
    ).toEqual({ id, seq: 3, deleted: false, name: "Ana", email: "a@x.test", score: 1 });
  });

  it("lists a deleted subject as deleted with each personal field null, whatever the fields hold", () => {
    expect(
      snapshotEntry(
        { id, seq: 4, deleted: true, fields: { name: "Ana", email: "a@x.test", score: 1 } },
        ["name", "email"],
      ),
    ).toEqual({ id, seq: 4, deleted: true, name: null, email: null, score: 1 });
  });

  it("keeps every field of a deleted subject that is not personal", () => {
    expect(
      snapshotEntry({ id, seq: 4, deleted: true, fields: { name: "Ana", state: "open" } }, [
        "name",
      ]),
    ).toEqual({ id, seq: 4, deleted: true, name: null, state: "open" });
  });

  it("lets the subject's own id, seq and deleted win over a field with the same name", () => {
    expect(
      snapshotEntry({ id, seq: 2, deleted: false, fields: { id: "x", seq: 9, deleted: 1 } }, []),
    ).toMatchObject({ id, seq: 2, deleted: false });
  });
});

describe("readSnapshot", () => {
  const entry = { id, seq: 2, deleted: false, name: "Ana" };

  it("answers the position and the entries under the key, whole", () => {
    expect(
      readSnapshot({ asOfPos: 7, items: [entry, { ...entry, id: other, extra: "kept" }] }, "items"),
    ).toEqual({
      ok: true,
      value: { asOfPos: 7, entries: [entry, { ...entry, id: other, extra: "kept" }] },
    });
  });

  it("takes a snapshot of an empty feed, at position 0, with no entries", () => {
    expect(readSnapshot({ asOfPos: 0, items: [] }, "items")).toEqual({
      ok: true,
      value: { asOfPos: 0, entries: [] },
    });
  });

  it("reads the entries from the key it is given", () => {
    expect(readSnapshot({ asOfPos: 1, people: [entry], items: [] }, "people")).toEqual({
      ok: true,
      value: { asOfPos: 1, entries: [entry] },
    });
  });

  it.each([
    ["a body that is not an object", "secret-value", ["(body): invalid_type"]],
    ["a body without asOfPos", { items: [] }, ["asOfPos: invalid_type"]],
    ["an asOfPos below 0", { asOfPos: -1, items: [] }, ["asOfPos: too_small"]],
    ["an asOfPos that is not whole", { asOfPos: 1.5, items: [] }, ["asOfPos: invalid_type"]],
    ["a body without the key", { asOfPos: 1 }, ["items: invalid_type"]],
    ["entries that are not a list", { asOfPos: 1, items: "secret-value" }, ["items: invalid_type"]],
    [
      "an entry without an id",
      { asOfPos: 1, items: [{ seq: 1, name: "secret-value" }] },
      ["items.0.id: invalid_type"],
    ],
    [
      "an entry with an id that is not a ULID",
      { asOfPos: 1, items: [{ id: "secret-value", seq: 1 }] },
      ["items.0.id: invalid_format"],
    ],
    ["an entry without a seq", { asOfPos: 1, items: [{ id }] }, ["items.0.seq: invalid_type"]],
    [
      "an entry with a seq of 0",
      { asOfPos: 1, items: [{ id, seq: 0 }] },
      ["items.0.seq: too_small"],
    ],
  ])("names where %s went wrong, and never the value", (_name, body, problems) => {
    const read = readSnapshot(body, "items");
    expect(read).toEqual({ ok: false, error: problems });
    expect(JSON.stringify(read)).not.toContain("secret-value");
  });
});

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

describe("createSnapshotReader", () => {
  const route = { path: "/items/snapshot", key: "items" };
  it("asks the binding for the snapshot route and answers what it reads", async () => {
    const entry = { id, seq: 1, deleted: false, name: "Ana" };
    const feed = binding(() => Response.json({ asOfPos: 5, items: [entry] }));
    expect(await createSnapshotReader(feed.served, route).read()).toEqual({
      asOfPos: 5,
      entries: [entry],
    });
    expect(feed.requests).toHaveLength(1);
    expect(feed.requests[0]?.method).toBe("GET");
    expect(new URL(feed.requests[0]?.url ?? "").pathname).toBe("/items/snapshot");
  });

  it("throws the status when the route does not answer 200", async () => {
    const feed = binding(() => new Response("ana@example.test", { status: 503 }));
    await expect(createSnapshotReader(feed.served, route).read()).rejects.toThrow(
      new Error("The snapshot route answered 503."),
    );
  });

  it("throws that it was not JSON, and not the start of what it was", async () => {
    const feed = binding(() => new Response("ana@example.test is not json"));
    const failure = await createSnapshotReader(feed.served, route)
      .read()
      .catch((error: unknown) => error);
    expect(failure).toEqual(new Error("The snapshot route did not answer JSON."));
  });

  it("throws the fields of a snapshot that is not readable, and not their values", async () => {
    const feed = binding(() => Response.json({ asOfPos: 1, items: [{ id: "ana@example.test" }] }));
    const failure = await createSnapshotReader(feed.served, route)
      .read()
      .catch((error: unknown) => error);
    expect(failure).toEqual(
      new Error(
        "The snapshot is not one the subscriber can read: items.0.id: invalid_format, items.0.seq: invalid_type.",
      ),
    );
  });
});
