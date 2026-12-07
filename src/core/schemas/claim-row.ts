import { z } from "zod";
import { UlidSchema } from "./brands.ts";

/** The row a read of a webhook claim returns: the id of what the first delivery stored. */
export const ClaimRowSchema = z.object({ resultId: UlidSchema });
