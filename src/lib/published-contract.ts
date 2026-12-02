import type { Subscription } from "../core/delivery.ts";
import type { PublishedSchema } from "../core/zod/events-schema.ts";
import { classifySchema } from "./classify-schema.ts";

/** A published file `make contract` has to write, and why. */
interface Write {
  readonly path: string;
  readonly text: string;
  readonly because: "new" | "differs";
}

/**
 * What the published files need, given the versions the service has now and the files it has on
 * disk. `refused` holds what no regeneration may paper over: a change to a published version that
 * its readers cannot take, and a published file for a version the service no longer serves, which
 * is deleted together with the version. Whether a version may be removed at all is the publisher
 * gate's call, which reads who still reads it. `writes` holds the files
 * that are missing or differ in a way readers cannot notice, which `make contract` writes.
 */
export interface PublishedPlan {
  readonly refused: readonly string[];
  readonly writes: readonly Write[];
}

const jsonOf = (text: string): { readonly value: unknown } | undefined => {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
};

const fieldAt = (at: string): string => (at === "" ? "the event" : at);

/**
 * Holds each version's schema to the published file of that version, `<type>.v<N>.json`, and says
 * what to do about each: nothing when they are identical, a rewrite when the change is additive,
 * a write when the version is new, and a refusal naming the field when it is breaking.
 */
export const planPublished = (
  versions: readonly PublishedSchema[],
  onDisk: ReadonlyMap<string, string>,
): PublishedPlan => {
  const refused: string[] = [];
  const writes: Write[] = [];
  for (const { type, version, path, schema, text } of versions) {
    const published = onDisk.get(path);
    if (published === undefined) {
      writes.push({ path, text, because: "new" });
      continue;
    }
    const parsed = jsonOf(published);
    if (parsed === undefined) {
      refused.push(`${path} is not JSON.`);
      continue;
    }
    const change = classifySchema(parsed.value, schema);
    if (change.kind === "breaking") {
      refused.push(
        `${type} v${version}: breaking change at ${fieldAt(change.at)}. Publish it as v${version + 1}.`,
      );
    } else if (published !== text) {
      writes.push({ path, text, because: "differs" });
    }
  }
  const known = new Set(versions.map(({ path }) => path));
  for (const path of [...onDisk.keys()].filter((file) => !known.has(file))) {
    refused.push(
      `${path} is published, and contract/events.ts no longer serves that version. Delete the file to remove the version.`,
    );
  }
  return { refused, writes };
};

/**
 * A type the service does not publish is a subscription that never receives anything. `publishes`
 * says whether the service publishes a type. A subscription names no version: it receives every
 * version the service serves of the type, and the subscriber's own `reads` picks the one it applies.
 */
export const subscriptionProblems = (
  subscriptions: readonly Subscription[],
  publishes: (type: string) => boolean,
): string[] =>
  subscriptions.flatMap(({ subscriber, types }) =>
    types
      .filter((type) => !publishes(type))
      .map(
        (type) => `Subscription ${subscriber} reads ${type}, which the service does not publish.`,
      ),
  );
