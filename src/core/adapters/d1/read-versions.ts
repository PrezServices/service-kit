import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { PendingCatchUp, ReadVersions } from "../../events/read-versions.ts";
import type { Database } from "./database.ts";
import { readVersions } from "./schema.ts";

const excluded = (column: string) => sql`excluded.${sql.identifier(column)}`;

const join = (parts: readonly SQL[]): SQL => sql.join([...parts], sql`, `);

/** The columns of a row, in the order its values are written, and the key an upsert conflicts on. */
const columns = join(
  ["source", "type", "version", "pending_version", "pending_after"].map(
    (name) => sql`${sql.identifier(name)}`,
  ),
);
const keys = join([sql`${sql.identifier("source")}`, sql`${sql.identifier("type")}`]);

const pendingOf = (version: number | null, after: number): PendingCatchUp | undefined =>
  version === null ? undefined : { version, after };

/**
 * The read versions in D1. Each write is one statement, an upsert on `(source, type)`, so the rows
 * of the reads it names are stored together or not at all. It is written here and not with
 * `onConflictDoUpdate`, because that names the conflict target with its table, which SQLite reads
 * and Postgres refuses. `save` keeps the higher of the stored
 * version and its own in the statement itself, so a run of an older deploy that ends late cannot
 * lower it, and it clears the cursor. `keep` writes the cursor and never the saved version, and the
 * row it makes for a type with none has no version.
 */
export const createD1ReadVersions = (db: Database): ReadVersions => ({
  rows: async (source, types) => {
    const stored = await db
      .select()
      .from(readVersions)
      .where(and(eq(readVersions.source, source), inArray(readVersions.type, [...types])));
    return stored.map((row) => ({
      type: row.type,
      saved: row.version ?? undefined,
      pending: pendingOf(row.pendingVersion, row.pendingAfter),
    }));
  },
  save: async (source, reads) => {
    if (reads.length === 0) {
      return;
    }
    const values = join(
      reads.map((read) => sql`(${source}, ${read.type}, ${read.version}, null, 0)`),
    );
    await db.run(
      sql`insert into ${readVersions} (${columns}) values ${values} on conflict (${keys}) do update set ${sql.identifier("version")} = case when ${readVersions.version} is null or ${readVersions.version} < ${excluded("version")} then ${excluded("version")} else ${readVersions.version} end, ${sql.identifier("pending_version")} = null, ${sql.identifier("pending_after")} = 0`,
    );
  },
  keep: async (source, reads, after) => {
    if (reads.length === 0) {
      return;
    }
    const values = join(
      reads.map((read) => sql`(${source}, ${read.type}, null, ${read.version}, ${after})`),
    );
    await db.run(
      sql`insert into ${readVersions} (${columns}) values ${values} on conflict (${keys}) do update set ${sql.identifier("pending_version")} = ${excluded("pending_version")}, ${sql.identifier("pending_after")} = ${excluded("pending_after")}`,
    );
  },
});
