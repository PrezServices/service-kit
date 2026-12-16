import type { ReadVersionRow, ReadVersions } from "../../events/read-versions.ts";

const keyOf = (source: string, type: string): string => JSON.stringify([source, type]);

/** The read versions in memory, for the tests that run in Node. */
export const createMemoryReadVersions = (): ReadVersions => {
  const stored = new Map<string, ReadVersionRow>();
  return {
    rows: (source, types) =>
      Promise.resolve(
        types.flatMap((type) => {
          const row = stored.get(keyOf(source, type));
          return row === undefined ? [] : [row];
        }),
      ),
    save: (source, reads) => {
      for (const read of reads) {
        const key = keyOf(source, read.type);
        const saved = stored.get(key)?.saved;
        stored.set(key, {
          type: read.type,
          saved: saved === undefined || saved < read.version ? read.version : saved,
          pending: undefined,
        });
      }
      return Promise.resolve();
    },
    keep: (source, reads, after) => {
      for (const read of reads) {
        const key = keyOf(source, read.type);
        stored.set(key, {
          type: read.type,
          saved: stored.get(key)?.saved,
          pending: { version: read.version, after },
        });
      }
      return Promise.resolve();
    },
  };
};
