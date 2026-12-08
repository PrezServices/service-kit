import { describe, expect, it, vi } from "vitest";
import {
  createHttpEffectSender,
  createMemoryEffectTarget,
  type EffectBinding,
  type EffectRequest,
} from "../../src/core/adapters/workers/effect-sender.ts";
import { type EffectKey, effectSendTimeoutMs } from "../../src/core/events/effects.ts";

const key: EffectKey = {
  source: "alpha",
  eventId: "01JE0000000000000000000001",
  effect: "welcome",
};

const url = "https://mail.example/send";

/** A binding that answers each request with `status`, and keeps the requests it was given. */
const answering = (status: number) => {
  const seen: { url: string; init: EffectRequest }[] = [];
  const binding: EffectBinding = {
    fetch: (to, init) => {
      seen.push({ url: to, init });
      return Promise.resolve({ status });
    },
  };
  return { binding, seen };
};

describe("the HTTP effect sender", () => {
  it("posts the body as JSON to the url of the target, with the key as Idempotency-Key", async () => {
    const { binding, seen } = answering(200);
    const send = createHttpEffectSender({ mail: { url, binding } });

    await send("mail", key, { to: "ana@example.com", n: 1 });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(url);
    expect(seen[0]?.init.method).toBe("POST");
    expect(seen[0]?.init.body).toBe('{"to":"ana@example.com","n":1}');
    expect(seen[0]?.init.headers).toEqual({
      "content-type": "application/json",
      "Idempotency-Key": "alpha:01JE0000000000000000000001:welcome",
    });
  });

  it("sends the same key on every send of one effect, and another for another effect", async () => {
    const { binding, seen } = answering(200);
    const send = createHttpEffectSender({ mail: { url, binding } });

    await send("mail", key, {});
    await send("mail", key, {});
    await send("mail", { ...key, effect: "log" }, {});

    const keys = seen.map((request) => request.init.headers["Idempotency-Key"]);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("sends a body that is not an object as the JSON of it", async () => {
    const { binding, seen } = answering(200);
    const send = createHttpEffectSender({ mail: { url, binding } });

    await send("mail", key, "hello");
    await send("mail", key, null);
    await send("mail", key, [1, 2]);

    expect(seen.map((request) => request.init.body)).toEqual(['"hello"', "null", "[1,2]"]);
  });

  it.each([
    [199, "failed"],
    [200, "sent"],
    [201, "sent"],
    [204, "sent"],
    [299, "sent"],
    [300, "failed"],
    [301, "failed"],
    [400, "failed"],
    [404, "failed"],
    [429, "failed"],
    [500, "failed"],
    [503, "failed"],
  ] as const)("answers %i as %s", async (status, answer) => {
    const { binding } = answering(status);
    const send = createHttpEffectSender({ mail: { url, binding } });

    expect(await send("mail", key, {})).toBe(answer);
  });

  it("answers failed when the request throws", async () => {
    const binding: EffectBinding = { fetch: () => Promise.reject(new TypeError("fetch failed")) };
    const send = createHttpEffectSender({ mail: { url, binding } });

    expect(await send("mail", key, {})).toBe("failed");
  });

  it("answers failed when the binding throws before it returns a promise", async () => {
    const binding: EffectBinding = {
      fetch: () => {
        throw new Error("binding is gone");
      },
    };
    const send = createHttpEffectSender({ mail: { url, binding } });

    expect(await send("mail", key, {})).toBe("failed");
  });

  it("answers failed for a body that cannot be turned into JSON, and sends nothing", async () => {
    const { binding, seen } = answering(200);
    const send = createHttpEffectSender({ mail: { url, binding } });
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;

    expect(await send("mail", key, cycle)).toBe("failed");
    expect(seen).toEqual([]);
  });

  it.each(["other", "toString", "__proto__", "constructor", ""])(
    "answers failed for the name %j, which is not a target, and sends nothing, with no timer started",
    async (name) => {
      const { binding, seen } = answering(200);
      const outside = vi.fn(() => Promise.resolve({ status: 200 }));
      const timeout = vi.fn(() => new AbortController().signal);
      const send = createHttpEffectSender({ mail: { url, binding } }, { fetch: outside, timeout });

      expect(await send(name, key, {})).toBe("failed");
      expect(seen).toEqual([]);
      expect(outside).not.toHaveBeenCalled();
      expect(timeout).not.toHaveBeenCalled();
    },
  );

  it("sends through the binding of a target that has one, and never over the network", async () => {
    const { binding, seen } = answering(200);
    const outside = vi.fn(() => Promise.resolve({ status: 200 }));
    const send = createHttpEffectSender({ mail: { url, binding } }, { fetch: outside });

    expect(await send("mail", key, {})).toBe("sent");
    expect(seen).toHaveLength(1);
    expect(outside).not.toHaveBeenCalled();
  });

  it("fetches the url of a target with no binding, with the same request", async () => {
    const seen: { url: string; init: EffectRequest }[] = [];
    const outside = (to: string, init: EffectRequest) => {
      seen.push({ url: to, init });
      return Promise.resolve({ status: 202 });
    };
    const send = createHttpEffectSender({ mail: { url } }, { fetch: outside });

    expect(await send("mail", key, { n: 1 })).toBe("sent");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(url);
    expect(seen[0]?.init.method).toBe("POST");
    expect(seen[0]?.init.body).toBe('{"n":1}');
    expect(seen[0]?.init.headers["Idempotency-Key"]).toBe(
      "alpha:01JE0000000000000000000001:welcome",
    );
  });

  it("keeps each target to its own binding and url", async () => {
    const mail = answering(200);
    const audit = answering(500);
    const send = createHttpEffectSender({
      mail: { url: "https://mail.example/", binding: mail.binding },
      audit: { url: "https://audit.example/", binding: audit.binding },
    });

    expect(await send("audit", key, {})).toBe("failed");
    expect(await send("mail", key, {})).toBe("sent");

    expect(mail.seen.map((request) => request.url)).toEqual(["https://mail.example/"]);
    expect(audit.seen.map((request) => request.url)).toEqual(["https://audit.example/"]);
  });

  describe("the timeout", () => {
    it("aborts a send after effectSendTimeoutMs, which is ten seconds", async () => {
      const asked: number[] = [];
      const controller = new AbortController();
      const { binding, seen } = answering(200);
      const send = createHttpEffectSender(
        { mail: { url, binding } },
        {
          timeout: (milliseconds) => {
            asked.push(milliseconds);
            return controller.signal;
          },
        },
      );

      await send("mail", key, {});

      expect(effectSendTimeoutMs).toBe(10_000);
      expect(asked).toEqual([10_000]);
      expect(seen[0]?.init.signal).toBe(controller.signal);
    });

    it("answers failed when the signal aborts a request that never answers", async () => {
      const controller = new AbortController();
      const binding: EffectBinding = {
        fetch: (_to, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => {
              reject(new DOMException("The operation timed out.", "TimeoutError"));
            });
          }),
      };
      const send = createHttpEffectSender(
        { mail: { url, binding } },
        { timeout: () => controller.signal },
      );

      const sending = send("mail", key, {});
      controller.abort();

      expect(await sending).toBe("failed");
    });

    it("starts the clock of each send when the send starts", async () => {
      const signals: AbortSignal[] = [];
      const { binding } = answering(200);
      const send = createHttpEffectSender(
        { mail: { url, binding } },
        {
          timeout: () => {
            const signal = new AbortController().signal;
            signals.push(signal);
            return signal;
          },
        },
      );

      await send("mail", key, {});
      await send("mail", key, {});

      expect(signals).toHaveLength(2);
      expect(signals[0]).not.toBe(signals[1]);
    });

    it("gives a real signal that is still open when the platform times it", async () => {
      const seen: AbortSignal[] = [];
      const binding: EffectBinding = {
        fetch: (_to, init) => {
          seen.push(init.signal);
          return Promise.resolve({ status: 200 });
        },
      };
      const send = createHttpEffectSender({ mail: { url, binding } });

      await send("mail", key, {});

      expect(seen[0]).toBeInstanceOf(AbortSignal);
      expect(seen[0]?.aborted).toBe(false);
    });
  });

  it("fetches with the global fetch when it is given none", async () => {
    const outside = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    vi.stubGlobal("fetch", outside);
    try {
      const send = createHttpEffectSender({ mail: { url } });

      expect(await send("mail", key, { n: 1 })).toBe("sent");
      expect(outside).toHaveBeenCalledTimes(1);
      expect(outside).toHaveBeenCalledWith(url, expect.objectContaining({ method: "POST" }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

const sendTo = (target: ReturnType<typeof createMemoryEffectTarget>) =>
  createHttpEffectSender({ mail: { url, binding: target.binding } });

describe("the memory effect target", () => {
  it("acts once for each key, however often it is sent", async () => {
    const target = createMemoryEffectTarget();
    const send = sendTo(target);

    expect(await send("mail", key, {})).toBe("sent");
    expect(await send("mail", key, {})).toBe("sent");
    expect(await send("mail", { ...key, effect: "log" }, {})).toBe("sent");

    expect(target.acted()).toEqual([
      "alpha:01JE0000000000000000000001:welcome",
      "alpha:01JE0000000000000000000001:log",
    ]);
    expect(target.received()).toEqual([
      "alpha:01JE0000000000000000000001:welcome",
      "alpha:01JE0000000000000000000001:welcome",
      "alpha:01JE0000000000000000000001:log",
    ]);
  });

  it("answers 200 to a key it has acted on, and 400 to a request with no key", async () => {
    const target = createMemoryEffectTarget();

    expect(
      await target.binding.fetch(url, {
        method: "POST",
        headers: { "Idempotency-Key": "k" },
        body: "{}",
        signal: new AbortController().signal,
      }),
    ).toEqual({ status: 200 });
    expect(
      await target.binding.fetch(url, {
        method: "POST",
        headers: {},
        body: "{}",
        signal: new AbortController().signal,
      }),
    ).toEqual({ status: 400 });
    expect(target.acted()).toEqual(["k"]);
    expect(target.received()).toEqual(["k"]);
  });

  it("fails and acts on nothing while it is down, and acts again once it is back", async () => {
    const target = createMemoryEffectTarget();
    const send = sendTo(target);

    target.setDown(true);
    expect(await send("mail", key, {})).toBe("failed");
    expect(target.acted()).toEqual([]);
    expect(target.received()).toEqual([]);

    target.setDown(false);
    expect(await send("mail", key, {})).toBe("sent");
    expect(target.acted()).toEqual(["alpha:01JE0000000000000000000001:welcome"]);
  });

  it("acts on the next request and then fails it, when it is told to lose the answer", async () => {
    const target = createMemoryEffectTarget();
    const send = sendTo(target);

    target.loseNextAnswer();
    expect(await send("mail", key, {})).toBe("failed");
    expect(target.acted()).toEqual(["alpha:01JE0000000000000000000001:welcome"]);

    expect(await send("mail", key, {})).toBe("sent");
    expect(await send("mail", { ...key, effect: "log" }, {})).toBe("sent");
    expect(target.acted()).toHaveLength(2);
  });
});
