export interface Page<Row> {
  readonly items: Row[];
  readonly nextCursor: string | null;
}

/**
 * A page from rows read with one more row than the page holds. The extra row says there is a next
 * page, and the cursor is the id of the last row kept.
 */
export const toPage = <Row extends { readonly id: string }>(
  rows: readonly Row[],
  size: number,
): Page<Row> => {
  const items = rows.slice(0, size);
  return { items, nextCursor: rows.length > size ? (items.at(-1)?.id ?? null) : null };
};
