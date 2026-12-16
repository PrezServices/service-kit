# @prez.services/service-kit

The kit a Cloudflare Worker service is built on, as an npm package.

It has two parts:

- Modules a service imports: the ports and adapters for D1, Postgres and memory, the event outbox
  and inbox, the effects a subscriber owes to something outside its database, the queue consumers,
  the route and schema builders, and the logger.
- The `service-kit` command, which runs the gates and the operator tools that go with those
  modules: the layering check, the contract and fixture checks, the schema drift check, the
  migration check, the smoke of the built Worker, and the commands that set a service up and check
  it in its own Cloudflare account.

Every command works on the service it runs in: its files, its git history, its Worker built
locally and its own Cloudflare account. None reads another repository, another service's checkout,
a registry of services or another service's endpoint, and none writes to any of them.

The package ships built JavaScript and type declarations. It is ESM only.

## Install

```sh
pnpm add --save-exact @prez.services/service-kit
pnpm add --save-exact zod drizzle-orm
pnpm add --save-dev --save-exact drizzle-kit vite wrangler
```

Node 26.13.1 or later. The `service-kit` command loads your `kit.config.ts` as it is, so Node must
strip its types, and the file may use only syntax that Node can strip.

The peer dependencies are pinned to the exact versions the kit is tested with. Install those.

| Peer          | Version | Needed by                                                                       |
| ------------- | ------- | ------------------------------------------------------------------------------- |
| `zod`         | 4.6.7   | everything                                                                      |
| `drizzle-orm` | 0.45.4  | everything                                                                      |
| `drizzle-kit` | 0.31.11 | `db-drift` (optional)                                                           |
| `vite`        | 8.3.8   | `serve-memory` and the build that `smoke` runs (optional)                       |
| `wrangler`    | 4.168.0 | `smoke`, `bootstrap`, `migrate`, `check-queues`, `admin` (optional)             |

## The `service-kit` command

```sh
pnpm exec service-kit --help
pnpm exec service-kit <command> [options]
```

A command runs in the service whose `kit.config.ts` is nearest, at or above the folder you run it
from. Outside a service it exits with 2 and says so. A command exits with 0 when it passes, 1 when
its check fails, and 2 when the command line is wrong. `service-kit <command> --help` shows the
options of one command, without running it, and works outside a service.

| Command                | What it does                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `boundaries`           | Fails on an import the layering rules forbid, in `src` and `contract`.               |
| `contract`             | `generate` or `check` the files of `contract/` that are built from `kit.config.ts`.  |
| `check-fixtures`       | Fails unless each event fixture matches the published schema of its type and version.|
| `check-queues`         | Fails unless the queue of each subscriber exists in the Cloudflare account.          |
| `db-drift`             | Fails when the Drizzle schemas and `migrations/d1` or `migrations/pg` disagree.      |
| `migration-gate`       | Fails on a migration file that git history holds and that has changed.               |
| `portable-sql`         | Fails on SQL that SQLite has and Postgres does not.                                  |
| `schema-parity`        | Fails when a `schema.pg.ts` is not the mirror of the `schema.ts` beside it.          |
| `secrets-check`        | Fails when the secrets the Worker reads, `secrets.json`, `wrangler.jsonc` and the README disagree. |
| `smoke`                | Runs the Worker built by `make build` with `wrangler dev` and calls every route of the API table. |
| `mutation`             | Runs StrykerJS on the domain files this branch changed.                              |
| `bootstrap`            | Creates the D1 database, queues, ids and generated secrets a service needs, once.    |
| `migrate`              | Applies `migrations/d1` to the D1 database, locally or with `--remote`.              |
| `admin`                | `keys create`, `revoke` or `list`, and `redrive-effects`: the operator's tool.       |
| `refuse-unbootstrapped`| Fails when `wrangler.jsonc` still holds the template's placeholder ids.              |
| `smoke-deployment`     | Calls `GET /health` on the Worker a deploy just published, for its version.          |
| `serve-memory`         | Serves the app over the memory adapters on a real socket, to drive it with `curl`.   |
| `rewrite-core-imports` | Rewrites a service's `core/` import paths to the folders of 0.15.0, once. `--check` changes nothing. |

The table is in `src/cli/commands.ts` of this repository, and `--help` prints it.

## Import paths

The package has no root export. Each module has its own path, and a path that is not listed in the
`exports` of `package.json` cannot be imported.

| Path                                     | What is there                                                        |
| ---------------------------------------- | -------------------------------------------------------------------- |
| `@prez.services/service-kit/core/events/<name>` | The event modules: `outbox`, `relay`, `delivery`, `event-versions`, `queue-names`, `backoff`, `inbox`, `projection`, `rebuild`, `backfill`, `version-catch-up`, `read-versions`, `snapshot`, `dead-letters`, `effects` and `effect-relay`. |
| `.../core/http/<name>`                   | The request modules: `serve`, `handle`, `principal`, `api-keys`, `rate-limit`, `paging`, `contract-access` and `webhooks`. |
| `.../core/jobs/<name>`                   | The job modules: `job`, `scheduled`, `prune` and `clock`.            |
| `.../core/shared/<name>`                 | The modules the rest build on: `ports`, `unit-of-work`, `result`, `failure`, `ids` and `same-text`, and the structured logger, `shared/log/log`. |
| `.../core/schemas/<name>`                | The route, schema, contract and OpenAPI builders.                    |
| `.../core/adapters/d1/<name>`            | The D1 adapters and the Drizzle schemas of the kit's own tables (`adapters/d1/schema`, `adapters/d1/schema.pg`). |
| `.../core/adapters/memory/<name>`        | The memory adapters.                                                 |
| `.../core/adapters/postgres/<name>`      | The Postgres adapters.                                               |
| `.../core/adapters/workers/<name>`       | The Worker entry points: queue consumers, the feed and snapshot readers, the rate limiter, and the effect sender (`effect-sender`). |
| `.../lib/kit-config`                     | `KitConfig` and `loadKitConfig`.                                     |
| `.../lib/<name>`                         | The other library modules a service's own tests and tools use: `boundary-rules`, `bootstrap-steps`, `cruise`, `permission-denied`, `published-contract`, `secrets-manifest`, `smoke-check`, `worker-ids` (`readWorkerConfig`), `workers-paid-required` and `wrangler-port`. |
| `.../gates/check-fixtures`, `.../gates/contract` | The gates that a service's own scripts import. Every other gate runs through `service-kit`. |
| `.../lint/no-strict-event-readers.grit`  | A Biome plugin: no `z.strictObject` or `.strict()` in the schemas that read an event. |

Before 0.15.0 the modules sat in one flat `core/` and in the folders `d1`, `memory`, `postgres`,
`workers`, `zod` and `log`. A service that moved from an older version runs
`pnpm exec service-kit rewrite-core-imports` once, and the [CHANGELOG](https://github.com/PrezServices/service-kit/blob/main/CHANGELOG.md) lists each old path and its new
one.

Types come with each path. A module of the kit that a service extends, such as `core/shared/ports`, is
extended by augmenting its path:

```ts
declare module "@prez.services/service-kit/core/shared/ports" {
  // ...
}
```

## What `kit.config.ts` exports

`kit.config.ts` at the root of the service exports `kitConfig`. Only the `service-kit` command
loads it; Worker code never does.

```ts
import type { KitConfig } from "@prez.services/service-kit/lib/kit-config";

export const kitConfig = {
  api: { /* the route table, the error table and the OpenAPI info */ },
  events: { /* title, schemas, versions, older, publishedFolder */ },
  smoke: { /* secrets, scenario, answers */ },
} satisfies KitConfig;
```

| Field                 | What it holds                                                                           |
| --------------------- | --------------------------------------------------------------------------------------- |
| `api`                 | The route table that the app, the client and the OpenAPI file read. It must have `health` and `contract` routes. |
| `events`              | The title and schemas of the events the service publishes, every served version of each, how to derive an older version from the newest, and the folder `contract` writes the published files to. |
| `smoke`               | The secrets written to the built Worker's `.dev.vars`, the scenario that checks the service's own routes, and the answers a route gives to the smoke's empty call when they differ from the default. |

### What the smoke expects of each route

`smoke` calls every route of the table with an empty call and checks the status it answers. With no
`smoke.answers`, it expects:

| Caller   | Route                                                                       | Status |
| -------- | --------------------------------------------------------------------------- | ------ |
| public   | an internal route                                                           | 404    |
| public   | a route with `auth`, a `signature`, or the `contract` route with an `ownKey` | 401    |
| public   | any other route, including a `contract` route with no `ownKey`              | 200    |
| internal | an internal route                                                           | 200    |

The `contract` route says whether `GET /contract` asks for a key. With `ownKey` set, a public caller
needs the contract read key. The smoke takes it from the `CONTRACT_READ_KEY` line of
`.dev.vars.example`, writes it to the built Worker's `.dev.vars`, and checks that the contract opens
with it, is refused without it and with a wrong one, and opens for an internal caller. With `ownKey`
left out and `auth` false, the contract is public. The smoke then reads it with no key through the
public entry and expects 200 and a body that the route's own 200 schema accepts, so a service may
show the public less than the whole contract. Make that schema `.strict()`, so a public body that
shows more than it declares fails the smoke. The internal entry still answers the whole contract,
the same as the bundle. It reads no `.dev.vars.example` and sets no `CONTRACT_READ_KEY` on the
built Worker, and the OpenAPI file names no `contractReadKey` scheme.

A route that answers something else to an empty call, such as a public route that checks its body
before it does anything, states the status in `smoke.answers`, by route name and caller:

```ts
smoke: {
  secrets: { /* ... */ },
  scenario: async (run) => [ /* ... */ ],
  answers: {
    // A public route with no API key that refuses an empty body as a bad request.
    signIn: { public: 400 },
  },
},
```

`public` is the status when the smoke calls the route as a public caller, and `internal` is the
status when it calls the route as an internal caller. A route or a caller left out keeps its
default. The smoke fails with the route, the caller and both statuses, the stated one and the one
received, when the route answers anything else.

The config load refuses an answer that cannot hold: a name that is not a route of `contract/api.ts`,
a status that is not an integer from 100 to 599, and an `internal` answer for a route that is not
internal, because the smoke calls only an internal route as an internal caller. The message names
the route.

## Effects of a subscriber

An effect is something a subscriber does outside its own database when it takes an event, such as
sending an email or calling another service. It happens once on the target side and survives the
target being down, and the kit keeps it in a table, `effects`, beside the inbox:

- `createHandle` takes an `effects` callback that makes a draft (`effect`, `target` and a JSON
  `body`) for each effect an event asks for. The inbox stores the drafts as `pending` rows in the
  step that claims the event, so an event that was applied has its effects and an event that is
  delivered again has no second row. A rebuild wipes the projections and never `effects`, so
  replaying events sends nothing again.
- The effect relay, `createEffectRelay` with `createEffectRelayJob`, runs every minute from the
  cron trigger `* * * * *`. It sends each due row through `createHttpEffectSender`, a POST of the
  body with the key `<source>:<eventId>:<effect>` as `Idempotency-Key`, to a URL or a service
  binding. The same key goes out on every send of a row, so the target must act once for each key.
- A 2xx marks the row `sent`. Any other answer, a timeout or a target that is down holds the row
  back, 30 seconds after the first failure and twice as long after each next one up to an hour, and
  the 30th failure marks it `dead`. A target that is down does not delay another, and the relay
  sends at most 10 effects of a target and 50 in all in a run.
- `service-kit admin redrive-effects [--effect <name>] [--since <date>]` sets the dead effects back
  to pending, so the relay sends them again with the key they had.

The rules are the TLA+ model `formal/ConsumerEffects.tla`, which `make formal` checks.

## Catching up after a switch of version

A publisher that serves two versions of an event type sends each event twice, once at each version,
and a subscriber applies the copy of the version it reads and acks the other. When the subscriber
switches from version 1 to version 2, the copy at version 2 may have come before the switch and the
copy at version 1 after it, and both were acked unread. The event is then never applied. The kit
makes the subscriber reread the feed at the new version by itself, so no one has to run a backfill
by hand after a switch:

- `createVersionCatchUp({ source, reads, store, backfillFor })` takes the versions the subscriber
  reads now, the `read_versions` table through `createD1ReadVersions` (or
  `createMemoryReadVersions`), and `backfillFor(reads)`, which builds a `createBackfill` over a feed
  reader for just those reads. A run is called with a logger, from the cron or from the Worker's
  start, and does nothing when every type's saved version is the one it reads: the feed is not read.
- A type whose saved version is older, or that has no row, is caught up from the stored cursor, or
  from the start of the feed when none is stored for that version. A subscriber's first run has no
  row, so it rereads the feed once. That holds for a subscriber that already runs: it has no rows
  after the upgrade, so its first run rereads its whole feed. On a publisher that pruned, that run
  stops `pruned` on every tick until the service rebuilds from a snapshot and calls
  `store.save(source, reads)`.
- The saved version is written only when the reread reaches the end of the feed. A run that stops
  at its budget, at a `retryable` event or at a feed error stores the position it reached and goes
  on from it the next time, and a run that was killed starts from the position the run before it
  stored. The inbox absorbs the events the queue delivered meanwhile.
- A `pruned` feed is returned as it is and nothing is saved: rebuild from a snapshot, then save the
  versions with `store.save(source, reads)`.

The service adds the `read_versions` table of the kit to its migrations (`drizzle-kit generate`
against the kit's schemas). The rules are in `formal/EventDelivery.tla`, which `make formal` checks:
saving the version before the reread, or never running a killed catch-up again, each lose an event.

## What the package ships and what a service keeps

The package ships:

- the runtime modules under `core/`;
- the schemas of the kit's own tables, which the service's Drizzle configs name;
- the `service-kit` command and the gates and operator tools it runs;
- the dependency-cruiser rules for the kit's layers, through `boundaries`;
- the Biome plugin under `lint/`.

A service keeps, at fixed places under its root, the files that describe it:

- `kit.config.ts`, `wrangler.jsonc`, `secrets.json` and `subscriptions.json`;
- `src/` with its domain, adapters and runtime wiring, and `contract/` with its public contract;
- `drizzle.config.ts`, `drizzle.pg.config.ts`, and the `migrations/d1` and `migrations/pg` folders
  that hold the SQL, including the SQL for the kit's tables;
- `.dependency-cruiser.mjs`, `biome.json`, `knip.json`, `stryker.config.json` and
  `vitest.config.ts`, with the rules and settings of its own;
- its tests, including `tests/smoke/wrangler.jsonc` for the smoke caller.

The adapters of a service sit in `src/adapters/<technology>/`, and `boundaries` knows these
technology folders: `d1`, `memory`, `postgres`, `http-*`, `cloudflare-email` and `events`. A file in
`src/adapters/cloudflare-email/` may import the ports, the domain and the kit's core modules, and no
package; another adapter, a REST adapter and the domain may not import it.

No module of the package works out a root from where it is installed. The command finds the root
once and hands it to each gate.

## Upgrade

What each release adds, changes and fixes is in the [CHANGELOG](https://github.com/PrezServices/service-kit/blob/main/CHANGELOG.md), which is kept in the
repository and not shipped in the package.

1. Change the version of `@prez.services/service-kit` and of each peer in `package.json` to the ones
   in the new release, and run `pnpm install`.
2. Run `pnpm exec service-kit db-drift`. A release that changes a table of the kit fails it, and
   the failure prints the migration that Drizzle would write. Generate that migration with the
   service's own `drizzle-kit` scripts, and commit it with the upgrade.
3. Run `pnpm exec service-kit boundaries`, `contract check` and `schema-parity`, then the service's
   tests. A new rule or a changed contract shows up there.

Each release is built from a `v<version>` tag by GitHub Actions and published with npm provenance.

## Develop

```sh
make install   # pnpm install
make verify    # lint, type check, boundaries, knip, tests, build and the pack test
make formal    # the TLA+ models, with TLC; needs Java
make mutation  # StrykerJS on the gated files
```

`make verify` ends with a pack test. It builds the package, packs it, installs the tarball with its
peers in a folder outside the repository, imports every exported path from plain Node, type-checks
a consumer file under a strict `tsconfig.json`, runs the installed `service-kit --help`, and runs
`publint` and `@arethetypeswrong/cli` on the tarball.

## Licence

MIT. See `LICENSE`.
