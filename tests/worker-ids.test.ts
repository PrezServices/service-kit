import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ConfigFileError,
  configProblems,
  consumedQueues,
  namespaceId,
  placeholderDatabaseId,
  placeholderNamespaceId,
  readWorkerConfig,
  withDatabase,
  withNamespaces,
} from "../src/lib/worker-ids.ts";
import { fixtureConfig } from "./support/fixture-config.ts";

/** One `wrangler.jsonc` as a Worker's operator might write it. Each test below changes one thing. */
const config = (
  options: {
    readonly name?: string;
    readonly databaseName?: string;
    readonly databaseId?: string;
    readonly namespace?: string;
  } = {},
): string => `{
  // The Worker.
  "name": "${options.name ?? "billing"}",
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "${options.databaseName ?? "billing"}",
      "database_id": "${options.databaseId ?? "an-id"}",
    },
  ],
  "ratelimits": [
    { "name": "LIMIT", "namespace_id": "${options.namespace ?? namespaceId("billing", "LIMIT")}" },
  ],
}`;

describe("ConfigFileError", () => {
  it("names itself, so a log line says which error it is", () => {
    expect(new ConfigFileError("the file says no")).toMatchObject({
      name: "ConfigFileError",
      message: "the file says no",
    });
  });
});

describe("namespaceId", () => {
  it.each([
    // Worked out by hand with `printf '%s' <input> | shasum -a 256`, the first 8 hex digits in decimal.
    { name: "example-service", binding: "ITEM_CREATE_LIMIT", expected: "209298472" },
    { name: "a", binding: "b", expected: "1736680222" },
    { name: "", binding: "", expected: "3886811014" },
  ])("is $expected for $name:$binding", ({ name, binding, expected }) => {
    expect(namespaceId(name, binding)).toBe(expected);
  });

  it("is an unsigned 32-bit number in decimal, and the same each time", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (name, binding) => {
        const id = namespaceId(name, binding);
        expect(id).toMatch(/^(0|[1-9]\d{0,9})$/u);
        expect(Number(id)).toBeLessThanOrEqual(2 ** 32 - 1);
        expect(namespaceId(name, binding)).toBe(id);
      }),
    );
  });

  it("tells the same binding of two Workers apart, and two bindings of one Worker", () => {
    expect(namespaceId("billing", "LIMIT")).not.toBe(namespaceId("invoicing", "LIMIT"));
    expect(namespaceId("billing", "LIMIT")).not.toBe(namespaceId("billing", "OTHER"));
  });
});

describe("readWorkerConfig", () => {
  it("reads the Worker name, the DB entry and each rate limiter, past comments and trailing commas", () => {
    expect(readWorkerConfig(config())).toEqual({
      name: "billing",
      database: { index: 0, databaseName: "billing", databaseId: "an-id" },
      limiters: [{ index: 0, name: "LIMIT", namespaceId: namespaceId("billing", "LIMIT") }],
      consumers: [],
      producers: [],
    });
  });

  it("finds the DB entry among other databases, by its binding", () => {
    const text = `{ "name": "w", "d1_databases": [{ "binding": "OTHER" }, { "binding": "DB", "database_id": "x" }] }`;
    expect(readWorkerConfig(text).database).toEqual({
      index: 1,
      databaseName: undefined,
      databaseId: "x",
    });
  });

  it("reports no database and no limiters when the file declares none", () => {
    expect(readWorkerConfig(`{ "name": "w" }`)).toEqual({
      name: "w",
      database: undefined,
      limiters: [],
      consumers: [],
      producers: [],
    });
  });

  it.each([
    { says: "not JSON", text: "{ name: ", problem: /not valid JSON with comments/u },
    { says: "a file with no name", text: `{ "main": "x" }`, problem: /no Worker name/u },
    { says: "an empty name", text: `{ "name": "" }`, problem: /no Worker name/u },
    {
      says: "a d1 section of the wrong shape",
      text: `{ "name": "w", "d1_databases": 3 }`,
      problem: /cannot read/u,
    },
    {
      says: "a database entry with no binding",
      text: `{ "name": "w", "d1_databases": [{ "database_name": "w" }] }`,
      problem: /cannot read/u,
    },
    {
      says: "a database name that is not text",
      text: `{ "name": "w", "d1_databases": [{ "binding": "DB", "database_name": 3 }] }`,
      problem: /cannot read/u,
    },
    {
      says: "a database id that is not text",
      text: `{ "name": "w", "d1_databases": [{ "binding": "DB", "database_id": 3 }] }`,
      problem: /cannot read/u,
    },
    {
      says: "a rate limiter with no name",
      text: `{ "name": "w", "ratelimits": [{ "namespace_id": "1" }] }`,
      problem: /cannot read/u,
    },
    {
      says: "a namespace id that is not text",
      text: `{ "name": "w", "ratelimits": [{ "name": "A", "namespace_id": 1001 }] }`,
      problem: /cannot read/u,
    },
    {
      says: "a queues section of the wrong shape",
      text: `{ "name": "w", "queues": [] }`,
      problem: /cannot read/u,
    },
    {
      says: "a consumer with no queue",
      text: `{ "name": "w", "queues": { "consumers": [{ "max_retries": 3 }] } }`,
      problem: /cannot read/u,
    },
    {
      says: "a consumer with an empty queue name",
      text: `{ "name": "w", "queues": { "consumers": [{ "queue": "" }] } }`,
      problem: /cannot read/u,
    },
    {
      says: "a consumer whose max_retries is not a number",
      text: `{ "name": "w", "queues": { "consumers": [{ "queue": "q", "max_retries": "3" }] } }`,
      problem: /cannot read/u,
    },
    {
      says: "a consumer with an empty dead letter queue name",
      text: `{ "name": "w", "queues": { "consumers": [{ "queue": "q", "dead_letter_queue": "" }] } }`,
      problem: /cannot read/u,
    },
    {
      says: "a producer with no binding",
      text: `{ "name": "w", "queues": { "producers": [{ "queue": "q" }] } }`,
      problem: /cannot read/u,
    },
    {
      says: "a producer with an empty queue name",
      text: `{ "name": "w", "queues": { "producers": [{ "binding": "B", "queue": "" }] } }`,
      problem: /cannot read/u,
    },
  ])("refuses $says", ({ text, problem }) => {
    expect(() => readWorkerConfig(text)).toThrow(ConfigFileError);
    expect(() => readWorkerConfig(text)).toThrow(problem);
  });

  it("reads each consumer with its retries and its dead letter queue, and each producer, in order", () => {
    const text = `{
  "name": "w",
  "queues": {
    "producers": [{ "binding": "TO_A", "queue": "w-to-a" }, { "binding": "TO_B", "queue": "w-to-b" }],
    "consumers": [
      { "queue": "x-to-w", "max_retries": 30, "dead_letter_queue": "x-to-w-dlq", "max_batch_size": 10 },
      { "queue": "x-to-w-dlq" },
    ],
  },
}`;
    const read = readWorkerConfig(text);
    expect(read.consumers).toEqual([
      { queue: "x-to-w", maxRetries: 30, deadLetterQueue: "x-to-w-dlq" },
      { queue: "x-to-w-dlq", maxRetries: undefined, deadLetterQueue: undefined },
    ]);
    expect(read.producers).toEqual([
      { binding: "TO_A", queue: "w-to-a" },
      { binding: "TO_B", queue: "w-to-b" },
    ]);
  });

  it("reads a queues section that holds only one of the two", () => {
    expect(readWorkerConfig(`{ "name": "w", "queues": { "producers": [] } }`).consumers).toEqual(
      [],
    );
    expect(
      readWorkerConfig(`{ "name": "w", "queues": { "consumers": [{ "queue": "q" }] } }`).producers,
    ).toEqual([]);
  });
});

/** A config that names `consumers` and nothing else of a Worker's queues. */
const consuming = (consumers: readonly { queue: string; dead?: string | undefined }[]): string =>
  JSON.stringify({
    name: "w",
    queues: {
      consumers: consumers.map(({ queue, dead }) =>
        dead === undefined ? { queue } : { queue, dead_letter_queue: dead },
      ),
    },
  });

describe("consumedQueues", () => {
  it.each([
    { row: "no queues section", text: `{ "name": "w" }`, queues: [] },
    { row: "no consumer", text: `{ "name": "w", "queues": { "producers": [] } }`, queues: [] },
    {
      row: "a consumer with no dead letter queue",
      text: consuming([{ queue: "a" }]),
      queues: ["a"],
    },
    {
      row: "a consumer and the dead letter queue it names, the queue first",
      text: consuming([{ queue: "a", dead: "a-dlq" }]),
      queues: ["a", "a-dlq"],
    },
    {
      row: "a dead letter queue that is consumed as well, once",
      text: consuming([{ queue: "a", dead: "a-dlq" }, { queue: "a-dlq" }]),
      queues: ["a", "a-dlq"],
    },
    {
      row: "two consumers that share a dead letter queue, once",
      text: consuming([
        { queue: "a", dead: "shared" },
        { queue: "b", dead: "shared" },
      ]),
      queues: ["a", "shared", "b"],
    },
    {
      row: "the order the file names them in",
      text: consuming([{ queue: "z" }, { queue: "a", dead: "m" }]),
      queues: ["z", "a", "m"],
    },
  ])("is $queues for $row", ({ text, queues }) => {
    expect(consumedQueues(readWorkerConfig(text))).toEqual(queues);
  });

  it("holds each queue once, whatever the consumers name", () => {
    const name = fc.constantFrom("a", "b", "c", "d");
    const consumer = fc.record({ queue: name, dead: fc.option(name, { nil: undefined }) });
    fc.assert(
      fc.property(fc.array(consumer, { maxLength: 6 }), (consumers) => {
        const queues = consumedQueues(readWorkerConfig(consuming(consumers)));
        expect(new Set(queues).size).toBe(queues.length);
        expect(new Set(queues)).toEqual(
          new Set(
            consumers.flatMap(({ queue, dead }) => (dead === undefined ? [queue] : [queue, dead])),
          ),
        );
      }),
    );
  });
});

describe("withDatabase", () => {
  it("names the database as the Worker and holds its id, and changes nothing else", () => {
    const before = config({ databaseName: "template", databaseId: placeholderDatabaseId });
    expect(withDatabase(before, "d1-uuid")).toBe(
      config({ databaseName: "billing", databaseId: "d1-uuid" }),
    );
  });

  it("is a no-op when the file already holds both", () => {
    const text = config({ databaseId: "d1-uuid" });
    expect(withDatabase(text, "d1-uuid")).toBe(text);
  });

  it("leaves a value that is right but spelled with escapes exactly as it was", () => {
    // `i` is an i. A value that already means the right thing is not rewritten, so its
    // spelling stays: the file is byte for byte as the operator committed it.
    const text = config({ databaseName: "bill\\u0069ng", databaseId: "d1-\\u0075uid" });
    expect(readWorkerConfig(text).database).toMatchObject({
      databaseName: "billing",
      databaseId: "d1-uuid",
    });
    expect(withDatabase(text, "d1-uuid")).toBe(text);
    expect(
      withDatabase(config({ databaseName: "bill\\u0069ng", databaseId: "old" }), "d1-uuid"),
    ).toBe(config({ databaseName: "bill\\u0069ng", databaseId: "d1-uuid" }));
    expect(
      withDatabase(config({ databaseName: "other", databaseId: "d1-\\u0075uid" }), "d1-uuid"),
    ).toBe(config({ databaseName: "billing", databaseId: "d1-\\u0075uid" }));
  });

  it("writes only the id when the name is right, and only the name when the id is", () => {
    expect(withDatabase(config({ databaseId: "old" }), "new")).toBe(config({ databaseId: "new" }));
    expect(withDatabase(config({ databaseName: "template", databaseId: "x" }), "x")).toBe(
      config({ databaseId: "x" }),
    );
  });

  it("adds a name or an id the file does not have", () => {
    const text = `{ "name": "w", "d1_databases": [{ "binding": "DB" }] }`;
    expect(readWorkerConfig(withDatabase(text, "id")).database).toEqual({
      index: 0,
      databaseName: "w",
      databaseId: "id",
    });
  });

  it("refuses a file with no DB entry", () => {
    expect(() => withDatabase(`{ "name": "w" }`, "id")).toThrow(
      /no d1_databases entry bound as DB/u,
    );
    expect(() =>
      withDatabase(`{ "name": "w", "d1_databases": [{ "binding": "OTHER" }] }`, "id"),
    ).toThrow(ConfigFileError);
  });
});

describe("withNamespaces", () => {
  it("replaces the placeholder with the id derived from the Worker's name", () => {
    expect(withNamespaces(config({ namespace: placeholderNamespaceId }))).toBe(config());
  });

  it("replaces an id another Worker's name made", () => {
    expect(withNamespaces(config({ namespace: namespaceId("template", "LIMIT") }))).toBe(config());
  });

  it("is a no-op when the id is already the derived one", () => {
    expect(withNamespaces(config())).toBe(config());
  });

  it("leaves an id that is right but spelled with escapes exactly as it was", () => {
    const derived = namespaceId("billing", "LIMIT");
    // The first digit, as the escape of its code: 0 is 0 and 9 is 9.
    const spelled = `\\u00${(0x30 + Number(derived.slice(0, 1))).toString(16)}${derived.slice(1)}`;
    const text = config({ namespace: spelled });
    expect(readWorkerConfig(text).limiters).toEqual([
      { index: 0, name: "LIMIT", namespaceId: derived },
    ]);
    expect(withNamespaces(text)).toBe(text);
  });

  it("writes every rate limiter, not only the first", () => {
    const text = `{ "name": "w", "ratelimits": [
      { "name": "A", "namespace_id": "1" },
      { "name": "B", "namespace_id": "2" }
    ] }`;
    expect(withNamespaces(text)).toBe(
      text
        .replace(`"1"`, `"${namespaceId("w", "A")}"`)
        .replace(`"2"`, `"${namespaceId("w", "B")}"`),
    );
  });

  it("changes nothing in a file with no rate limiter", () => {
    expect(withNamespaces(`{ "name": "w" }`)).toBe(`{ "name": "w" }`);
  });
});

describe("configProblems", () => {
  it("finds nothing wrong with a config bootstrap wrote", () => {
    expect(configProblems(config())).toEqual([]);
  });

  it.each([
    {
      says: "the database id placeholder",
      text: config({ databaseId: placeholderDatabaseId }),
      problems: [
        `The D1 database DB still has the database_id placeholder ${placeholderDatabaseId}.`,
      ],
    },
    {
      says: "an empty database id",
      text: config({ databaseId: "" }),
      problems: ["The D1 database DB has no database_id."],
    },
    {
      says: "a database id that is not there",
      text: `{ "name": "billing", "d1_databases": [{ "binding": "DB", "database_name": "billing" }] }`,
      problems: ["The D1 database DB has no database_id."],
    },
    {
      says: "a database named for another Worker",
      text: config({ databaseName: "example-service" }),
      problems: [`The D1 database_name is "example-service", and the Worker is named "billing".`],
    },
    {
      says: "a database with no name",
      text: `{ "name": "billing", "d1_databases": [{ "binding": "DB", "database_id": "x" }] }`,
      problems: [`The D1 database_name is "", and the Worker is named "billing".`],
    },
    {
      says: "the namespace id placeholder",
      text: config({ namespace: placeholderNamespaceId }),
      problems: [`The rate limiter LIMIT still has the namespace_id placeholder 1001.`],
    },
    {
      says: "a namespace id another Worker's name made",
      text: config({ namespace: namespaceId("example-service", "LIMIT") }),
      problems: [
        `The rate limiter LIMIT has namespace_id "${namespaceId("example-service", "LIMIT")}", and the Worker "billing" needs "${namespaceId("billing", "LIMIT")}".`,
      ],
    },
    {
      says: "a rate limiter with no namespace id",
      text: `{ "name": "billing", "d1_databases": [{ "binding": "DB", "database_name": "billing", "database_id": "x" }], "ratelimits": [{ "name": "LIMIT" }] }`,
      problems: [
        `The rate limiter LIMIT has namespace_id "", and the Worker "billing" needs "${namespaceId("billing", "LIMIT")}".`,
      ],
    },
    {
      says: "no DB entry",
      text: `{ "name": "billing" }`,
      problems: ["There is no d1_databases entry bound as DB."],
    },
  ])("names $says", ({ text, problems }) => {
    expect(configProblems(text)).toEqual(problems);
  });

  it("names every problem at once, the database ones first", () => {
    const text = config({
      databaseName: "template",
      databaseId: placeholderDatabaseId,
      namespace: placeholderNamespaceId,
    });
    expect(configProblems(text)).toHaveLength(3);
  });

  it("refuses the template's own file until bootstrap has written it, and accepts it after", () => {
    expect(configProblems(fixtureConfig)).not.toEqual([]);
    const written = withNamespaces(withDatabase(fixtureConfig, "0c2d6b0e-uuid"));
    expect(configProblems(written)).toEqual([]);
  });
});

/** The text of a JSONC comment: printable, with nothing that ends it early. */
const commentText = fc.stringMatching(/^[ -~]{0,20}$/u).filter((text) => !text.includes("*/"));

const space = fc.stringMatching(/^[ \t\n]{0,4}$/u);

const workerName = fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/u);

const limiterNames = fc.uniqueArray(fc.stringMatching(/^[A-Z][A-Z_]{0,12}$/u), {
  minLength: 1,
  maxLength: 3,
});

/** What differs between two files of one shape: the values bootstrap writes, and the Worker name. */
interface Values {
  readonly databaseName: string;
  readonly databaseId: string;
  readonly namespaces: readonly string[];
}

interface Shape {
  readonly worker: string;
  readonly limiters: readonly string[];
  readonly comments: readonly string[];
  readonly gaps: readonly string[];
  readonly other: string;
  readonly current: Values;
}

const shape = workerName.chain((worker) =>
  limiterNames.chain((limiters) =>
    fc.record({
      worker: fc.constant(worker),
      limiters: fc.constant(limiters),
      comments: fc.array(commentText, { minLength: 6, maxLength: 6 }),
      gaps: fc.array(space, { minLength: 6, maxLength: 6 }),
      other: fc.string(),
      current: fc.record({
        databaseName: fc.string(),
        databaseId: fc.string(),
        namespaces: fc.array(fc.stringMatching(/^[0-9]{1,10}$/u), {
          minLength: limiters.length,
          maxLength: limiters.length,
        }),
      }),
    }),
  ),
);

/** A file with comments and spacing in every gap and a second database, holding `values`. */
const render = (parts: Shape, values: Values): string => {
  const [c0 = "", c1 = "", c2 = "", c3 = "", c4 = "", c5 = ""] = parts.comments;
  const [g0 = "", g1 = "", g2 = "", g3 = "", g4 = "", g5 = ""] = parts.gaps;
  const limiters = parts.limiters
    .map(
      (name, at) =>
        `{${g4}"name":${g4}${JSON.stringify(name)},${g4}"namespace_id":${g4}${JSON.stringify(values.namespaces[at])},${g4}"simple":${g4}{ "limit": 1, "period": 60 }${g4}}`,
    )
    .join(`,${g5}/* ${c5} */${g5}`);
  return [
    `{${g0}// ${c0}\n`,
    `"name":${g0}${JSON.stringify(parts.worker)},${g1}/* ${c1} */\n`,
    `"vars":${g1}{ "OTHER": ${JSON.stringify(parts.other)} },\n`,
    `"d1_databases":${g2}[\n`,
    `{ "binding": "ANOTHER", "database_name": ${JSON.stringify(parts.other)}, "database_id": "keep" },${g2}\n`,
    `{${g2}// ${c2}\n`,
    `"binding": "DB",${g3}// ${c3}\n`,
    `"database_name":${g3}${JSON.stringify(values.databaseName)},\n`,
    `"database_id":${g3}${JSON.stringify(values.databaseId)},\n`,
    `"migrations_dir": "migrations"${g3}}${g2}\n`,
    `],\n`,
    `"ratelimits":${g4}[${g5}// ${c4}\n`,
    `${limiters}${g5}]${g0}\n`,
    `}\n`,
  ].join("");
};

const rewrite = (text: string, databaseId: string): string =>
  withNamespaces(withDatabase(text, databaseId));

const expected = (parts: Shape, databaseId: string): Values => ({
  databaseName: parts.worker,
  databaseId,
  namespaces: parts.limiters.map((name) => namespaceId(parts.worker, name)),
});

describe("rewriting wrangler.jsonc", () => {
  it("writes the database name, id and namespace ids, and keeps every other byte, comments included", () => {
    fc.assert(
      fc.property(shape, fc.string(), (parts, databaseId) => {
        const before = render(parts, parts.current);
        expect(rewrite(before, databaseId)).toBe(render(parts, expected(parts, databaseId)));
      }),
    );
  });

  it("is a no-op the second time", () => {
    fc.assert(
      fc.property(shape, fc.string(), (parts, databaseId) => {
        const once = rewrite(render(parts, parts.current), databaseId);
        expect(rewrite(once, databaseId)).toBe(once);
      }),
    );
  });

  it("leaves a file that already holds the values byte for byte as it was", () => {
    fc.assert(
      fc.property(shape, fc.string(), (parts, databaseId) => {
        const settled = render(parts, expected(parts, databaseId));
        expect(rewrite(settled, databaseId)).toBe(settled);
      }),
    );
  });

  it("gives a file the deploy accepts", () => {
    fc.assert(
      fc.property(shape, fc.string({ minLength: 1 }), (parts, databaseId) => {
        const written = rewrite(render(parts, parts.current), databaseId);
        fc.pre(databaseId !== placeholderDatabaseId);
        expect(configProblems(written)).toEqual([]);
      }),
    );
  });
});
