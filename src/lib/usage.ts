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
  contracts: `Usage: service-kit contracts check|live [--stage production|dev] [--after-deploy] [--root <dir>]

Two gates between this service and the services around it. The subscriber gate fails unless each
type and version this service reads (the reads of contract/generated/contract.json) is served by its
publisher. The publisher gate fails unless every type and version this service stops serving is no
longer read by a registered service, and unless its producer bindings and subscriptions.json are
exactly the registered services that read it.

check   The gate of make verify. A publisher is read from its live /contract at its production URL
        when CONTRACT_READ_KEY is set and the registry can be read, and otherwise from
        ../<publisher>/contract/generated/contract.json, and skipped when neither exists. The
        publisher gate is skipped without CONTRACT_READ_KEY, so make verify passes on a machine that
        has none.
live    The gate of a deploy and of CI. Both gates read the live /contract of each registered service
        at its URL for --stage (production by default), and a service it cannot read fails. In GitHub
        Actions it needs REGISTRY_TOKEN as well, and it fails at once, naming it, when it is not set.
        --after-deploy words each failure as one found after the deploy, and ends by saying what to
        do about it.

Both read the registry services.json of registry.repository in kit.config.ts: REGISTRY_FILE names a
copy to read instead, and otherwise gh fetches it, signed in with REGISTRY_TOKEN when that is set and with
the login of the machine when it is not. CONTRACT_READ_KEY is the bearer key of every /contract
read. Neither value is ever printed. --root is the service's folder, the current one by default.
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
  bindings: `Usage: service-kit bindings check|generate [--stage production|dev] [--require] [--root <dir>]

check     Fails unless this service's producer bindings in wrangler.jsonc, and its entries in
          subscriptions.json, are exactly the registered services whose live /contract reads an event
          this service publishes. It names each subscriber that has no binding, and each binding
          whose subscriber no longer reads this service.
generate  Writes the missing producer bindings and subscriptions entries, and the types an entry
          lacks. It removes the producer binding and the entry of each subscriber that no longer
          reads this service, and the types of an entry that its subscriber no longer reads. It
          touches only a binding that sends to this service's queue for a subscriber, and nothing of a
          subscriber whose contract it could not read for the stage. Then it says what it could not
          fix, and exits 1 if there is any.

Both read the registry services.json of registry.repository in kit.config.ts (REGISTRY_FILE names a
copy to read instead of fetching it with gh) and the /contract of each registered service at its URL for the stage, with CONTRACT_READ_KEY as
the bearer key. check is skipped without that key, so make verify passes on a machine that has none;
--require makes that a failure. --stage is production by default. --root is the service's folder,
the current one by default.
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
`,
  "rotate-contract-key": `Usage: service-kit rotate-contract-key [--dry-run]

Makes a new CONTRACT_READ_KEY and writes it to every registered service: to the Worker secret of
the service, and to the CONTRACT_READ_KEY secret of its repository, <owner>/<name>, where <owner> is
registry.owner in kit.config.ts. Then it asks
each service's /contract for its answer with the new key, which proves the Worker took it.

The key goes to wrangler and to gh on their standard input. It is not an argument, not a file and
not in the output of the command. It is safe to run again: every run writes a new key to every
target, so a run that stopped half way is put right by another. Between the first write and the
last, a gate that reads /contract can be refused by a service that has the new key while its repo
secret still has the old one: run it again, or wait for the run to end.

--dry-run  Names each secret it would write, makes no key and writes nothing.

It reads the registry services.json of registry.repository in kit.config.ts (REGISTRY_FILE names a
copy to read instead of fetching it with gh). Writing needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for wrangler, and a gh login that
may write the secrets of the repositories.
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
} as const;
