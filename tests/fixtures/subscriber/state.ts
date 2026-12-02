import { sql } from "drizzle-orm";
import { z } from "zod";
import { type D1Binding, openDatabase } from "../../../src/core/d1/database.ts";
import type { Fields } from "../../../src/core/projection.ts";

const Flag = z.int().transform((value) => value === 1);

/** A row of a projection table, with the columns of the event's data under `fields`. */
interface Row {
  readonly id: string;
  readonly seq: number;
  readonly deleted: boolean;
  readonly fields: Fields;
}

/** Everything the fixture subscriber keeps, read back for a test or for the one who drives it. */
export interface SubscriberState {
  readonly items: readonly Row[];
  readonly people: readonly Row[];
  /** How many events the inbox has claimed. */
  readonly claims: number;
  /** The events the dead letter consumer has recorded. */
  readonly deadLetters: readonly { readonly source: string; readonly eventId: string }[];
}

const ItemRow = z
  .object({
    id: z.string(),
    seq: z.int(),
    deleted: Flag,
    name: z.string().nullable(),
    state: z.string().nullable(),
  })
  .transform(
    ({ id, seq, deleted, name, state }): Row => ({ id, seq, deleted, fields: { name, state } }),
  );

const PersonRow = z
  .object({
    id: z.string(),
    seq: z.int(),
    deleted: Flag,
    name: z.string().nullable(),
    email: z.string().nullable(),
  })
  .transform(
    ({ id, seq, deleted, name, email }): Row => ({ id, seq, deleted, fields: { name, email } }),
  );

const DeadLetterRow = z
  .object({ source: z.string(), event_id: z.string() })
  .transform(({ source, event_id }) => ({ source, eventId: event_id }));

const Count = z.object({ claims: z.int() });

/** The rows of the subscriber's database, each table ordered by its subject's id, so two reads compare. */
export const readState = async (binding: D1Binding): Promise<SubscriberState> => {
  const db = openDatabase(binding);
  const [claims] = z.array(Count).parse(await db.all(sql`select count(*) as claims from inbox`));
  return {
    items: z
      .array(ItemRow)
      .parse(await db.all(sql`select id, seq, deleted, name, state from items order by id`)),
    people: z
      .array(PersonRow)
      .parse(await db.all(sql`select id, seq, deleted, name, email from people order by id`)),
    claims: claims?.claims ?? 0,
    deadLetters: z
      .array(DeadLetterRow)
      .parse(
        await db.all(sql`select source, event_id from dead_letters order by source, event_id`),
      ),
  };
};

/** Empties the subscriber's tables, so each run of a property starts from nothing. */
export const emptyState = async (binding: D1Binding): Promise<void> => {
  const db = openDatabase(binding);
  await db.run(sql`delete from items`);
  await db.run(sql`delete from people`);
  await db.run(sql`delete from inbox`);
  await db.run(sql`delete from dead_letters`);
};
