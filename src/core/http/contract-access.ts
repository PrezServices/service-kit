import { sameText, sha256Hex } from "../shared/same-text.ts";
import type { Principal } from "./principal.ts";

/** The scheme is case-insensitive (RFC 9110 section 11.1). The key after it is not. */
const bearerHeader = /^bearer (.+)$/iu;

/**
 * Whether a caller may read `GET /contract`. An internal caller is another Worker of this account,
 * which only a service binding reaches, so it shows no key. A public caller must send
 * `Authorization: Bearer <key>` with the key the Worker holds. The two keys are hashed and the
 * hashes compared, so the time of the answer depends neither on where the keys differ nor on how
 * long the held one is: the hashes are 64 digits whatever the keys are. A caller that shows no key,
 * or a Worker that holds none, is answered without a comparison, because that answer does not
 * depend on the key. The key it sends is never empty, so a Worker that holds an empty one lets no
 * public caller in, and a secret that was never set does not make the contract public. This is for a
 * service whose `contract` route sets `ownKey`. A service whose route sets none serves its contract to
 * anyone and does not call this.
 */
export const mayReadContract = async (
  principal: Principal,
  key: string | undefined,
  authorization: string | undefined,
): Promise<boolean> => {
  if (principal.kind === "internal") {
    return true;
  }
  const shown = authorization?.match(bearerHeader)?.[1];
  return (
    key !== undefined &&
    shown !== undefined &&
    sameText(await sha256Hex(shown), await sha256Hex(key))
  );
};
