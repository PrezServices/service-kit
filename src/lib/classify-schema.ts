import { isDeepStrictEqual } from "node:util";

/**
 * How a JSON Schema differs from the published one it replaces, as a reader of the published one
 * sees it. `identical` is no difference. `additive` is a difference no reader of the published
 * schema can notice: a field it does not know, which it ignores, or wording. `breaking` is any
 * other difference, at the field it was found in.
 */
export type SchemaChange =
  | { readonly kind: "identical" }
  | { readonly kind: "additive" }
  | { readonly kind: "breaking"; readonly at: string };

type Node = Readonly<Record<string, unknown>>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Keywords that tell a person what a schema is for and change nothing about what it accepts. */
const annotations: ReadonlySet<string> = new Set(["description", "title", "$comment", "examples"]);

/** Keywords whose value is one more schema, and what the path of its fields starts with. */
const subSchemas: Readonly<Record<string, string>> = { items: "[]", additionalProperties: ".*" };

/** Keywords whose value is a list of schemas, where each one is read in its own place. */
const schemaLists: ReadonlySet<string> = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

const byText = (left: string, right: string): number => left.localeCompare(right, "en");

/** `type` first, so a field that became another kind of thing is named, not a field inside it that went. */
const byKeyword = (left: string, right: string): number =>
  left === "type" ? -1 : right === "type" ? 1 : byText(left, right);

const named = (path: string, name: string): string => (path === "" ? name : `${path}.${name}`);

const namesIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];

const holds = (list: readonly unknown[], entry: unknown): boolean =>
  list.some((other) => isDeepStrictEqual(entry, other));

/** Whether two enums allow the same values, in whatever order. Two things that are no lists are the same when they are equal. */
const sameMembers = (left: unknown, right: unknown): boolean =>
  Array.isArray(left) && Array.isArray(right)
    ? left.every((entry) => holds(right, entry)) && right.every((entry) => holds(left, entry))
    : isDeepStrictEqual(left, right);

/**
 * The first field a reader of `published` could not read in `current`: a field gone, an optional
 * field made required or a new required field, or any keyword that changed what the field accepts.
 * A field `current` adds is not found here, because `required` says whether it is optional. A field
 * `current` lacks is no schema, so it differs from the one it was and is named by that.
 */
const propertiesBreak = (
  published: unknown,
  current: unknown,
  path: string,
): string | undefined => {
  const before = isNode(published) ? published : {};
  const after = isNode(current) ? current : {};
  for (const name of Object.keys(before).toSorted(byText)) {
    const at = schemaBreak(before[name], after[name], named(path, name));
    if (at !== undefined) {
      return at;
    }
  }
  return undefined;
};

/** The first field whose place in `required` differs, which makes it new and required, or no longer required. */
const requiredBreak = (published: unknown, current: unknown, path: string): string | undefined => {
  const before = namesIn(published);
  const after = namesIn(current);
  const [first] = [
    ...before.filter((name) => !after.includes(name)),
    ...after.filter((name) => !before.includes(name)),
  ].toSorted(byText);
  return first === undefined ? undefined : named(path, first);
};

const keywordBreak = (
  keyword: string,
  published: unknown,
  current: unknown,
  path: string,
): string | undefined => {
  if (keyword === "properties") {
    return propertiesBreak(published, current, path);
  }
  if (keyword === "required") {
    return requiredBreak(published, current, path);
  }
  if (keyword === "enum") {
    return sameMembers(published, current) ? undefined : path;
  }
  const inside = subSchemas[keyword];
  if (inside !== undefined && isNode(published) && isNode(current)) {
    return schemaBreak(published, current, `${path}${inside}`);
  }
  if (
    schemaLists.has(keyword) &&
    Array.isArray(published) &&
    Array.isArray(current) &&
    published.length === current.length
  ) {
    for (const [index, entry] of published.entries()) {
      const at = schemaBreak(entry, current[index], `${path}.${keyword}[${index}]`);
      if (at !== undefined) {
        return at;
      }
    }
    return undefined;
  }
  return isDeepStrictEqual(published, current) ? undefined : path;
};

/** The first place `current` is not something a reader of `published` takes, or nothing when it is. */
const schemaBreak = (published: unknown, current: unknown, path: string): string | undefined => {
  if (!(isNode(published) && isNode(current))) {
    return isDeepStrictEqual(published, current) ? undefined : path;
  }
  const keywords = [...new Set([...Object.keys(published), ...Object.keys(current)])]
    .filter((keyword) => !annotations.has(keyword))
    .toSorted(byKeyword);
  for (const keyword of keywords) {
    const at = keywordBreak(keyword, published[keyword], current[keyword], path);
    if (at !== undefined) {
      return at;
    }
  }
  return undefined;
};

/**
 * Compares the schema a service publishes now with the published file of the same version. The
 * published one is what readers were told to expect, so the only change they cannot notice is a
 * field they do not know, which they ignore, or a change to what a schema says about itself. A
 * removed field, a changed type, a field made required, an enum that gained or lost a value, a
 * constraint that moved: all of them break, and the change belongs in a new version. `at` names the
 * field as `data.state`, with `[]` for the items of a list and `.*` for the values of a map. The
 * schema as a whole is the empty string.
 */
export const classifySchema = (published: unknown, current: unknown): SchemaChange => {
  if (isDeepStrictEqual(published, current)) {
    return { kind: "identical" };
  }
  const at = schemaBreak(published, current, "");
  return at === undefined ? { kind: "additive" } : { kind: "breaking", at };
};
