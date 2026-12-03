import type { ReadVersion } from "../../src/core/handle.ts";
import type { Projection } from "../../src/core/projection.ts";

/**
 * The reads of a subscriber whose projections take every type they list at `version`, which is what
 * `reads` of its `subscriptions.json` holds for them. Nearly every test reads version 1.
 */
export const readsOf = (
  projections: readonly Pick<Projection, "types">[],
  version = 1,
): readonly ReadVersion[] =>
  projections.flatMap((projection) => projection.types.map((type) => ({ type, version })));
