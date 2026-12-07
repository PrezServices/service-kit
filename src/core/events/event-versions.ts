import type { EventDraft, Json } from "./outbox.ts";

/**
 * Derives the `data` of an older version of an event from the `data` of the newest. It is a pure
 * function of its argument: the outbox calls it in the batch that stores the change, so the same
 * `data` always gives the same older `data`, and it never reads a clock, a database or a random
 * number. A property test holds its output to the older version's published schema.
 */
type Derive = (newest: Json) => Json;

/**
 * For each event type that serves two versions, the function that derives the older version's `data`
 * from the newest's, by the older version's number. A type that serves one version has no entry.
 */
export type OlderData = Readonly<Record<string, Readonly<Record<number, Derive>>>>;

/** The versions of each event type that are served, by type, each a table from a number to a schema. */
export type ServedVersions = Readonly<Record<string, Readonly<Record<number, unknown>>>>;

/**
 * The version numbers a table holds, ascending. Nothing for a type that is not in the table. An
 * object lists its integer keys in ascending order, whatever order they were written in, so the
 * numbers need no sort of their own.
 */
export const servedOf = (versions: ServedVersions, type: string): number[] =>
  Object.keys(versions[type] ?? {}).map(Number);

/** The newest version of a type, or nothing for a type that is not served. */
export const newestOf = (versions: ServedVersions, type: string): number | undefined =>
  servedOf(versions, type).at(-1);

const names = (served: readonly number[]): string =>
  served.map((version) => `v${version}`).join(", ");

/**
 * What is wrong with the versions one type serves, or nothing. A type serves one version or two
 * consecutive ones, so a subscriber that moves from one to the next always finds both live for the
 * length of a deploy, and no third is kept that nobody could tell to leave. A third is refused with
 * the one thing to do: remove the oldest first.
 */
export const windowProblem = (type: string, served: readonly number[]): string | undefined => {
  const oldest = served.at(0);
  if (oldest === undefined) {
    return `${type} serves no version.`;
  }
  const newest = served.at(-1) ?? oldest;
  if (served.length > 2) {
    return `${type} serves ${names(served)}. Remove v${oldest} before adding v${newest}.`;
  }
  if (served.length === 2 && newest !== oldest + 1) {
    return `${type} serves ${names(served)}. Two served versions must be consecutive.`;
  }
  return undefined;
};

/**
 * Every problem with the versions a service serves, one sentence each, in the order of the types
 * and then of the rules: the window of each type, a type that serves two versions without a function
 * that derives the older one's data, and a function for a version that is not the older of two.
 */
export const versionProblems = (versions: ServedVersions, older: OlderData): string[] => {
  const types = Object.keys(versions);
  const windows = types.flatMap((type) => windowProblem(type, servedOf(versions, type)) ?? []);
  const derivations = types.flatMap((type) => {
    const served = servedOf(versions, type);
    if (windowProblem(type, served) !== undefined) {
      return [];
    }
    const wanted = served.length === 2 ? served.slice(0, 1) : [];
    const given = Object.keys(older[type] ?? {}).map(Number);
    return [
      ...wanted
        .filter((version) => !given.includes(version))
        .map(
          (version) =>
            `${type} serves ${names(served)} but derives no data for v${version}. Add it to olderData in contract/events.ts.`,
        ),
      ...given
        .filter((version) => !wanted.includes(version))
        .map(
          (version) =>
            `${type} derives data for v${version}, which it does not serve as the older of two versions.`,
        ),
    ];
  });
  const strays = Object.keys(older)
    .filter((type) => !types.includes(type))
    .map((type) => `olderData has an entry for ${type}, which the service does not publish.`);
  return [...windows, ...derivations, ...strays];
};

/** A type and the one version of it a reader asked for. */
interface TypeSelector {
  readonly type: string;
  readonly version: number;
}

/** What `GET /events` is asked for in `types`, or the sentence that says what is wrong with it. */
export type Selection =
  | { readonly ok: true; readonly selectors: readonly TypeSelector[] }
  | { readonly ok: false; readonly message: string };

const versionNumber = /^[1-9][0-9]{0,8}$/u;

/** A version number as `types` spells it, or NaN for anything else: a sign, a zero, a decimal, a huge one. */
const asVersion = (spelled: string): number =>
  versionNumber.test(spelled) ? Number(spelled) : Number.NaN;

/**
 * Reads the `types` of `GET /events`: a comma separated list in which each entry is `<type>`, which
 * is the newest version served, or `<type>@<N>`. With no `types` every type is read at its newest
 * version. A type that is not served, and a version of a served type that is not served, are each
 * refused with their own words, and the first one in the list is the one named. A type listed
 * twice, or once bare and once with its newest version, is read once.
 */
export const selectTypes = (versions: ServedVersions, types?: string): Selection => {
  const served = Object.keys(versions);
  if (types === undefined) {
    return {
      ok: true,
      selectors: served.flatMap((type) => {
        const version = newestOf(versions, type);
        return version === undefined ? [] : [{ type, version }];
      }),
    };
  }
  const selectors: TypeSelector[] = [];
  for (const entry of types.split(",")) {
    const at = entry.indexOf("@");
    const type = at === -1 ? entry : entry.slice(0, at);
    if (!served.includes(type)) {
      return { ok: false, message: `Unknown event type: ${type}.` };
    }
    const known = servedOf(versions, type);
    const version = at === -1 ? (known.at(-1) ?? Number.NaN) : asVersion(entry.slice(at + 1));
    if (!known.includes(version)) {
      return { ok: false, message: `Unknown event version: ${entry}.` };
    }
    if (!selectors.some((one) => one.type === type && one.version === version)) {
      selectors.push({ type, version });
    }
  }
  return { ok: true, selectors };
};

/**
 * Which versions of an event type the service serves, and how to write the older ones. The outbox
 * calls it for every event a handler builds, so one change stores one row for each served version.
 * The service's `contract/events.ts` holds the data it is made from.
 */
export interface EventVersions {
  /** The versions served of `type`, oldest first. Nothing for a type the service does not publish. */
  readonly served: (type: string) => readonly number[];
  /** The `data` of `version` of `type`, derived from the `data` of the newest. Throws when it cannot. */
  readonly derive: (
    type: string,
    version: number,
    newest: EventDraft["data"],
  ) => EventDraft["data"];
}

/**
 * The versions a service serves, from the table of the service's `contract/events.ts` and its `olderData`. A
 * version with no function to derive it throws when it is asked for, which `make contract` refuses
 * before the service is ever built, so the throw is the second line.
 */
export const eventVersionsOf = (served: ServedVersions, older: OlderData): EventVersions => ({
  served: (type) => servedOf(served, type),
  derive: (type, version, newest) => {
    const derive = older[type]?.[version];
    if (derive === undefined) {
      throw new Error(`${type} v${version} has no function that derives its data.`);
    }
    return derive(newest);
  },
});

/**
 * The events to store for what a handler built: one for each version the service serves of its type,
 * oldest first, the newest being `event` itself and each older one carrying the data derived from it.
 * All have the same `id`, `occurredAt` and subject, and the outbox gives each its own `pos`. Without
 * `versions`, or for a type it does not know, that is `event` alone. A handler that builds an event
 * at a version other than the newest served is a bug, and throws before anything is stored, because
 * the readers of the newest version would never be sent it.
 */
export const expandVersions = (
  versions: EventVersions | undefined,
  event: EventDraft,
): readonly EventDraft[] => {
  const served = versions?.served(event.type) ?? [];
  const newest = served.at(-1);
  if (versions === undefined || newest === undefined) {
    return [event];
  }
  if (event.version !== newest) {
    throw new Error(
      `${event.type} was built at v${event.version} and the service serves up to v${newest}. Build the newest version.`,
    );
  }
  return served.map((version) => {
    if (version === newest) {
      return event;
    }
    const older: EventDraft = Object.assign({}, event, {
      version,
      data: versions.derive(event.type, version, event.data),
    });
    return older;
  });
};
