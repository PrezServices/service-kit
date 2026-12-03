import type { ApiKeys } from "./api-keys.ts";
import type { Clock } from "./clock.ts";
import type { Ids } from "./ids.ts";
import type { EventFeed } from "./outbox.ts";

/**
 * Every port a feature can reach. A context adds its own by augmenting this interface from its
 * `ports/` folder, so the kit does not name the contexts.
 */
export interface Ports {
  readonly clock: Clock;
  readonly ids: Ids;
  readonly apiKeys: ApiKeys;
  /** The feed a subscriber reads. A service wired without outgoing events has none. */
  readonly events?: EventFeed;
}

/**
 * The service's use cases, each already holding the adapters it needs. The kit names none: a
 * service fills this in from `src/runtime/`, where it wires them.
 */
// biome-ignore lint/suspicious/noEmptyInterface: a service adds its use cases by augmenting it.
export interface UseCases {}

/** What a handler is handed: the wired use cases, and the ports no use case covers. */
export interface Wired {
  readonly useCases: UseCases;
  readonly ports: Ports;
}
