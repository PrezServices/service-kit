# Changelog

## 0.14.0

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
