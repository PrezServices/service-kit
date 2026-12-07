import { type Contract, ContractSchema, type Read } from "../core/schemas/contract.ts";

/** Where `make contract` writes the contract of the service, and where the Worker reads it from. */
export const contractFile = "contract/generated/contract.json";

/** What goes into the contract: the inputs read from disk or built, and no other. */
export interface ContractInputs {
  /** The folder the published files are in, relative to the package. */
  readonly publishedFolder: string;
  /** The text of each published event schema, by its path in the package. */
  readonly published: ReadonlyMap<string, string>;
  /** The text of the OpenAPI document. */
  readonly api: string;
  readonly subscriptions: readonly {
    readonly subscriber: string;
    readonly types: readonly string[];
    readonly transport: string;
  }[];
  readonly reads: readonly Read[];
}

const publishedPathOf = (publishedFolder: string): RegExp =>
  new RegExp(`^${publishedFolder}/(?<type>.+)\\.v(?<version>[1-9][0-9]*)\\.json$`, "u");

const jsonOf = (path: string, text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${path} is not JSON.`);
  }
};

/** The events of the published files, one entry for each type and in it one for each version, both ascending. */
const eventsOf = (publishedFolder: string, published: ReadonlyMap<string, string>): unknown[] => {
  const publishedPath = publishedPathOf(publishedFolder);
  const files = [...published].map(([path, text]) => {
    const { type, version } = publishedPath.exec(path)?.groups ?? {};
    if (type === undefined || version === undefined) {
      throw new Error(`${path} is not named ${publishedFolder}/<type>.v<N>.json.`);
    }
    return { type, version: Number(version), schema: jsonOf(path, text) };
  });
  // The types are compared by their code units, which no locale or ICU version changes. They are distinct, so none ties.
  const types = [...new Set(files.map((file) => file.type))].toSorted((left, right) =>
    left < right ? -1 : 1,
  );
  return types.map((type) => ({
    type,
    versions: files
      .filter((file) => file.type === type)
      .map(({ version, schema }) => ({ version, schema }))
      .toSorted((left, right) => left.version - right.version),
  }));
};

/**
 * The contract of a service from its inputs. It throws one sentence when a published file is not
 * named `<type>.v<N>.json`, is not JSON, or when what the inputs make is not a `Contract`.
 */
export const buildContract = ({
  publishedFolder,
  published,
  api,
  subscriptions,
  reads,
}: ContractInputs): Contract => {
  const parsed = ContractSchema.safeParse({
    events: eventsOf(publishedFolder, published),
    api: jsonOf("the OpenAPI document", api),
    subscriptions: subscriptions.map(({ subscriber, types, transport }) => ({
      subscriber,
      types: [...types],
      transport,
    })),
    reads: [...reads],
  });
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
    );
  }
  return parsed.data;
};
