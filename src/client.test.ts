import { describe, it, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { EuromailClient, OutcomeUnknownError } from "./client.js";

const env = { EUROMAIL_API_KEY: "em_live_test", EUROMAIL_API_URL: "https://test.euromail.dev/" };

function mockFetch(response: Partial<Response> & { status?: number }) {
  const fn = mock.fn(async () => ({ ok: true, status: 200, ...response }));
  mock.method(globalThis, "fetch", fn);
  return fn;
}

function lastCall(fn: ReturnType<typeof mockFetch>): [string, RequestInit] {
  return fn.mock.calls[0].arguments as unknown as [string, RequestInit];
}

describe("EuromailClient", () => {
  afterEach(() => mock.restoreAll());

  it("calls nothing without a key, except to get one", async () => {
    const fn = mockFetch({ json: async () => ({}) });
    const client = new EuromailClient({});
    await assert.rejects(client.send({ method: "GET", path: "/account" }), /connect_account/);
    assert.equal(fn.mock.callCount(), 0);
    await client.send({ method: "POST", path: "/connect", withoutKey: true });
    assert.equal("Authorization" in (lastCall(fn)[1].headers as object), false);
  });

  it("prefers the user's own key to a saved one", async () => {
    const fn = mockFetch({ json: async () => ({}) });
    await new EuromailClient(env, "em_live_saved").send({ method: "GET", path: "/account" });
    assert.equal((lastCall(fn)[1].headers as Record<string, string>).Authorization, "Bearer em_live_test");
  });

  it("never sends the API key over plain http except to localhost", () => {
    assert.throws(
      () => new EuromailClient({ ...env, EUROMAIL_API_URL: "http://api.example.com" }),
      /must use https/
    );
    assert.doesNotThrow(
      () => new EuromailClient({ ...env, EUROMAIL_API_URL: "http://localhost:3000" })
    );
  });

  it("defaults to the production API", async () => {
    const fn = mockFetch({ json: async () => ({}) });
    await new EuromailClient({ EUROMAIL_API_KEY: "k" }).send({ method: "GET", path: "/account" });
    assert.equal(lastCall(fn)[0], "https://api.euromail.dev/v1/account");
  });

  it("authenticates with a Bearer header and builds the URL under /v1", async () => {
    const fn = mockFetch({ json: async () => ({ ok: 1 }) });
    const result = await new EuromailClient(env).send({
      method: "GET",
      path: "/emails",
      query: { page: 2, status: undefined, per_page: 5 },
    });
    const [url, init] = lastCall(fn);
    assert.deepEqual(result, { ok: 1 });
    assert.equal(url, "https://test.euromail.dev/v1/emails?page=2&per_page=5");
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer em_live_test");
  });

  it("sends the JSON body for writes", async () => {
    const fn = mockFetch({ json: async () => ({}) });
    const body = { from: "a@b.com", to: "c@d.com" };
    await new EuromailClient(env).send({ method: "POST", path: "/emails", body });
    const [, init] = lastCall(fn);
    assert.equal(init.method, "POST");
    assert.equal(init.body, JSON.stringify(body));
  });

  it("surfaces the API error message with its status", async () => {
    mockFetch({
      ok: false,
      status: 422,
      text: async () => JSON.stringify({ error: { code: "unprocessable", message: "domain is not verified" } }),
    });
    await assert.rejects(
      () => new EuromailClient(env).send({ method: "POST", path: "/emails", body: {} }),
      /API error 422: domain is not verified \(unprocessable\)/
    );
  });

  it("surfaces a refused idempotency key as a 409 error, without retrying", async () => {
    const fn = mockFetch({
      ok: false,
      status: 409,
      text: async () =>
        JSON.stringify({ error: { code: "conflict", message: "idempotency key was used for a different request" } }),
    });
    await assert.rejects(
      () =>
        new EuromailClient(env).send({
          method: "POST",
          path: "/agent-mailboxes/mb/messages/msg/reply",
          body: { text_body: "Thanks", idempotency_key: "k" },
        }),
      /API error 409: idempotency key was used for a different request \(conflict\)/
    );
    assert.equal(fn.mock.callCount(), 1);
  });

  it("returns no message for the 408 of an empty mailbox, and only for that", async () => {
    const poll = { method: "GET", path: "/agent-mailboxes/mb/messages/next", emptyOn408: true } as const;
    const answer = (code: string) =>
      mockFetch({ ok: false, status: 408, text: async () => JSON.stringify({ error: { code, message: "m" } }) });

    answer("NO_MESSAGE");
    assert.deepEqual(await new EuromailClient(env).send(poll), { data: null });
    mock.restoreAll();

    answer("OTHER");
    await assert.rejects(() => new EuromailClient(env).send(poll), /API error 408/);
    mock.restoreAll();

    mockFetch({ ok: false, status: 408, text: async () => "Request Timeout" });
    await assert.rejects(() => new EuromailClient(env).send(poll), /API error 408: Request Timeout/);
  });

  it("surfaces a non-JSON error body as is", async () => {
    mockFetch({ ok: false, status: 502, text: async () => "Bad gateway" });
    await assert.rejects(
      () => new EuromailClient(env).send({ method: "GET", path: "/account" }),
      /API error 502: Bad gateway/
    );
  });

  it("reports success for an empty 204 response", async () => {
    mockFetch({ status: 204 });
    const result = await new EuromailClient(env).send({ method: "DELETE", path: "/templates/x" });
    assert.deepEqual(result, { success: true });
  });

  it("returns the raw body for text responses", async () => {
    mockFetch({ text: async () => "date,sent\n2026-10-01,3\n" });
    const result = await new EuromailClient(env).send({
      method: "GET",
      path: "/analytics/export",
      response: "text",
    });
    assert.equal(result, "date,sent\n2026-10-01,3\n");
  });

  describe("failures that pass", () => {
    const get = { method: "GET", path: "/account" } as const;
    const post = { method: "POST", path: "/emails", body: {} } as const;
    type Answer = Error | { status: number; retryAfter?: string };

    /** Answers each fetch in turn, the last one for good, without real waiting. */
    function answers(...list: Answer[]) {
      const waits: number[] = [];
      mock.method(globalThis, "setTimeout", ((fn: () => void, ms: number) => {
        waits.push(ms);
        queueMicrotask(fn);
      }) as unknown as typeof setTimeout);
      let calls = 0;
      mock.method(globalThis, "fetch", async () => {
        const answer = list[Math.min(calls++, list.length - 1)];
        if (answer instanceof Error) throw answer;
        const headers = new Headers(answer.retryAfter ? { "retry-after": answer.retryAfter } : {});
        return new Response(answer.status === 200 ? '{"ok":1}' : "busy", { status: answer.status, headers });
      });
      return { waits, calls: () => calls };
    }
    const network = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

    it("repeats a read, and waits as long as the API asks", async () => {
      const seen = answers({ status: 429, retryAfter: "3" }, network("ECONNRESET"), { status: 200 });
      assert.deepEqual(await new EuromailClient(env).send(get), { ok: 1 });
      assert.equal(seen.calls(), 3);
      assert.deepEqual(seen.waits, [3000, 1000]);
    });

    it("gives up after three attempts, or at once when the wait is long", async () => {
      const busy = answers({ status: 503 });
      await assert.rejects(new EuromailClient(env).send(get), /API error 503: busy/);
      assert.equal(busy.calls(), 3);
      mock.restoreAll();

      const long = answers({ status: 429, retryAfter: "60" });
      await assert.rejects(new EuromailClient(env).send(get), /API error 429: busy Try again in 60 seconds\./);
      assert.equal(long.calls(), 1);
    });

    it("does not repeat a refused read", async () => {
      const seen = answers({ status: 404 });
      await assert.rejects(new EuromailClient(env).send(get), /API error 404/);
      assert.equal(seen.calls(), 1);
    });

    it("never repeats a write or a read that takes something, and says when the outcome is unknown", async () => {
      const timeout = new DOMException("timed out", "TimeoutError");
      for (const [req, answer, unknown] of [
        [post, timeout, true],
        [post, network("ECONNRESET"), true],
        [post, { status: 504 }, true],
        [{ ...get, once: true }, timeout, true],
        [post, network("ECONNREFUSED"), false],
        [post, { status: 429 }, false],
        [post, { status: 422 }, false],
      ] as const) {
        const seen = answers(answer);
        await assert.rejects(new EuromailClient(env).send(req), (err) => {
          assert.equal(err instanceof OutcomeUnknownError, unknown, String(err));
          return true;
        });
        assert.equal(seen.calls(), 1);
        mock.restoreAll();
      }
    });
  });
});
