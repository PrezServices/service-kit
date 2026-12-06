# Changelog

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
