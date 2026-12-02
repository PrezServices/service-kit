import {
  applyEdits,
  createScanner,
  type FormattingOptions,
  findNodeAtLocation,
  format,
  type JSONPath,
  modify,
  type Node,
  parseTree,
} from "jsonc-parser";
import type { Subscription } from "../core/delivery.ts";
import { queueNameFor, subscriberOfQueue } from "../core/queue-names.ts";
import type { Read } from "../core/zod/contract.ts";
import { type QueueProducer, readWorkerConfig } from "./worker-ids.ts";

/**
 * The producer bindings in a publisher's `wrangler.jsonc` must be exactly the subscribers that read
 * its events: one binding to `<publisher>-to-<subscriber>` for each registered service whose live
 * `/contract` reads an event type the publisher publishes, and none for any other. A missing binding
 * loses that subscriber's events without an error, and an extra one fills a queue nobody reads, so
 * both fail. Everything here is a function of the registry's answers and the two files, so a test
 * can hold the rule without a registry.
 */

/** What one registered service's live `/contract` says it reads. */
export interface Observation {
  readonly service: string;
  readonly reads: readonly Read[];
}

/** A subscriber the publisher must send to, and what it reads from the publisher. */
export interface Expected {
  readonly subscriber: string;
  /** The published event types it reads, in the order the publisher lists them. */
  readonly types: readonly string[];
}

const byName = (left: string, right: string): number => left.localeCompare(right, "en");

/**
 * The subscribers `publisher` must send to: each observed service with a read of one of `published`
 * from `publisher`. A read of a type the publisher does not publish is that service's own contract
 * check, not a reason for a binding here.
 */
export const expectedSubscribers = (
  publisher: string,
  published: readonly string[],
  observations: readonly Observation[],
): readonly Expected[] =>
  observations
    .flatMap(({ service, reads }): Expected[] => {
      const mine = reads.filter(
        (read) => read.publisher === publisher && published.includes(read.type),
      );
      return mine.length === 0
        ? []
        : [
            {
              subscriber: service,
              types: published.filter((type) => mine.some((read) => read.type === type)),
            },
          ];
    })
    .toSorted((left, right) => byName(left.subscriber, right.subscriber));

/** What kind of difference a finding is, so a caller can tell what a generator may fix. */
export type FindingKind =
  | "no-binding"
  | "extra-binding"
  | "foreign-binding"
  | "no-entry"
  | "entry-types"
  | "entry-binding"
  | "extra-entry";

/**
 * One difference between the publisher's files and the subscribers that read it, as a sentence.
 * `subscriber` is the service the difference is about, and a binding that is no subscriber's has none.
 */
export interface Finding {
  readonly kind: FindingKind;
  readonly subscriber?: string;
  readonly message: string;
}

const list = (names: readonly string[]): string => names.join(", ");

/**
 * Each way the publisher's producer bindings and `subscriptions.json` differ from `expected`.
 * The first three sentences are the ones the contract gate words, and they come first.
 */
export const bindingFindings = (
  publisher: string,
  expected: readonly Expected[],
  producers: readonly QueueProducer[],
  subscriptions: readonly Subscription[],
): readonly Finding[] => {
  const wanted = new Set(expected.map(({ subscriber }) => subscriber));
  const missing = expected.flatMap(({ subscriber, types }): Finding[] =>
    producers.some(({ queue }) => queue === queueNameFor(publisher, subscriber))
      ? []
      : [
          {
            kind: "no-binding",
            subscriber,
            message: `${subscriber} reads ${list(types)} from this service, but there is no producer binding for ${subscriber}. Add the binding and redeploy.`,
          },
        ],
  );
  const extra = producers.flatMap(({ binding, queue }): Finding[] => {
    const subscriber = subscriberOfQueue(publisher, queue);
    if (subscriber === undefined) {
      return [
        {
          kind: "foreign-binding",
          message: `Producer binding ${binding} sends to ${queue}, which is not the queue of a subscriber (${queueNameFor(publisher, "<subscriber>")}). Remove the binding and redeploy.`,
        },
      ];
    }
    return wanted.has(subscriber)
      ? []
      : [
          {
            kind: "extra-binding",
            subscriber,
            message: `Producer binding for ${subscriber} is extra; ${subscriber} no longer reads this service. Remove the binding and redeploy.`,
          },
        ];
  });
  const entries = expected.flatMap(({ subscriber, types }): Finding[] => {
    const entry = subscriptions.find((candidate) => candidate.subscriber === subscriber);
    if (entry === undefined) {
      return [
        {
          kind: "no-entry",
          subscriber,
          message: `${subscriber} reads ${list(types)} from this service, but subscriptions.json has no entry for ${subscriber}. Run make bindings.`,
        },
      ];
    }
    const absent = types.filter((type) => !entry.types.includes(type));
    const queue = queueNameFor(publisher, subscriber);
    const through = producers.find(({ binding }) => binding === entry.binding);
    return [
      ...(absent.length === 0
        ? []
        : [
            {
              kind: "entry-types" as const,
              subscriber,
              message: `subscriptions.json sends ${subscriber} no ${list(absent)}, which it reads from this service. Run make bindings.`,
            },
          ]),
      ...(through?.queue === queue
        ? []
        : [
            {
              kind: "entry-binding" as const,
              subscriber,
              message: `subscriptions.json sends ${subscriber} through binding ${entry.binding}, which ${through === undefined ? "wrangler.jsonc does not declare" : `sends to ${through.queue}`}, not to ${queue}. Name the binding that sends to ${queue}.`,
            },
          ]),
    ];
  });
  const leftOver = subscriptions
    .filter(({ subscriber }) => !wanted.has(subscriber))
    .map(
      ({ subscriber }): Finding => ({
        kind: "extra-entry",
        subscriber,
        message: `subscriptions.json lists ${subscriber}, which no longer reads this service. Remove the entry.`,
      }),
    );
  return [...missing, ...entries, ...extra, ...leftOver];
};

/** The environment variable a producer binding of a subscriber is named by: `TO_<SUBSCRIBER>`. */
export const bindingNameFor = (subscriber: string): string =>
  `TO_${subscriber.toUpperCase().replaceAll("-", "_")}`;

/** A producer binding the plan removes, and the subscriber whose queue it sends to. */
interface RemovedProducer extends QueueProducer {
  readonly subscriber: string;
}

/** What `make bindings` would write, and what stops it writing. */
export interface BindingPlan {
  /** Producer bindings to add to `wrangler.jsonc`, in subscriber order. */
  readonly producers: readonly QueueProducer[];
  /** Subscriptions to add to `subscriptions.json`, in subscriber order. */
  readonly added: readonly Subscription[];
  /** Existing subscriptions that gain the types in `types`. */
  readonly widened: readonly { readonly subscriber: string; readonly types: readonly string[] }[];
  /** Producer bindings to remove from `wrangler.jsonc`, in the order the file holds them. */
  readonly removedProducers: readonly RemovedProducer[];
  /** The subscribers whose subscriptions to remove from `subscriptions.json`, in the order of the file. */
  readonly removed: readonly string[];
  /** Existing subscriptions that lose the types in `types`, which their subscriber no longer reads. */
  readonly narrowed: readonly { readonly subscriber: string; readonly types: readonly string[] }[];
  /** Why nothing can be written. When there is one, every list above is empty. */
  readonly problems: readonly string[];
}

const refused = (problems: readonly string[]): BindingPlan => ({
  producers: [],
  added: [],
  widened: [],
  removedProducers: [],
  removed: [],
  narrowed: [],
  problems,
});

/**
 * The producer bindings and subscriptions to write so that the files are what `expected` says.
 * It adds what a subscriber that reads lacks. It removes the producer binding and the subscription
 * of a subscriber that no longer reads this service, so that leaving is a generate and a redeploy
 * and not a hand edit, and it takes out of a subscription the types its subscriber no longer reads.
 * It owns only the binding that sends to this service's queue for a subscriber: a binding that sends
 * anywhere else is left alone, and `bindingFindings` reports it. A subscriber in `unobserved` is one
 * whose contract was not read, so what it reads is not known and none of its entries is removed or
 * narrowed. An entry keeps the binding it has. An entry names no version: the events go out at the
 * newest version the service publishes, and the subscriber says which it reads in its own `reads`.
 */
export const planBindings = (
  publisher: string,
  expected: readonly Expected[],
  producers: readonly QueueProducer[],
  subscriptions: readonly Subscription[],
  unobserved: readonly string[] = [],
): BindingPlan => {
  const problems: string[] = [];
  const addedProducers: QueueProducer[] = [];
  const added: Subscription[] = [];
  const widened: { subscriber: string; types: readonly string[] }[] = [];
  const narrowed: { subscriber: string; types: readonly string[] }[] = [];
  const reading = new Set(expected.map(({ subscriber }) => subscriber));
  const unknown = new Set(unobserved);
  const hasLeft = (subscriber: string): boolean =>
    !(reading.has(subscriber) || unknown.has(subscriber));
  /** The subscriber that left, when `queue` is its queue. A queue that is not a subscriber's has none. */
  const leaverOf = (queue: string): string | undefined => {
    const subscriber = subscriberOfQueue(publisher, queue);
    return subscriber !== undefined && hasLeft(subscriber) ? subscriber : undefined;
  };
  const removedProducers = producers.flatMap(({ binding, queue }): RemovedProducer[] => {
    const subscriber = leaverOf(queue);
    return subscriber === undefined ? [] : [{ subscriber, binding, queue }];
  });
  const removed = subscriptions
    .filter(({ subscriber }) => hasLeft(subscriber))
    .map(({ subscriber }) => subscriber);
  // What the files hold once the removals are written, so that a binding a subscriber that left gives
  // up is free for one that joins.
  const staying = producers.filter(({ queue }) => leaverOf(queue) === undefined);
  const remaining = subscriptions.filter(({ subscriber }) => !removed.includes(subscriber));
  // A binding is taken by a producer, and by an entry that names it for its own subscriber, even
  // when that entry has no producer yet: two entries with one binding is a file nothing can read.
  const taken = new Map(staying.map(({ binding, queue }) => [binding, queue]));
  const entryBindings = new Set(remaining.map(({ binding }) => binding));
  for (const { subscriber, binding } of remaining) {
    if (!taken.has(binding)) {
      taken.set(binding, queueNameFor(publisher, subscriber));
    }
  }
  for (const { subscriber, types } of expected) {
    const queue = queueNameFor(publisher, subscriber);
    const entry = remaining.find((candidate) => candidate.subscriber === subscriber);
    const existing = staying.find((producer) => producer.queue === queue);
    const binding = existing?.binding ?? entry?.binding ?? bindingNameFor(subscriber);
    let clashed = false;
    if (existing === undefined) {
      const sendsTo = taken.get(binding);
      if (sendsTo === undefined || sendsTo === queue) {
        taken.set(binding, queue);
        addedProducers.push({ binding, queue });
      } else {
        clashed = true;
        problems.push(
          `Binding ${binding} already sends to ${sendsTo}, so it cannot also send ${subscriber}'s events to ${queue}. Rename one of them.`,
        );
      }
    }
    if (entry === undefined) {
      if (entryBindings.has(binding)) {
        // Said once: the clash above is already this subscriber's problem with the same binding.
        if (!clashed) {
          problems.push(
            `${subscriber}'s subscription would use binding ${binding}, which another subscription already uses. Rename one of them.`,
          );
        }
      } else {
        entryBindings.add(binding);
        added.push({ subscriber, types, transport: "queue", binding });
      }
    } else {
      const absent = types.filter((type) => !entry.types.includes(type));
      if (absent.length > 0) {
        widened.push({ subscriber, types: absent });
      }
      const unread = entry.types.filter((type) => !types.includes(type));
      if (unread.length > 0) {
        narrowed.push({ subscriber, types: unread });
      }
    }
  }
  return problems.length > 0
    ? refused(problems)
    : { producers: addedProducers, added, widened, removedProducers, removed, narrowed, problems };
};

const formatting: FormattingOptions = { insertSpaces: true, tabSize: 2 };

/** The spans of `text`, as `[from, to)`, that leave item `at` of `array` out, and the comma that joined it to its neighbour. */
const spansOfItem = (text: string, array: Node, at: number): [number, number][] => {
  const items = array.children ?? [];
  const item = items[at];
  const previous = items[at - 1];
  const next = items[at + 1];
  if (item === undefined) {
    return [];
  }
  if (next !== undefined) {
    return [[item.offset, next.offset]];
  }
  if (previous === undefined) {
    return [[array.offset + 1, array.offset + array.length - 1]];
  }
  // The last item goes with the comma before it. A comment between the two, such as one that ends
  // the previous line, stays.
  const scanner = createScanner(text, true);
  scanner.setPosition(previous.offset + previous.length);
  scanner.scan();
  const comma = scanner.getTokenOffset();
  let from = item.offset;
  while (from > comma + 1 && /\s/u.test(text.charAt(from - 1))) {
    from--;
  }
  return from === comma + 1
    ? [[comma, item.offset + item.length]]
    : [
        [comma, comma + 1],
        [from, item.offset + item.length],
      ];
};

/**
 * `text` without item `at` of the array at `path`, and the comma that joined it to its neighbour.
 * The spans are worked out from the parsed tree, not by `modify`, whose removal of the last item
 * leaves a character of it behind when no whitespace comes before the closing bracket. Only the
 * array is laid out again, and `keepLines` leaves the other items on the lines they were on.
 */
const withoutItem = (text: string, path: JSONPath, at: number): string => {
  const root = parseTree(text);
  const array = root === undefined ? undefined : findNodeAtLocation(root, path);
  if (array === undefined) {
    return text;
  }
  const spans = spansOfItem(text, array, at);
  if (spans.length === 0) {
    return text;
  }
  const cut = spans
    .toSorted(([a], [b]) => b - a)
    .reduce((current, [from, to]) => current.slice(0, from) + current.slice(to), text);
  const range = { offset: array.offset, length: array.length - (text.length - cut.length) };
  return applyEdits(cut, format(cut, range, { ...formatting, keepLines: true }));
};

/** `text`, the JSON of `wrangler.jsonc`, with `producers` appended to `queues.producers`, and nothing else changed. */
export const withProducers = (text: string, producers: readonly QueueProducer[]): string =>
  producers.reduce(
    (current, producer) =>
      applyEdits(
        current,
        modify(current, ["queues", "producers", -1], producer, {
          formattingOptions: formatting,
          isArrayInsertion: true,
        }),
      ),
    text,
  );

/**
 * `text`, the JSON of `wrangler.jsonc`, without the entries of `queues.producers` that have the
 * binding and the queue of one of `producers`, and nothing else changed. A producer the file does
 * not hold is skipped.
 */
export const withoutProducers = (text: string, producers: readonly QueueProducer[]): string =>
  producers.reduce((current, { binding, queue }) => {
    const at = readWorkerConfig(current).producers.findIndex(
      (producer) => producer.binding === binding && producer.queue === queue,
    );
    return at < 0 ? current : withoutItem(current, ["queues", "producers"], at);
  }, text);

/** What `withSubscriptions` writes from a plan: the entries it adds, widens, narrows and removes. */
export type SubscriptionEdits = Pick<BindingPlan, "added" | "widened"> &
  Partial<Pick<BindingPlan, "narrowed" | "removed">>;

/**
 * `text`, the JSON of `subscriptions.json`, with the entries of `plan` written. An entry that is
 * widened or narrowed keeps the types it has that stay, then takes the new ones. An entry that is
 * removed is taken out, and each added entry goes at the end.
 */
export const withSubscriptions = (
  text: string,
  existing: readonly Subscription[],
  { added, widened, narrowed = [], removed = [] }: SubscriptionEdits,
): string => {
  const retyped = existing.reduce((current, entry, at) => {
    const dropped = narrowed.find(({ subscriber }) => subscriber === entry.subscriber)?.types ?? [];
    const gained = widened.find(({ subscriber }) => subscriber === entry.subscriber)?.types ?? [];
    return dropped.length === 0 && gained.length === 0
      ? current
      : applyEdits(
          current,
          modify(
            current,
            ["subscriptions", at, "types"],
            [...entry.types.filter((type) => !dropped.includes(type)), ...gained],
            { formattingOptions: formatting },
          ),
        );
  }, text);
  // From the last entry to the first, so that the position of each one still to go does not move.
  const trimmed = existing
    .map((entry, at) => ({ entry, at }))
    .filter(({ entry }) => removed.includes(entry.subscriber))
    .toReversed()
    .reduce((current, { at }) => withoutItem(current, ["subscriptions"], at), retyped);
  return added.reduce(
    (current, entry) =>
      applyEdits(
        current,
        modify(current, ["subscriptions", -1], entry, {
          formattingOptions: formatting,
          isArrayInsertion: true,
        }),
      ),
    trimmed,
  );
};
