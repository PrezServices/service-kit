/**
 * What `service-kit <command> --help` prints for each command, and what a command prints for a
 * command line it refuses. Each command's text is written here and nowhere else, and this file
 * imports nothing, so `service-kit` answers `--help` without loading the command, which may need a
 * package or a `kit.config.ts` that the folder it runs in does not have.
 */
export const usages = {
  boundaries: `Usage: service-kit boundaries [--folders <a,b>]

Reads the imports of the service's source folders (src and contract, whichever exist) against the
rules in .dependency-cruiser.mjs at the service root, and fails on each import a rule forbids and on
each .ts file dependency-cruiser did not read.
`,
  contract: `usage: service-kit contract generate|check

generate  Writes contract/generated/ and contract/published/ from kit.config.ts, and writes nothing
          when any of it is refused.
check     Fails when a written file differs from a fresh generation, when a published event version
          changed in a way its readers cannot take, when a type serves more versions than the window
          allows, and when subscriptions.json sends an event type the service does not publish.
`,
  "check-fixtures": `Usage: service-kit check-fixtures

Fails unless each event fixture under tests/fixtures/events/ matches the published schema of its
type and version, which it reads from the folder events.publishedFolder names in kit.config.ts. A
published file that cannot be read as a schema fails too. It takes no option.
`,
  "check-queues": `Usage: service-kit check-queues [--require] [--root <dir>]

Checks that the queue of each subscriber in subscriptions.json exists in the Cloudflare account, and
fails naming each one that does not. This service never creates a queue: the subscriber does, with
make bootstrap in its own repo. Needs CLOUDFLARE_API_TOKEN, with the permission Account, Queues,
Read, and CLOUDFLARE_ACCOUNT_ID. Without them the check is skipped, so make verify still passes on a
machine that cannot reach the account. --require makes missing credentials a failure, which is what
the deploy wants. --root is the service's folder, the service root by default.
`,
  "db-drift": `Usage: service-kit db-drift [--root <dir>]

Fails when the Drizzle schemas and the migrations disagree. It asks drizzle-kit to generate the next
migration for migrations/d1/ (drizzle.config.ts) and for migrations/pg/ (drizzle.pg.config.ts) in a
copy, and fails when it would write one, or says something this gate does not know. --root is the
service's folder, the service root by default. drizzle-kit is the one installed at or above the
service, where it is a peer dependency of this package.
`,
  "migration-gate": `usage: service-kit migration-gate [--dir <path>] [--base <ref>]

Refuses a migration change that git history already holds. It works from the service's folder, which
is the repo root, or a package folder in a monorepo. It reads full history, so a shallow clone fails. CI checks out with
fetch-depth: 0.

Commits are read in layers, oldest first. The first layer is the first-parent history of the trunk up
to the commit where HEAD left it. A merge into the trunk is one commit, which holds what it merged.
Then come the branches of a stack, lowest first, and last what only HEAD holds. A branch of the stack
is a local or remote-tracking branch whose tip the base branch holds and the trunk does not, and the
base branch itself is the last of them. Each layer holds what its tip holds beyond the layers before
it, and whichever layer comes first owns what it holds. So what the trunk committed is never
overruled by a branch that was cut before it, merging the trunk into a branch cannot move it, and a
stacked branch is judged as main will judge it after the stack lands: squashing a stack onto the
trunk replays the branch tips lowest first, and so does the gate. Between branches that hold one
another, which parent of a merge is which decides nothing. Inside a layer a commit comes after its
parents, and a merge reads the line it brought in before the line it was merged into.

The gate finds the branches of a stack by their tips, so it reads what git records and no more:
  - A fix cherry-picked into the branch above leaves no tip below it, so HEAD's layers cannot show that
    the branch below it lost or moved an entry. When HEAD's own check is clean, the gate reads the
    branch HEAD is stacked on in that branch's own layers, and refuses HEAD when that branch's journal
    does not keep what its own history put there, which is how the trunk reads the stack once it lands.
    A branch that took the fix by cherry-pick and then resolved its journal right is still refused
    where the trunk accepts it. Only the branch directly below HEAD is read, so a pull request above
    one that the gate refuses can still pass what the trunk refuses.
  - A lower branch that moved after a merge made the other way round has no ref at its old tip.
  - A branch outside the stack that sits inside the base branch's history is read as a layer, and so
    is a local branch that lags behind its remote-tracking branch, which CI does not see.
  - A branch's own commits stay strict, so a journal that one commit lengthened and a later one cut
    or reordered is refused where the squash would accept it.
  - Where the gate and the trunk both refuse, the gate can name a part of the trunk's entries, or more.

The trunk is origin/main, otherwise main, otherwise --base. The base branch is --base <ref>, which
is the branch a pull request targets, otherwise the trunk. A pull request into main needs no --base.
A stacked one, into another branch, needs it, and CI sets it. With no trunk and no base, the first
parents of HEAD are the trunk, and the gate cannot tell which side of a merge is the branch.

Guarded files, under --dir (default: migrations/d1):
  *.sql
  meta/*_snapshot.json
      Refused when the file's current content differs from its content in the first commit that
      added it. Current means the working tree, and a missing file counts as different. The message
      names the file and the short sha of that commit. A merge commit adds the files that its first
      parent lacks, so a file that first appears in a merge is held from there. Only the current
      state is compared with the added state, so an edit that was later reverted passes.
  meta/_journal.json
      Append-only. A commit counts only when its journal keeps every entry that the commits before
      it set, so a refused commit sets nothing. For each index of the entries array that a counted
      commit held, the current entry at that index must equal the entry in the first counted commit
      that held it. A lost, changed or moved entry is refused by index and tag, and appending
      passes. Like the files above, only the current state is compared with the held state, so an
      edit, or an insert, that was later restored passes.

No migrations passes. Exit status is 0 when nothing is refused, 1 when something is, 2 for a bad
argument.
`,
  "portable-sql": `Usage: service-kit portable-sql

Fails when the SQL this service ships uses something SQLite has and Postgres does not, so the D1
storage can move to Postgres without a rewrite. It reads every .ts and .sql file under src/ and every
migration of migrations/d1/ from 0007 on, and names each construct it refuses with what to write
instead. It takes no option.
`,
  "schema-parity": `Usage: service-kit schema-parity [--root <dir>]

Fails when a schema.pg.ts is not the mirror of the schema.ts beside it: the tables, the columns in
order with their types, nullability and defaults, the primary key, the unique constraints and the
indexes must match. It reads the tables of the kit as well as the service's own, in src/adapters/d1/.
--root is the service's folder, the service root by default.
`,
  "secrets-check": `Usage: service-kit secrets-check [--root <dir>]

Fails when the secrets the Worker reads, secrets.json, secrets.required in wrangler.jsonc and the
README's "Manual secrets" list disagree. --root is the service's folder, the service root by default.
`,
  smoke: `Usage: service-kit smoke

Starts the Worker the service already built (make build) with wrangler dev on a free port, and calls
every route of the table in kit.config.ts as a public caller and as an internal one, then runs the
service's own scenario. It fails on any answer that is not the one the table and the contract say.
It needs wrangler and vite in the service.
`,
  mutation: `usage: service-kit mutation [--base <ref>]

Runs StrykerJS on the domain files this branch changed: the .ts files directly under
src/domain/. A file counts as changed when it differs from the commit where the
branch left <ref>, in a commit, in the index or in the working tree, or when it is new and not
ignored. <ref> is origin/main, otherwise main. A pull request into another branch passes that branch.

stryker.config.json sets the score the run has to reach, so a surviving mutant that takes the score
under it fails the run. With no changed domain file there is nothing to mutate and the run passes.
make mutate runs every file the config lists, which is slower.
`,
  bootstrap: `Usage: service-kit bootstrap

Creates the D1 database near Chile (location hint wnam), turns read replication on for it, writes
its id and the rate-limit namespace ids into wrangler.jsonc, creates each queue the Worker consumes and the dead letter queue it names (a message stays in
each for two days, which needs Workers Paid), and sets the generated secrets of secrets.json on the
Worker. Each step is done only if it is missing, so a second run changes nothing. A service that
only publishes consumes no queue, and creates none. Needs CLOUDFLARE_API_TOKEN and
CLOUDFLARE_ACCOUNT_ID.
`,
  migrate: `Usage: service-kit migrate [--remote | --persist-to <folder>]

Applies migrations/d1/ to the D1 database bound as DB in the service, with wrangler d1 migrations
apply. It applies them to the local database unless --remote names the one in the account.
--persist-to is the folder of the local database. It needs wrangler in the service.
`,
  admin: `Usage:
  service-kit admin keys create <name> [--remote | --persist-to <folder>]
  service-kit admin keys revoke <keyId> [--remote | --persist-to <folder>]
  service-kit admin keys list [--remote | --persist-to <folder>]
  service-kit admin redrive-effects [--effect <name>] [--since <date>] [--remote | --persist-to <folder>]

redrive-effects sets the dead effects back to pending, with no attempts and due now, so the relay
sends them again with the key it sent before. --effect limits it to the effects of that name.
--since limits it to the effects created at that date (from 00:00 UTC) or time (UTC) or later,
as 2026-11-27 or 2026-11-27T12:00:00Z. It prints how many it set back.
`,
  "refuse-unbootstrapped": `Usage: service-kit refuse-unbootstrapped [--root <dir>]

Fails when wrangler.jsonc still holds the template's database id or rate-limit namespace id, or
holds ones that belong to another Worker. The deploy workflow runs it before it builds or publishes
anything. --root is the service's folder, the current one by default.
`,
  "smoke-deployment": `Usage: service-kit smoke-deployment [--output <file>] [--url <url>]
                                    [--attempts <n>] [--pause-ms <ms>]

Calls GET /health on the Worker a deploy just published and fails unless it answers status "ok"
and the version id that deploy made. --output is the file wrangler wrote with
WRANGLER_OUTPUT_FILE_PATH, and defaults to that variable. The address to call comes from the same
file: the workers.dev target, or else the first target that is a URL or a host. --url calls that
address instead. It tries 30 times, 3000 ms apart, unless --attempts and
--pause-ms say otherwise: a new workers.dev address takes a moment to answer.
`,
  "serve-memory": `Usage: service-kit serve-memory

Serves the app of the service over the memory adapters on a real socket, for driving it with curl.
Vite loads the app, so the service needs vite. The server tracks the wall clock and seeds two API
keys, one live and one revoked. It prints one JSON line, {url, key, revokedKey}, once it answers, and
runs until it gets SIGTERM, and then ends with 0. PORT picks the port, a free one by default.
SERVE_VERSION names the run. STORE=pglite keeps the items in an in-process Postgres.
`,
  "rewrite-core-imports": `Usage: service-kit rewrite-core-imports [<folder>] [--check]

Rewrites each @prez.services/service-kit/core/<old> path, and each .../dist/core/<old> path, to the
path its module has since 0.15.0, in the files under <folder>, which is the service root by default:
.ts, .tsx, .mts, .cts, .js, .jsx, .mjs, .cjs, .json, .jsonc, .md and .mdx, outside node_modules, dist,
.git, .wrangler, coverage and .stryker-tmp. In a file that names the package, a string that is just
core/<old>, such as "core/clock", is rewritten too. It prints each file it changed. A path that is
already a new one is not touched, so a second run changes nothing. A path under core/ that is no
module of the kit, before or after the move, is left as it is and listed with its file and line.
--check changes nothing and ends with 1 when any file would change. Run it once after raising the
kit to 0.15.0, then run the service's formatter, because the new paths sort differently, and its
checks.
`,
} as const;
