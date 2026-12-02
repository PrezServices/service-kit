import { z } from "zod";
import { fail, ok, type Result } from "../core/result.ts";
import { ContractBodySchema, type Read, ReadSchema } from "../core/zod/contract.ts";

/**
 * What a service's tooling reads of the registry `services.json` (the `registry.repository` of `kit.config.ts`) and of
 * a service's live `/contract`: which services there are and where each one runs, and which events
 * of which services a service reads. Everything else in either is another check's, so it is not read.
 */

/** The stages the registry holds a URL for. */
export const stages = ["production", "dev"] as const;
export type Stage = (typeof stages)[number];

/** A registered service: its name, and the URL it runs at on each stage it has one. */
export interface Service {
  readonly name: string;
  readonly urls: Readonly<Partial<Record<Stage, string>>>;
}

const Registry = z.looseObject({
  services: z.array(
    z.looseObject({
      name: z.string().min(1),
      urls: z.looseObject({ production: z.url().optional(), dev: z.url().optional() }),
    }),
  ),
});

const { type: TypeName, version: Version } = ReadSchema.shape;

/**
 * The part of a contract the gates read: the versions each event type is served at, and what the
 * service reads. A contract is the body of a `/contract` or the `contract/generated/contract.json`
 * of a checkout. A reader ignores a field it does not know, at the top and inside each list it
 * reads, so a kit that adds a field to the contract does not turn the gates of an older service
 * red. `version`, `api`, `subscriptions` and the schemas are for other readers.
 */
const ContractViewSchema = z.looseObject({
  events: z.array(
    z.looseObject({ type: TypeName, versions: z.array(z.looseObject({ version: Version })) }),
  ),
  reads: z.array(z.looseObject(ReadSchema.shape)),
});

/**
 * The part of a live `/contract` body the gates read: what a contract file holds, and the `service`
 * that answers. A file has no `service`, so a body is read with this and a file with the schema above.
 */
const ContractBodyViewSchema = ContractViewSchema.extend({
  service: ContractBodySchema.shape.service,
});

/** What the gates know of another service's contract: what it serves, by type and version, and what it reads. */
export interface ContractView {
  readonly events: readonly {
    readonly type: string;
    readonly versions: readonly { readonly version: number }[];
  }[];
  readonly reads: readonly Read[];
}

/** The issues of a failed parse, one clause each, for a sentence that says what is wrong with a body. */
const describeIssues = (error: z.ZodError): string =>
  error.issues.map((issue) => `${issue.path.join(".") || "the body"}: ${issue.message}`).join("; ");

/**
 * The services in `json`, in its order, or what is wrong with it: a shape it does not have, or a
 * service listed twice, which would make one service's contract be read as two.
 */
export const parseRegistry = (json: unknown): Result<readonly Service[], string[]> => {
  const parsed = Registry.safeParse(json);
  if (!parsed.success) {
    return fail([`services.json: ${describeIssues(parsed.error)}`]);
  }
  const names = parsed.data.services.map((service) => service.name);
  const twice = names.filter((name, at) => names.indexOf(name) !== at);
  if (twice.length > 0) {
    return fail(
      [...new Set(twice)].map((name) => `services.json: ${name} is listed more than once`),
    );
  }
  return ok(
    parsed.data.services.map(({ name, urls }) => ({
      name,
      urls: {
        ...(urls.production === undefined ? {} : { production: urls.production }),
        ...(urls.dev === undefined ? {} : { dev: urls.dev }),
      },
    })),
  );
};

const viewOf = ({ events, reads }: z.infer<typeof ContractViewSchema>): ContractView => ({
  events: events.map(({ type, versions }) => ({
    type,
    versions: versions.map(({ version }) => ({ version })),
  })),
  reads: reads.map(({ publisher, type, version }) => ({ publisher, type, version })),
});

/**
 * What the gates read of the contract in `json`, a `contract/generated/contract.json`, or what is
 * wrong with it: an `events` or a `reads` it does not have, or one that is not the shape a contract
 * has. Any other field is left alone.
 */
export const parseContractView = (json: unknown): Result<ContractView, string> => {
  const parsed = ContractViewSchema.safeParse(json);
  return parsed.success ? ok(viewOf(parsed.data)) : fail(describeIssues(parsed.error));
};

/**
 * What the gates read of the body `service` answered to `GET /contract`, or what is wrong with it:
 * what is wrong with a contract file's `events` and `reads`, a `service` that is missing or not a
 * name, or one that is not `service`. A body that does not say whose contract it is, or says it is
 * another service's, shows what some other service serves or reads. Any other field is left alone.
 */
export const parseContractBody = (json: unknown, service: string): Result<ContractView, string> => {
  const parsed = ContractBodyViewSchema.safeParse(json);
  if (!parsed.success) {
    return fail(describeIssues(parsed.error));
  }
  return parsed.data.service === service
    ? ok(viewOf(parsed.data))
    : fail(`service: it says it is ${parsed.data.service}`);
};

/** Why a gate cannot use a live body `parseContractBody` refused: `why` is what it said was wrong with it. */
export const notAContract = (why: string): string => `the body is not a contract (${why})`;

/** Where a service serves its contract, whether or not its registered URL ends in a slash. */
export const contractUrl = (base: string): string => `${base.replace(/\/+$/u, "")}/contract`;
