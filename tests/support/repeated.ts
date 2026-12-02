/** `count` copies of `value`, for a table of expected answers. */
export const repeated = <Value>(count: number, value: Value): Value[] =>
  Array.from({ length: count }, () => value);
