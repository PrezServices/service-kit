import { z } from "zod";

/** The JSON Schema of a zod schema, for what a reader of the published files sends or receives. */
export const jsonSchema = (
  schema: z.core.$ZodType,
  io: "input" | "output",
): Record<string, unknown> => {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: "throw" });
  return rest;
};

/** The text of a generated JSON file: keys in a fixed order, two spaces of indent, a final newline. */
export const jsonText = (value: unknown): string => `${JSON.stringify(sortKeys(value), null, 2)}\n`;

/** The value with every object's keys in a fixed order, so a generated file does not move. */
export const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((entry) => sortKeys(entry));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => left.localeCompare(right, "en"))
        .map(([key, entry]) => [key, sortKeys(entry)]),
    );
  }
  return value;
};
