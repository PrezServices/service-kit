import { z } from "zod";

const Name = z.string().min(1);

/** A JSON object whose members this file does not look into, such as a JSON Schema or an OpenAPI document. */
const JsonObject = z.record(z.string(), z.unknown());

/**
 * One type of events this service reads from another service, at one version: what
 * `subscriptions.json` lists under `reads` and what the contract this service serves reports.
 * `publisher` is the name of the service that writes the events. A type read at two versions is
 * two reads of that type, which `subscriptions.json` refuses.
 */
export const ReadSchema = z.strictObject({
  publisher: Name,
  type: Name,
  version: z.int().min(1),
});

export type Read = z.infer<typeof ReadSchema>;

/** One type of events this service publishes, with the JSON Schema of each version, oldest first. */
const PublishedEventSchema = z.strictObject({
  type: Name,
  versions: z.array(z.strictObject({ version: z.int().min(1), schema: JsonObject })),
});

/** Who this service sends its events to, and how. It leaves out the producer binding, which is wiring and no contract. */
const SubscriptionContractSchema = z.strictObject({
  subscriber: Name,
  types: z.array(Name),
  transport: Name,
});

/**
 * What a service promises to the services around it, in the file `make contract` writes to
 * `contract/generated/contract.json`: the events it publishes by type and version, its HTTP API as
 * an OpenAPI document, who it sends events to, and what it reads from others. A list that has
 * nothing in it is `[]`, never absent.
 */
export const ContractSchema = z.strictObject({
  events: z.array(PublishedEventSchema),
  api: JsonObject,
  subscriptions: z.array(SubscriptionContractSchema),
  reads: z.array(ReadSchema),
});

export type Contract = z.infer<typeof ContractSchema>;

/**
 * What `GET /contract` answers: the contract the Worker was built with, the name of the Worker that
 * serves it and the deployed version it runs.
 */
export const ContractBodySchema = z.strictObject({
  service: Name,
  version: Name,
  ...ContractSchema.shape,
});
