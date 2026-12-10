import {
  type EffectSender,
  effectBodyText,
  effectSendTimeoutMs,
  idempotencyKey,
} from "../../events/effects.ts";

/** The request the sender makes: a POST of the effect's JSON, with the key in `Idempotency-Key`. */
export interface EffectRequest {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** Aborts when the send has taken `effectSendTimeoutMs`. */
  readonly signal: AbortSignal;
}

/** What the sender reads of an answer: its status. A `Response` is one. */
export interface EffectResponse {
  readonly status: number;
}

/** The part of a service binding (`Fetcher`), or of `fetch`, the sender uses. */
export interface EffectBinding {
  fetch(url: string, init: EffectRequest): Promise<EffectResponse>;
}

/**
 * Where an effect goes. With a `binding`, the request goes to that service binding and `url` is
 * only the address the target reads, so it may be any `https://` URL. Without one, `url` is fetched
 * over the network.
 */
export interface EffectTarget {
  readonly url: string;
  readonly binding?: EffectBinding;
}

export interface EffectSenderOptions {
  /** How a target without a binding is fetched. It defaults to `fetch`. */
  readonly fetch?: EffectBinding["fetch"];
  /** The signal that aborts a send after the milliseconds it is given. It defaults to `AbortSignal.timeout`. */
  readonly timeout?: (milliseconds: number) => AbortSignal;
}

/**
 * The effect sender over HTTP. `targets` maps the names the subscriber's drafts use to where each
 * goes. It POSTs the body as JSON with the effect's key as `Idempotency-Key`, so a target that
 * acts once for each key acts once however often the same effect is sent. A send is `sent` when
 * the answer is a 2xx, and `failed` for any other status, for a request that throws, for one that
 * takes more than `effectSendTimeoutMs`, for a body with no JSON form, and for a name that is not
 * in `targets`.
 */
export const createHttpEffectSender =
  (
    targets: Readonly<Record<string, EffectTarget>>,
    {
      fetch: outside = fetch,
      timeout = (milliseconds) => AbortSignal.timeout(milliseconds),
    }: EffectSenderOptions = {},
  ): EffectSender =>
  async (name, key, body) => {
    const target = Object.hasOwn(targets, name) ? targets[name] : undefined;
    if (target === undefined) {
      return "failed";
    }
    try {
      const request: EffectRequest = {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": idempotencyKey(key) },
        body: effectBodyText(body),
        signal: timeout(effectSendTimeoutMs),
      };
      const { status } = await (target.binding === undefined
        ? outside(target.url, request)
        : target.binding.fetch(target.url, request));
      return status >= 200 && status < 300 ? "sent" : "failed";
    } catch {
      return "failed";
    }
  };

/** A target in memory, which a test hands to the sender as a binding and then asks what it did. */
export interface MemoryEffectTarget {
  readonly binding: EffectBinding;
  /** The `Idempotency-Key` of every request that reached it, in order, a key once for each time it was sent. */
  received(): readonly string[];
  /** The keys it acted on, each once, in the order it first received them. */
  acted(): readonly string[];
  /** While it is down, a request fails as it does when nothing answers, and does not reach it. */
  setDown(down: boolean): void;
  /**
   * The next request that reaches it is acted on, as any other is, and then fails as it does when
   * the answer is lost on the way back.
   */
  loseNextAnswer(): void;
}

/**
 * A target that acts once for each `Idempotency-Key` it is sent: a request with a key it has acted
 * on is answered 200 and acts on nothing. A request with no key is answered 400.
 */
export const createMemoryEffectTarget = (): MemoryEffectTarget => {
  const received: string[] = [];
  let down = false;
  let losing = false;
  return {
    binding: {
      fetch: (_url, init) => {
        if (down) {
          return Promise.reject(new TypeError("fetch failed"));
        }
        const key = new Headers(init.headers).get("idempotency-key");
        if (key === null) {
          return Promise.resolve({ status: 400 });
        }
        received.push(key);
        if (losing) {
          losing = false;
          return Promise.reject(new TypeError("fetch failed"));
        }
        return Promise.resolve({ status: 200 });
      },
    },
    received: () => [...received],
    acted: () => [...new Set(received)],
    setDown: (value) => {
      down = value;
    },
    loseNextAnswer: () => {
      losing = true;
    },
  };
};
