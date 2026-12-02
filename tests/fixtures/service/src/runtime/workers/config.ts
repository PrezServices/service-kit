import { z } from "zod";

const hasMethods =
  (names: readonly string[]) =>
  (value: unknown): boolean =>
    typeof value === "object" &&
    value !== null &&
    names.every((name) => typeof Reflect.get(value, name) === "function");

const BindingsSchema = z.object({
  DB: z.custom(hasMethods(["prepare", "batch", "withSession"])),
  ITEM_CREATE_LIMIT: z.custom(hasMethods(["limit"])),
  CF_VERSION_METADATA: z.looseObject({ id: z.string().min(1) }),
  EXAMPLE_WEBHOOK_SECRET: z.string().min(1),
  SERVICE_NAME: z.string().min(1),
  CONTRACT_READ_KEY: z.string().optional(),
});

/** Every name the Worker reads from its environment, taken from the schema above. */
export const requiredBindings: readonly string[] = Object.keys(BindingsSchema.shape);
