# Changelog

## 0.17.0

A subscriber that switches to the next version of an event type rereads the feed at that version by
itself. Until now a service had to run the backfill again by hand after the switch: a publisher that
serves two versions sends each event twice, and a copy that was acked unread before the switch and
its twin acked unread after it left the event unapplied. Nothing changes for a subscriber that does
not call the new job, except that its database gains one table.

### Added

- The `read_versions` table, in `adapters/d1/schema` and `adapters/d1/schema.pg`: one row for each
  `(source, type)`, with the version a catch-up last finished at and, for a catch-up that stopped
  before the end of the feed, the version it was reading and the `pos` it reached.
- `core/events/read-versions`, the port of that table, with `createD1ReadVersions` and
  `createMemoryReadVersions` behind it. `save` never lowers a saved version, and `keep` stores a
  cursor and never touches the saved version.
- `core/events/version-catch-up`: `createVersionCatchUp({ source, reads, store, backfillFor })`. A
  run picks the reads whose saved version is older than the one configured, or missing, and does
  nothing, with no read of the feed, when there are none. Otherwise it runs the backfill for them
  from the stored cursor, and from the start of the feed when the cursor was kept for another
  version. At the end of the feed it saves the versions and clears the cursor; on `budget`,
  `retryable` or `feed` it saves the cursor and leaves the version; on `pruned` it saves nothing and
  returns the stop for the caller to rebuild. A type with no row counts as a switch, so a
  subscriber's first run rereads the feed once.
- The model `formal/EventDelivery.tla` splits the switch into the deploy, which sets the version the
  subscriber reads, and a catch-up that can be killed at any step and restarts from a stored cursor.
  `formal/variants.sh` shows that saving the version before the reread, and never restarting a killed
  catch-up, each lose an event.

### Upgrading a service

Raise `@prez.services/service-kit` to 0.17.0.

1. Run `pnpm exec service-kit db-drift`. It fails on the new `read_versions` table and prints the
   migration Drizzle would write. Generate it with the service's own `drizzle-kit` scripts, for D1
   and for Postgres if the service has one, commit it, and apply it with `service-kit migrate`.
2. To catch up after a switch, build the job with the store and a backfill over a feed reader for the
   reads it is given, and call it from the cron or the Worker's start:

   ```ts
   const store = createD1ReadVersions(db);
   const catchUp = createVersionCatchUp({
     source: "people",
     reads,
     store,
     backfillFor: (due) => createBackfill({ feed: createFeedReader(env.PEOPLE, due), handle }),
   });
   const { due, run } = await catchUp(log);
   if (run?.stopped.by === "pruned") {
     await rebuildFromSnapshot(); // the service's own rebuild
     await store.save("people", due);
   }
   ```

   A service that already runs has no `read_versions` rows after the migration, so the first run
   after the upgrade rereads its whole feed, as for a switch. On a publisher that pruned its
   outbox, that run stops `pruned` on every tick, and nothing is saved, until the service rebuilds
   from a snapshot and calls `store.save`, as the snippet does.

## 0.16.0

A subscriber can owe an effect outside its own database, such as an email or a call to another
service, and have it happen once on the target side and survive the target being down. Nothing
changes for a subscriber that asks for none, except that its database gains one table.

### Added

- The `effects` table, in `adapters/d1/schema` and `adapters/d1/schema.pg`: one row for each
  `(source, event_id, effect)`, with its target, its JSON body, a status of `pending`, `sent` or
  `dead`, its attempts, when it is next due and when it was made.
- `Inbox.apply` takes the effects of an event as a third argument, and `createHandle` takes an
  `effects` callback that makes them from the event. The effect rows are stored in the same step as
  the claim of the event and only for the delivery that claims it. An event delivered again has no
  second row, and a rebuild never touches the table, so a replay sends nothing again. A callback that
  throws, or a body with no JSON form, makes the event `poison`.
- `core/events/effects`, the types and constants of the feature: the draft, the key, the sender and
  the store ports, and `effectAttempts` (30), `effectRelayLimit` (50), `effectsPerTarget` (10) and
  `effectSendTimeoutMs` (10 seconds).
- `core/events/effect-relay`: `createEffectRelay`, `createEffectRelayJob` and `effectRelayCron`. A run
  sends the effects that are due, the targets at once and each target's effects in order, and stops
  a target at the first failed send. The order holds within a run only: an effect held back after a
  failure may be sent after effects queued behind it. A target that is down never delays another.
  A 2xx marks a row `sent`; any other answer holds it back for 30 seconds, doubling to an hour, and the 30th failure
  marks it `dead`. A row it cannot read is logged and left as it is. It logs the key and the target
  name, never the body.
- `core/adapters/workers/effect-sender`: `createHttpEffectSender` POSTs the body as JSON to a URL, or
  to a service binding, with the key `<source>:<eventId>:<effect>` as `Idempotency-Key`, the same on
  every send of an effect. `createMemoryEffectTarget` is a target that acts once for each key, for a
  service's own tests.
- `createD1EffectStore` and `createMemoryEffects`, the store behind the relay on D1 and in memory.
- `service-kit admin redrive-effects [--effect <name>] [--since <date>]`: sets the dead effects back to
  pending with no attempts, due now, so the relay sends them again with the key they had. `--effect`
  limits it to one effect name and `--since` to the effects created at that ISO date or UTC time or
  later. It prints how many it set back, and a `--since` that is not a date exits 2 with the usage.
- `formal/ConsumerEffects.tla`, the model of these rules, which `make formal` checks, and tests that
  replay its runs on the memory and D1 adapters.

### Upgrading a service

Raise `@prez.services/service-kit` to 0.16.0. A service that asks for no effects needs only the
migration in step 1.

1. Run `pnpm exec service-kit db-drift`. It fails on the new `effects` table and prints the migration
   Drizzle would write. Generate it with the service's own `drizzle-kit` scripts, for D1 and for
   Postgres if the service has one, commit it, and apply it with `service-kit migrate`.

To use effects:

2. Pass `effects` to `createHandle`. It receives the event and answers a list of drafts, and it must
   answer the same for the same event, because it runs for every delivery.

   ```ts
   effects: (event) => [{ effect: "welcome", target: "mail", body: { userId: event.subject.id } }],
   ```

3. Build the sender with a name for each target and where it goes, and the relay with the store and
   the sender, and add `createEffectRelayJob(relay)` to the service's jobs:

   ```ts
   const sender = createHttpEffectSender({
     mail: { url: "https://mail.example/send", binding: env.MAIL },
   });
   const relay = createEffectRelay({ effects: createD1EffectStore(db), sender, clock });
   ```

4. List `* * * * *` in `triggers.crons` of `wrangler.jsonc`, which the relay job runs on.
5. Make each target act once for each `Idempotency-Key` it is sent. The relay sends an effect again
   after an answer it did not get, and the key is what tells the target it has seen it.
6. After a target has been down long enough for effects to go `dead`, run
   `pnpm exec service-kit admin redrive-effects --remote` once it is back.

## 0.15.2

### Fixed

- `service-kit smoke` checks the public answer of a contract route that sets no `ownKey` with the
  schema that route declares for 200, not against the whole contract. A service that shows the public
  a smaller body, such as its name, version and reads, passed every other gate and failed the smoke
  with `answered a body the contract refuses`. The internal caller, and a public caller with the key
  on a keyed route, still read the whole contract and must match `contract/generated/contract.json`.

### Upgrading a service

Raise `@prez.services/service-kit` to 0.15.2. Nothing else changes. A keyless contract route whose 200
schema is the whole contract body is checked as strictly as before by its internal read. A keyless
contract route that declares no 200 schema now fails the smoke: declare the body it answers.

## 0.15.1

A service's `GET /contract` may be public. Until now the kit made the contract read key mandatory: the
smoke refused a contract route that set no `ownKey`, and the OpenAPI file always named the
`contractReadKey` scheme. Now `ownKey` on the contract route is the one place that says whether
`GET /contract` asks for a key. A service that keeps its key behaves as it did in 0.15.0, and its
OpenAPI file is the same text.

### Changed

- `service-kit smoke` reads what the contract route declares. With `ownKey` set, nothing changes. With
  no `ownKey`, it reads the contract through the public entry with no key and expects 200 and a valid
  body, then reads it through the internal entry as before. It reads no `.dev.vars.example`, so the
  file needs no `CONTRACT_READ_KEY` line, and it passes no `CONTRACT_READ_KEY` to the built Worker.
  It no longer stops with `The contract route must set ownKey`.
- `expectedStatus` of `@prez.services/service-kit/lib/smoke-check` expects 200 from a public caller
  of a contract route that sets no `ownKey`, where it expected 401. Its arguments and every other
  answer are the same.
- The OpenAPI file, which `service-kit contract generate`, `contract check` and `buildOpenApi` write
  and read, names the `contractReadKey` security scheme only when a route sets `ownKey`.
- `smoke-deployment` and `secrets-check` assumed no key and are unchanged. `smoke-deployment` calls
  `GET /health` only. `secrets-check` holds `secrets.json`, `wrangler.jsonc`, the README and the
  Worker's config schema to each other for the secrets they list, so a service that lists no
  `CONTRACT_READ_KEY` passes.

### Upgrading a service

Raise `@prez.services/service-kit` to 0.15.1. A service that keeps its contract read key needs no
action.

To serve the contract with no key:

1. In `contract/api.ts`, remove `ownKey` from the contract route, leave `auth` false, and take
   `unauthorized` out of its `errors`.
2. In the service's own handler for `GET /contract`, stop calling `mayReadContract`, so every caller
   is answered 200.
3. Remove `CONTRACT_READ_KEY` from `.dev.vars.example`, `secrets.json`, `secrets.required` in
   `wrangler.jsonc`, the Worker's config schema and the README list of manual secrets.
4. Run `pnpm exec service-kit contract generate` and commit the OpenAPI file it rewrites.
5. Delete the secret from the deployed Worker with `wrangler secret delete CONTRACT_READ_KEY`.

## 0.15.0

Breaking. The modules under `core/` moved from one flat folder, and from the folders `d1`, `memory`,
`postgres`, `workers`, `zod` and `log`, into folders by area. It is a move and nothing more: each module
has the code it had in 0.14.1 and exports the same names. The old flat paths are gone, with no alias
left behind, so a service imports the new ones.

### What moved

- `core/events/`: `outbox`, `relay`, `delivery`, `event-versions`, `queue-names`, `backoff`, `inbox`,
  `projection`, `rebuild`, `backfill`, `snapshot` and `dead-letters`.
- `core/http/`: `serve`, `handle`, `principal`, `api-keys`, `rate-limit`, `paging`, `contract-access` and
  `webhooks`.
- `core/jobs/`: `job`, `scheduled`, `prune` and `clock`.
- `core/shared/`: `ports`, `unit-of-work`, `result`, `failure`, `ids` and `same-text`, and the logger as
  `core/shared/log/log`.
- `core/schemas/`: everything that was in `core/zod/`.
- `core/adapters/`: `d1/`, `memory/`, `postgres/` and `workers/`, each with the modules it had.

### Upgrading a service

Raise `@prez.services/service-kit` to 0.15.0, then run this once in the service:

```sh
pnpm exec service-kit rewrite-core-imports
```

It rewrites each `@prez.services/service-kit/core/<old>` path in the service to `.../core/<new>`, from
the table below. That covers imports, `vi.mock` and dynamic `import()` calls, `declare module` blocks,
the `dist/core/...` files a Drizzle config names, and the same paths in JSON and Markdown. It reads
the `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.json`, `.jsonc`, `.md` and `.mdx` files under
the service root, and skips `node_modules`, `dist`, `.git`, `.wrangler`, `coverage` and `.stryker-tmp`. It prints
each file it changed, and a second run changes nothing. In a file that names the package, a string
that is just `core/<old>`, such as `"core/clock"` in a test that names kit modules by id, is rewritten
too. A path under `core/` that is no module of the kit, before or after the move, is left as it is and
listed with its file and line, which is how a Markdown mention of a folder such as `core/zod/` shows
up. `service-kit rewrite-core-imports <folder>` rewrites one folder, and `--check` changes nothing
and ends with 1 when a file would change.

Then run the service's formatter, which sorts the imports again because the new paths sort
differently (`pnpm exec biome check --write` for a service that uses Biome), and then its own checks.
A service that skips the command sees `Cannot find module` for each old path.

### Old path to new path

Each path below is under `@prez.services/service-kit/`.

| Old path | New path |
| --- | --- |
| `core/outbox` | `core/events/outbox` |
| `core/relay` | `core/events/relay` |
| `core/delivery` | `core/events/delivery` |
| `core/event-versions` | `core/events/event-versions` |
| `core/queue-names` | `core/events/queue-names` |
| `core/backoff` | `core/events/backoff` |
| `core/inbox` | `core/events/inbox` |
| `core/projection` | `core/events/projection` |
| `core/rebuild` | `core/events/rebuild` |
| `core/backfill` | `core/events/backfill` |
| `core/snapshot` | `core/events/snapshot` |
| `core/dead-letters` | `core/events/dead-letters` |
| `core/serve` | `core/http/serve` |
| `core/handle` | `core/http/handle` |
| `core/principal` | `core/http/principal` |
| `core/api-keys` | `core/http/api-keys` |
| `core/rate-limit` | `core/http/rate-limit` |
| `core/paging` | `core/http/paging` |
| `core/contract-access` | `core/http/contract-access` |
| `core/webhooks` | `core/http/webhooks` |
| `core/job` | `core/jobs/job` |
| `core/scheduled` | `core/jobs/scheduled` |
| `core/prune` | `core/jobs/prune` |
| `core/clock` | `core/jobs/clock` |
| `core/ports` | `core/shared/ports` |
| `core/unit-of-work` | `core/shared/unit-of-work` |
| `core/result` | `core/shared/result` |
| `core/failure` | `core/shared/failure` |
| `core/ids` | `core/shared/ids` |
| `core/same-text` | `core/shared/same-text` |
| `core/log/log` | `core/shared/log/log` |
| `core/zod/brands` | `core/schemas/brands` |
| `core/zod/claim-row` | `core/schemas/claim-row` |
| `core/zod/contract` | `core/schemas/contract` |
| `core/zod/delivery-row` | `core/schemas/delivery-row` |
| `core/zod/events-schema` | `core/schemas/events-schema` |
| `core/zod/feature` | `core/schemas/feature` |
| `core/zod/feed-head` | `core/schemas/feed-head` |
| `core/zod/feed-page` | `core/schemas/feed-page` |
| `core/zod/health` | `core/schemas/health` |
| `core/zod/job` | `core/schemas/job` |
| `core/zod/json-schema` | `core/schemas/json-schema` |
| `core/zod/openapi` | `core/schemas/openapi` |
| `core/zod/projection` | `core/schemas/projection` |
| `core/zod/route` | `core/schemas/route` |
| `core/zod/rows` | `core/schemas/rows` |
| `core/zod/snapshot` | `core/schemas/snapshot` |
| `core/zod/stored-api-key` | `core/schemas/stored-api-key` |
| `core/zod/stored-event` | `core/schemas/stored-event` |
| `core/zod/subscriptions` | `core/schemas/subscriptions` |
| `core/d1/api-keys` | `core/adapters/d1/api-keys` |
| `core/d1/database` | `core/adapters/d1/database` |
| `core/d1/dead-letters` | `core/adapters/d1/dead-letters` |
| `core/d1/inbox` | `core/adapters/d1/inbox` |
| `core/d1/outbox` | `core/adapters/d1/outbox` |
| `core/d1/schema.pg` | `core/adapters/d1/schema.pg` |
| `core/d1/schema` | `core/adapters/d1/schema` |
| `core/d1/session` | `core/adapters/d1/session` |
| `core/d1/timeout` | `core/adapters/d1/timeout` |
| `core/d1/unit-of-work` | `core/adapters/d1/unit-of-work` |
| `core/d1/webhook-log` | `core/adapters/d1/webhook-log` |
| `core/postgres/database` | `core/adapters/postgres/database` |
| `core/postgres/unit-of-work` | `core/adapters/postgres/unit-of-work` |
| `core/memory/api-keys` | `core/adapters/memory/api-keys` |
| `core/memory/clock` | `core/adapters/memory/clock` |
| `core/memory/dead-letters` | `core/adapters/memory/dead-letters` |
| `core/memory/inbox` | `core/adapters/memory/inbox` |
| `core/memory/outbox` | `core/adapters/memory/outbox` |
| `core/memory/queue` | `core/adapters/memory/queue` |
| `core/memory/rate-limit` | `core/adapters/memory/rate-limit` |
| `core/memory/unit-of-work` | `core/adapters/memory/unit-of-work` |
| `core/memory/webhook-log` | `core/adapters/memory/webhook-log` |
| `core/workers/dead-letter-consumer` | `core/adapters/workers/dead-letter-consumer` |
| `core/workers/feed-reader` | `core/adapters/workers/feed-reader` |
| `core/workers/queue-consumer` | `core/adapters/workers/queue-consumer` |
| `core/workers/queue-publisher` | `core/adapters/workers/queue-publisher` |
| `core/workers/queue-router` | `core/adapters/workers/queue-router` |
| `core/workers/queue` | `core/adapters/workers/queue` |
| `core/workers/rate-limit` | `core/adapters/workers/rate-limit` |
| `core/workers/snapshot-reader` | `core/adapters/workers/snapshot-reader` |

## 0.14.1

0.14.0 was meant to remove only what reads another service. It also removed commands that work on
the service's own repository and its own Cloudflare account, by mistake. This release restores
them. A service skips 0.14.0 and goes from 0.13.0 to 0.14.1.

### Restored

Each is back as it was in 0.13.0, with the same options, output, exit codes and package paths:

- `service-kit bootstrap`, `service-kit migrate`, `service-kit check-queues`,
  `service-kit secrets-check`, `service-kit refuse-unbootstrapped` and
  `service-kit smoke-deployment`, with their `--help` text and their README rows.
- The package paths `@prez.services/service-kit/lib/bootstrap-steps`,
  `@prez.services/service-kit/lib/permission-denied`,
  `@prez.services/service-kit/lib/secrets-manifest`,
  `@prez.services/service-kit/lib/worker-ids` (with `readWorkerConfig`),
  `@prez.services/service-kit/lib/workers-paid-required` and
  `@prez.services/service-kit/lib/wrangler-port`, and the modules behind the commands:
  `lib/cloudflare-api`, `lib/curl` and `lib/service-files`.

None of them reads a registry, another repository or another service, and none needs
`REGISTRY_TOKEN`, `REGISTRY_FILE` or a `CONTRACT_READ_KEY` repository secret. `CONTRACT_READ_KEY`
as a Worker secret, the key of the service's own `GET /contract`, is a manual secret of
`secrets.json` like any other, and `secrets-check` holds it to the README and `wrangler.jsonc`.

### Still removed

These stay removed, as 0.14.0 removed them:

- `service-kit contracts check` and `service-kit contracts live`.
- `service-kit bindings check` and `service-kit bindings generate`.
- `service-kit rotate-contract-key`.
- The `registry` field of `kit.config.ts`, the `RegistryConfig` type, and the `REGISTRY_TOKEN` and
  `REGISTRY_FILE` environment variables.
- The package paths `@prez.services/service-kit/gates/contracts`,
  `@prez.services/service-kit/ops/bindings` and `@prez.services/service-kit/lib/binding-drift`.
- The `ContractGates` TLA+ model in `formal/`.

`service-kit contract generate` and `service-kit contract check` run as before: `contract check`
still classifies each change to a published event version and still holds each type to the
two-version window.

### Upgrading a service

- Go from 0.13.0 to 0.14.1. Skip 0.14.0.
- Drop `registry` from `kit.config.ts`. The config load does not read it, and `satisfies KitConfig`
  reports it as an unknown property.
- Stop calling `contracts`, `bindings` and `rotate-contract-key`: remove the Makefile targets
  `contracts-check`, `contracts-live`, `rotate-contract-key`, `bindings` and `bindings-check`, and
  every script, hook or workflow step that runs one of them. Stop setting `REGISTRY_TOKEN` and
  `REGISTRY_FILE`.
- A service that already moved to 0.14.0 and replaced `bootstrap`, `migrate`, `check-queues`,
  `secrets-check`, `refuse-unbootstrapped` or `smoke-deployment` with its own script can keep the
  script or go back to the command.

## 0.14.0

Skip this version: it removed commands that work on the service's own repository and Cloudflare
account, which 0.14.1 restores. The list below says what 0.14.0 removed, and 0.14.1 says which of
those stay removed.

The kit is the outer layer of the hexagon: the runtime under `src/core/` and the code-quality gates
that run on the service's own source. It is its own package and has nothing to do with the outside
world. No command reads another repository, another service's checkout, a registry of services or
another service's live endpoint, and none writes to any of them. No command provisions, migrates or
deploys a service, and none calls the Cloudflare API.

### Removed

Each of these is a breaking change. A service drops or replaces each one as the list says.

Commands that read or wrote other services:

- `service-kit contracts check` and `service-kit contracts live`. They read the registry and the
  contracts of other services, and `live` called their endpoints. Drop them. `service-kit contract
  generate` and `service-kit contract check` stay: they build and check the service's own contract.
- `service-kit bindings check` and `service-kit bindings generate`. They derived the producer
  bindings and `subscriptions.json` from the registry. Keep `wrangler.jsonc` and
  `subscriptions.json` by hand, or generate them with the service's own tooling.
- `service-kit rotate-contract-key`. It wrote a new `CONTRACT_READ_KEY` to every registered service
  and to their repositories. Rotate the service's own `CONTRACT_READ_KEY` Worker secret with the
  service's own tooling. The `/contract` route, `core/contract-access` and the `CONTRACT_READ_KEY`
  secret are unchanged.

Commands that set up, check or deploy a service against a Cloudflare account:

- `service-kit bootstrap`. It created the D1 database, the queues, the ids and the generated secrets.
  Replace it with the service's own provisioning script or with `wrangler` called directly.
- `service-kit check-queues`. It checked that the queue of each subscriber exists in the account.
  Replace it with a check in the service's own deploy tooling.
- `service-kit migrate`, with and without `--remote`. It applied `migrations/d1` to the database.
  Replace it with `wrangler d1 migrations apply DB --local` or `--remote`. `service-kit smoke`
  still applies the migrations to a scratch local database before it runs.
- `service-kit smoke-deployment`. It called `GET /health` on a Worker a deploy had just published.
  Replace it with a `curl` of that route in the deploy step.
- `service-kit refuse-unbootstrapped`. It failed when `wrangler.jsonc` still held the template's
  placeholder ids. Replace it with a check in the service's own deploy tooling.
- `service-kit secrets-check`. It compared the secrets the Worker reads with `secrets.json`,
  `wrangler.jsonc` and the README. Drop it, or replace it with the service's own check.

Configuration, paths and models:

- The `registry` field of `kit.config.ts` (`registry.repository` and `registry.owner`), the
  `RegistryConfig` type, and the `REGISTRY_TOKEN` and `REGISTRY_FILE` environment variables. The
  config load no longer reads the field. A `kit.config.ts` that still has it is not refused at run
  time, and `satisfies KitConfig` now reports it as an unknown property.
- The package paths `@prez.services/service-kit/gates/contracts`,
  `@prez.services/service-kit/ops/bindings`, `@prez.services/service-kit/lib/binding-drift`,
  `@prez.services/service-kit/lib/bootstrap-steps`, `@prez.services/service-kit/lib/permission-denied`,
  `@prez.services/service-kit/lib/secrets-manifest`, `@prez.services/service-kit/lib/worker-ids`,
  `@prez.services/service-kit/lib/workers-paid-required` and
  `@prez.services/service-kit/lib/wrangler-port`, with the modules behind them.
- The `ContractGates` TLA+ model in `formal/`, which modelled only the removed contract gates.

### What a service drops

- The Makefile targets `contracts-check`, `contracts-live`, `rotate-contract-key`, `bindings`,
  `bindings-check`, `bootstrap`, `check-queues`, `migrate`, `smoke-deployment`,
  `refuse-unbootstrapped` and `secrets-check`, and any script, hook or workflow step that runs one
  of the removed commands.
- The `registry` field of `kit.config.ts`, and `REGISTRY_TOKEN` or `REGISTRY_FILE` wherever the
  service sets them.
- Any import of a removed package path.

### Kept

- Everything under `src/core/`, including the `/contract` route support and `CONTRACT_READ_KEY`.
- `boundaries`, `contract` (`generate` and `check`), `check-fixtures`, `db-drift`, `migration-gate`,
  `portable-sql`, `schema-parity`, `mutation`, `smoke`, `admin` and `serve-memory`.
- `admin` still runs `wrangler d1 execute`, against the local database by default and against the
  service's own remote database when passed `--remote`.

## 0.13.0

### Added

- `smoke.answers` in `kit.config.ts`: the status a route answers to the smoke's empty call, by route
  name and caller (`public` or `internal`). `service-kit smoke` expects it in place of the default,
  for the public caller and for the internal caller alike, and fails with the route, the caller and
  both statuses when the route answers another status. A service that states nothing gets the
  expectations of 0.12.1: a public caller gets 404 from an internal route, 401 from a route with
  `auth`, a `signature` or the `contract` route, and 200 from any other, and an internal caller gets 200.
- The config load refuses an answer for a route that `contract/api.ts` does not have, a status that
  is not an HTTP status, and an `internal` answer for a route that is not internal. The message
  names the route.
- A `cloudflare-email` technology folder: `boundaries` accepts `src/adapters/cloudflare-email/` as a
  driven adapter. Its files may import the ports, the domain and the kit's core modules, and no
  package.

### Changed

- When a service states a status other than 200 for an internal caller, the smoke reads the body of
  that answer with the schema the route declares for that status, and reads none when the route
  declares none. A stated 200 is read as before.
