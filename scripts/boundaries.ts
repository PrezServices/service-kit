import { resolve } from "node:path";
import { check } from "../src/gates/boundaries.ts";
import { cruisedFolders } from "./kit-boundary-rules.ts";

/**
 * Checks this package's own imports against `.dependency-cruiser.mjs`, with the same gate a service
 * runs as `service-kit boundaries`. The package is not a service, so it has no `kit.config.ts` for the
 * command to find, and the gate is called with this folder.
 */
const { stdout, stderr, code } = await check(resolve(import.meta.dirname, ".."), cruisedFolders);
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = code;
