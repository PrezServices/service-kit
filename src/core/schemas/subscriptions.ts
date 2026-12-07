import { z } from "zod";
import type { Subscription } from "../events/delivery.ts";
import { deadLetterSuffix } from "../events/queue-names.ts";
import { fail, ok, type Result } from "../shared/result.ts";
import { type Read, ReadSchema } from "./contract.ts";

/** The ways an event can reach a subscriber. A name here is a transport the kit has an adapter for. */
const transports: readonly Subscription["transport"][] = ["queue"];

const isTransport = (value: string): value is Subscription["transport"] =>
  transports.some((transport) => transport === value);

const SubscriptionsSchema = z.strictObject({
  subscriptions: z.array(
    z.strictObject({
      subscriber: z.string().regex(/^[a-z][a-z0-9-]*$/u),
      types: z.array(z.string().min(1)).min(1),
      transport: z.string(),
      binding: z.string().regex(/^[A-Z][A-Z0-9_]*$/u),
    }),
  ),
  reads: z.array(ReadSchema),
});

/** What `subscriptions.json` holds: who this service sends its events to, and what it reads. */
export interface SubscriptionsFile {
  readonly subscriptions: readonly Subscription[];
  readonly reads: readonly Read[];
}

/** The types `reads` lists more than once, each once, in the order they first repeat. */
const repeatedTypes = (reads: readonly Read[]): string[] => [
  ...new Set(
    reads.flatMap(({ type }, at) =>
      reads.slice(0, at).some((other) => other.type === type) ? [type] : [],
    ),
  ),
];

/**
 * Reads `subscriptions.json` of the service `service`. It gives the subscriptions and the reads, or
 * what is wrong with the file, one sentence each: a shape it does not have, a transport the
 * kit has no adapter for, a subscriber or binding listed twice, which would write one delivery
 * twice, and a type listed twice in `reads`, which would be one type at two versions.
 */
export const parseSubscriptions = (
  json: unknown,
  service: string,
): Result<SubscriptionsFile, string[]> => {
  const parsed = SubscriptionsSchema.safeParse(json);
  if (!parsed.success) {
    return fail(
      parsed.error.issues.map(
        (issue) => `subscriptions.json: ${issue.path.join(".") || "the file"}: ${issue.message}`,
      ),
    );
  }
  const problems: string[] = [];
  const subscriptions: Subscription[] = [];
  for (const [at, entry] of parsed.data.subscriptions.entries()) {
    const { transport, ...rest } = entry;
    if (!isTransport(transport)) {
      problems.push(`Unknown transport ${transport} for subscriber ${entry.subscriber}.`);
      continue;
    }
    const earlier = parsed.data.subscriptions.slice(0, at);
    if (earlier.some((other) => other.subscriber === entry.subscriber)) {
      problems.push(`Subscriber ${entry.subscriber} is listed more than once.`);
    }
    if (earlier.some((other) => other.binding === entry.binding)) {
      problems.push(`Binding ${entry.binding} is listed more than once.`);
    }
    if (entry.subscriber.endsWith(deadLetterSuffix)) {
      problems.push(
        `Subscriber ${entry.subscriber} may not end in ${deadLetterSuffix}: its queue would be taken for a dead letter queue.`,
      );
    }
    subscriptions.push({ ...rest, transport });
  }
  for (const type of repeatedTypes(parsed.data.reads)) {
    problems.push(`subscriptions.json: ${service} reads ${type} twice.`);
  }
  return problems.length > 0 ? fail(problems) : ok({ subscriptions, reads: parsed.data.reads });
};
