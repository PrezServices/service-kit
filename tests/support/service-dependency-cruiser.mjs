import { forbidden, options } from "../../src/lib/boundary-rules.ts";

/** The rules a service runs, as its own `.dependency-cruiser.mjs` exports them, for the tests that cruise a made-up service. */
export default { forbidden, options };
