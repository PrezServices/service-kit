/** Runs `step` on each item one after the other, so the steps land in the order of the items. */
export const inOrder = async <Item, Value>(
  items: readonly Item[],
  step: (item: Item, index: number) => Promise<Value>,
): Promise<Value[]> => {
  const values: Value[] = [];
  await items.reduce(async (previous: Promise<void>, item, index) => {
    await previous;
    values.push(await step(item, index));
  }, Promise.resolve());
  return values;
};
