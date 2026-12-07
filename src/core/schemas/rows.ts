import { z } from "zod";

/** What a statement of a D1 batch answers when it returns rows: a list of them, empty when none matched. */
export const RowsSchema = z.array(z.unknown());
