import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { D1Binding } from "../../../src/core/adapters/d1/database.ts";
import { emptyState } from "../../fixtures/subscriber/state.ts";

const MigrationsSchema = z.array(z.object({ name: z.string(), queries: z.array(z.string()) }));

const BindingSchema = z.custom<D1Binding>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "prepare") === "function" &&
    typeof Reflect.get(value, "batch") === "function",
);

/** The fixture subscriber's own database, which `vitest.config.ts` declares beside the Worker's. */
export const subscriberDb: D1Binding = BindingSchema.parse(env["SUBSCRIBER_DB"]);

/** Creates the fixture subscriber's tables from its own `migrations/`, as its deploy would. */
export const applySubscriberMigrations = (): Promise<void> =>
  applyD1Migrations(subscriberDb, MigrationsSchema.parse(env["SUBSCRIBER_MIGRATIONS"]));

export const emptySubscriber = (): Promise<void> => emptyState(subscriberDb);
