/**
 * Cloudflare refused the call because the API token lacks a permission. Or the call was not made
 * because there is no token to send, which `reason` says: what is missing, as the operator would
 * set it right.
 */
export class PermissionDenied extends Error {
  public readonly reason: string | undefined;

  public constructor(reason?: string) {
    super(reason ?? "The API token lacks a permission.");
    this.name = "PermissionDenied";
    this.reason = reason;
  }
}
