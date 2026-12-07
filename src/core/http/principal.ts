import type { Ulid } from "../schemas/brands.ts";

/** A caller that came in over HTTP. It has to show an API key, and the network says where it is. */
export interface PublicPrincipal {
  readonly kind: "public";
  /** The `CF-Connecting-IP` header, or `unknown` when the request carries none. */
  readonly ip: string;
}

/**
 * Another Worker that called through the `Internal` entrypoint. Only a Worker of this account that
 * declares the service binding can reach it, so it needs no API key.
 */
export interface InternalPrincipal {
  readonly kind: "internal";
  /** `props.caller` of the service binding, or `internal` when the binding passes none. */
  readonly caller: string;
  /** The `X-End-User` header the caller forwards for the person it acts for. */
  readonly endUser: string | undefined;
}

/**
 * Who sent a request, made once at the entry that received it and handed down, so no feature
 * reads a header to find out. Only an entry that cannot be reached from outside builds an internal one.
 */
export type Principal = PublicPrincipal | InternalPrincipal;

export interface InternalProps {
  readonly caller?: string | undefined;
}

const clientIpHeader = "cf-connecting-ip";
const endUserHeader = "x-end-user";
const unknownIp = "unknown";
const unnamedCaller = "internal";

const present = (value: string | null | undefined): string | undefined =>
  value === null || value === undefined || value === "" ? undefined : value;

/** Reads `CF-Connecting-IP` and nothing else. `X-End-User` is never read, because anyone can send it. */
export const publicPrincipal = (headers: Headers): PublicPrincipal => ({
  kind: "public",
  ip: present(headers.get(clientIpHeader)) ?? unknownIp,
});

export const internalPrincipal = (headers: Headers, props?: InternalProps): InternalPrincipal => ({
  kind: "internal",
  caller: present(props?.caller) ?? unnamedCaller,
  endUser: present(headers.get(endUserHeader)),
});

/**
 * What an idempotency key is kept under. A caller that showed an API key is told apart by the key,
 * so two keys that send the same idempotency key do not share it. A public caller with no key is
 * told apart by its address, and an internal one by the Worker and the end user it acts for.
 */
export const claimSource = (principal: Principal, apiKeyId?: Ulid): string => {
  if (principal.kind === "internal") {
    return `internal:${JSON.stringify([principal.caller, principal.endUser ?? null])}`;
  }
  return apiKeyId === undefined ? `ip:${principal.ip}` : `api:${apiKeyId}`;
};

/** Whether a route that needs an API key asks this principal for one. */
export const needsApiKey = (principal: Principal): boolean => principal.kind === "public";

/**
 * The key a rate limit counts this principal under. A public caller is counted by its address. An
 * internal caller is counted by the end user it acts for, so one busy person cannot use up the
 * limit of every other person that caller serves, and by the caller itself when it names none.
 */
export const rateLimitKey = (principal: Principal): string => {
  if (principal.kind === "public") {
    return principal.ip;
  }
  return principal.endUser ?? principal.caller;
};
