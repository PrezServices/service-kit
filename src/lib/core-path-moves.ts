/**
 * Where each module of the kit's `core/` went in 0.15.0. A key is the old module id, the path after
 * `@prez.services/service-kit/core/`, and its value is the new one. The map is closed: it names every
 * module 0.14.1 shipped under `core/`, so a path it does not name was never a module of 0.14.1. A
 * module written since has no old path and no entry.
 * `service-kit rewrite-core-imports` rewrites a service's imports from it, and the tests read it to
 * prove the move: each new id is a file of `src/core/`, no new id is also an old one, and the
 * CHANGELOG table lists each pair.
 */
export const coreModuleMoves: Readonly<Record<string, string>> = {
  // events
  outbox: "events/outbox",
  relay: "events/relay",
  delivery: "events/delivery",
  "event-versions": "events/event-versions",
  "queue-names": "events/queue-names",
  backoff: "events/backoff",
  inbox: "events/inbox",
  projection: "events/projection",
  rebuild: "events/rebuild",
  backfill: "events/backfill",
  snapshot: "events/snapshot",
  "dead-letters": "events/dead-letters",
  // http
  serve: "http/serve",
  handle: "http/handle",
  principal: "http/principal",
  "api-keys": "http/api-keys",
  "rate-limit": "http/rate-limit",
  paging: "http/paging",
  "contract-access": "http/contract-access",
  webhooks: "http/webhooks",
  // jobs
  job: "jobs/job",
  scheduled: "jobs/scheduled",
  prune: "jobs/prune",
  clock: "jobs/clock",
  // shared
  ports: "shared/ports",
  "unit-of-work": "shared/unit-of-work",
  result: "shared/result",
  failure: "shared/failure",
  ids: "shared/ids",
  "same-text": "shared/same-text",
  // shared/log
  "log/log": "shared/log/log",
  // schemas
  "zod/brands": "schemas/brands",
  "zod/claim-row": "schemas/claim-row",
  "zod/contract": "schemas/contract",
  "zod/delivery-row": "schemas/delivery-row",
  "zod/events-schema": "schemas/events-schema",
  "zod/feature": "schemas/feature",
  "zod/feed-head": "schemas/feed-head",
  "zod/feed-page": "schemas/feed-page",
  "zod/health": "schemas/health",
  "zod/job": "schemas/job",
  "zod/json-schema": "schemas/json-schema",
  "zod/openapi": "schemas/openapi",
  "zod/projection": "schemas/projection",
  "zod/route": "schemas/route",
  "zod/rows": "schemas/rows",
  "zod/snapshot": "schemas/snapshot",
  "zod/stored-api-key": "schemas/stored-api-key",
  "zod/stored-event": "schemas/stored-event",
  "zod/subscriptions": "schemas/subscriptions",
  // adapters/d1
  "d1/api-keys": "adapters/d1/api-keys",
  "d1/database": "adapters/d1/database",
  "d1/dead-letters": "adapters/d1/dead-letters",
  "d1/inbox": "adapters/d1/inbox",
  "d1/outbox": "adapters/d1/outbox",
  "d1/schema.pg": "adapters/d1/schema.pg",
  "d1/schema": "adapters/d1/schema",
  "d1/session": "adapters/d1/session",
  "d1/timeout": "adapters/d1/timeout",
  "d1/unit-of-work": "adapters/d1/unit-of-work",
  "d1/webhook-log": "adapters/d1/webhook-log",
  // adapters/postgres
  "postgres/database": "adapters/postgres/database",
  "postgres/unit-of-work": "adapters/postgres/unit-of-work",
  // adapters/memory
  "memory/api-keys": "adapters/memory/api-keys",
  "memory/clock": "adapters/memory/clock",
  "memory/dead-letters": "adapters/memory/dead-letters",
  "memory/inbox": "adapters/memory/inbox",
  "memory/outbox": "adapters/memory/outbox",
  "memory/queue": "adapters/memory/queue",
  "memory/rate-limit": "adapters/memory/rate-limit",
  "memory/unit-of-work": "adapters/memory/unit-of-work",
  "memory/webhook-log": "adapters/memory/webhook-log",
  // adapters/workers
  "workers/dead-letter-consumer": "adapters/workers/dead-letter-consumer",
  "workers/feed-reader": "adapters/workers/feed-reader",
  "workers/queue-consumer": "adapters/workers/queue-consumer",
  "workers/queue-publisher": "adapters/workers/queue-publisher",
  "workers/queue-router": "adapters/workers/queue-router",
  "workers/queue": "adapters/workers/queue",
  "workers/rate-limit": "adapters/workers/rate-limit",
  "workers/snapshot-reader": "adapters/workers/snapshot-reader",
};
