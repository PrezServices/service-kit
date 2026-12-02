interface Entry {
  fetch(request: Request): Promise<Response>;
}

interface CallerEnv {
  readonly INTERNAL: Entry;
  readonly PUBLIC: Entry;
}

/**
 * Stands in for another Worker of the account, so the smoke can reach the routes only an internal
 * caller may call. `/internal/<path>` goes to the service over a service binding to its `Internal`
 * entrypoint, and `/public/<path>` to its public entry. The service sees `/<path>` either way.
 */
export default {
  fetch: (request: Request, env: CallerEnv): Promise<Response> | Response => {
    const url = new URL(request.url);
    const [, entry, ...rest] = url.pathname.split("/");
    const target =
      entry === "internal" ? env.INTERNAL : entry === "public" ? env.PUBLIC : undefined;
    if (target === undefined) {
      return new Response("Use /internal/<path> or /public/<path>.", { status: 404 });
    }
    url.pathname = `/${rest.join("/")}`;
    return target.fetch(new Request(url, request));
  },
};
