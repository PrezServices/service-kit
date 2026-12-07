import type { z } from "zod";
import { jsonSchema, jsonText } from "./json-schema.ts";

/**
 * The path of every object in a JSON Schema document that forbids a field it does not list. The
 * entries of a list are visited by their index, the way an object's are by their key.
 */
const closedObjects = (node: unknown, path: string): string[] => {
  if (typeof node !== "object" || node === null) {
    return [];
  }
  return Object.entries(node).flatMap(([key, entry]) =>
    key === "additionalProperties" && entry === false
      ? [path]
      : closedObjects(entry, `${path}/${key}`),
  );
};

/** Throws when a schema in `schemas`, by the name it is published under, closes an object. */
const refuseClosedObjects = (schemas: Readonly<Record<string, unknown>>): void => {
  const closed = Object.entries(schemas).flatMap(([name, schema]) =>
    closedObjects(schema, name).map((path) => `${path} sets additionalProperties: false`),
  );
  if (closed.length > 0) {
    throw new Error(
      `An event schema must leave objects open so readers ignore fields they do not know: ${closed.join("; ")}.`,
    );
  }
};

/**
 * The JSON Schema file readers of the event feed validate against, one schema for each event type.
 * It is written with `io: "input"`, which leaves objects open: a reader ignores a field it does not
 * know, so a field added later does not break it. A schema that closes an object throws, so a
 * change that would break every reader never reaches the published file.
 */
export const buildEventsSchema = (
  table: Readonly<Record<string, z.core.$ZodType>>,
  title: string,
): string => {
  const schemas = Object.fromEntries(
    Object.entries(table).map(([type, schema]) => [type, jsonSchema(schema, "input")]),
  );
  refuseClosedObjects(schemas);
  return jsonText({ title, events: schemas });
};

/** What the published file of one version of one event type holds. */
export interface PublishedSchema {
  readonly type: string;
  readonly version: number;
  /** The file, relative to the package root. */
  readonly path: string;
  readonly schema: unknown;
  /** What the file holds when it is written. */
  readonly text: string;
}

/** Every version of every event type, by type and then by version number. */
export type EventSchemas = Readonly<Record<string, Readonly<Record<number, z.core.$ZodType>>>>;

/**
 * The files `make contract` writes to `folder`: one JSON Schema for each version of each event
 * type, named `<type>.v<N>.json`, written with `io: "input"` like `buildEventsSchema` and refused
 * the same way when an object is closed. A published file is frozen once it ships, and the
 * classifier in `lib/published-contract` holds the schema to it.
 */
export const buildPublishedSchemas = (
  versions: EventSchemas,
  folder: string,
): PublishedSchema[] => {
  const built = Object.entries(versions).flatMap(([type, byVersion]) =>
    Object.entries(byVersion).map(([version, zodSchema]) => ({
      type,
      version: Number(version),
      schema: jsonSchema(zodSchema, "input"),
    })),
  );
  refuseClosedObjects(
    Object.fromEntries(built.map(({ type, version, schema }) => [`${type} v${version}`, schema])),
  );
  return built.map(({ type, version, schema }) => ({
    type,
    version,
    schema,
    path: `${folder}/${type}.v${version}.json`,
    text: jsonText(schema),
  }));
};
