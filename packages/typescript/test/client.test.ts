import { describe, expect, it, vi } from "vitest";
import { VistaLink, VistaLinkError, bookingNextStep, isJob, parseNdjson, type Booking, type QuoteResponse, type RatesResponse, type Trip } from "../src/index.js";
import { JOB, mockFetch, noSleep } from "./helpers.js";

const make = (replies: Parameters<typeof mockFetch>[0], extra: Record<string, unknown> = {}) => {
  const m = mockFetch(replies);
  const sleeps: number[] = [];
  const vl = new VistaLink({
    apiKey: "vl_test_abc",
    baseUrl: "https://api.test",
    fetch: m.fetch,
    sleep: async (ms) => void sleeps.push(ms),
    ...extra,
  });
  return { vl, calls: m.calls, sleeps };
};

describe("auth", () => {
  it("sends the bearer key and client header", async () => {
    const { vl, calls } = make([{ status: 200, body: { request_id: "req_1", billing: null, results: [] } }]);
    await vl.hotels.resolve({ identifiers: [{ name: "Umiltà 36", city: "Rome" }] });
    expect(calls[0].headers.get("authorization")).toBe("Bearer vl_test_abc");
    expect(calls[0].headers.get("x-vistalink-client")).toMatch(/^vistalink-ts\//);
    expect(calls[0].url).toBe("https://api.test/v2/hotels/resolve");
    expect(calls[0].method).toBe("POST");
  });

  it("omits Authorization when no key is given", async () => {
    const m = mockFetch([{ status: 200, body: { status: "ok" } }]);
    const vl = new VistaLink({ baseUrl: "https://api.test", fetch: m.fetch });
    await vl.catalog.health();
    expect(m.calls[0].headers.has("authorization")).toBe(false);
  });

  it("does not serialize API keys or private default headers on the client", () => {
    const vl = new VistaLink({
      apiKey: "vl_test_serialization_secret",
      baseUrl: "https://api.test",
      headers: { "X-Private": "custom-header-secret" },
    });
    // Skip resource backreferences so JSON.stringify can inspect the client and raw client.
    const serialized = JSON.stringify(vl, (key, value) => key === "vl" ? undefined : value);
    expect(serialized).not.toContain("vl_test_serialization_secret");
    expect(serialized).not.toContain("custom-header-secret");
    expect(serialized).not.toContain("X-Private");
  });

  it("builds path and query params", async () => {
    const { vl, calls } = make([{ status: 200, body: { request_id: "r", hotel_id: "h1" } }]);
    await vl.hotels.get("h1", { sections: "core,rooms", check_in: "2026-11-14", check_out: "2026-11-16", search_id: "srch_1" });
    const u = new URL(calls[0].url);
    expect(u.pathname).toBe("/v2/hotels/h1");
    expect(u.searchParams.get("sections")).toBe("core,rooms");
    expect(u.searchParams.get("search_id")).toBe("srch_1");
  });
});

describe("retries", () => {
  it("retries 429 honouring Retry-After seconds", async () => {
    const { vl, calls, sleeps } = make([
      { status: 429, body: { error: { code: "rate_limited", message: "slow down", request_id: "req_a" } }, headers: { "Retry-After": "2" } },
      { status: 200, body: { request_id: "req_b", amenities: [] } },
    ]);
    const r = await vl.catalog.amenities();
    expect(r.request_id).toBe("req_b");
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  it("returns the Free live-rate daily cap immediately with its quota details", async () => {
    const details = {
      reason: "free_live_daily_cap",
      cap: 30,
      used: 30,
      remaining: 0,
      resets_at: 1_798_761_600,
      retryable: true,
    };
    const { vl, calls, sleeps } = make([
      {
        status: 429,
        body: { error: { code: "rate_limited", message: "Free live rates daily cap reached", request_id: "req_cap", details } },
        headers: { "Retry-After": "43200" },
      },
    ]);
    const err = await vl.rates.live({
      hotels: ["h1"],
      stay: { check_in: "2026-11-14", check_out: "2026-11-16" },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(VistaLinkError);
    expect(err).toMatchObject({ code: "rate_limited", status: 429, requestId: "req_cap", details });
    expect(err.retryAfterSeconds).toBe(43200);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("retries 503 with exponential backoff and resends the same body", async () => {
    const { vl, calls, sleeps } = make([
      { status: 503, body: { error: { code: "unavailable", message: "x" } } },
      { status: 503, body: { error: { code: "unavailable", message: "x" } } },
      { status: 200, body: { request_id: "r", search_id: "s", status: "completed", hotels: [] } },
    ]);
    await vl.search.run({ query: "rome", limit: 5 });
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.body)).toEqual([{ query: "rome", limit: 5 }, { query: "rome", limit: 5 }, { query: "rome", limit: 5 }]);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(250);
    expect(sleeps[0]).toBeLessThanOrEqual(500);
    expect(sleeps[1]).toBeGreaterThanOrEqual(500);
    expect(sleeps[1]).toBeLessThanOrEqual(1000);
  });

  it("gives up after maxRetries and throws the mapped error", async () => {
    const { vl, calls } = make(
      [{ status: 429, body: { error: { code: "rate_limited", message: "slow", request_id: "req_z" } }, headers: { "Retry-After": "1" } }],
      { maxRetries: 2 },
    );
    const err = await vl.catalog.engines().catch((e) => e);
    expect(err).toBeInstanceOf(VistaLinkError);
    expect(err.code).toBe("rate_limited");
    expect(err.requestId).toBe("req_z");
    expect(err.retryAfterSeconds).toBe(1);
    expect(calls).toHaveLength(3);
  });

  it("does not retry other 4xx/5xx", async () => {
    const { vl, calls } = make([{ status: 502, body: { error: { code: "upstream_error", message: "engine down" } } }]);
    await expect(vl.catalog.engines()).rejects.toMatchObject({ code: "upstream_error", status: 502 });
    expect(calls).toHaveLength(1);
  });

  it("retries network errors only when the request is repeatable", async () => {
    const a = make([new TypeError("fetch failed"), { status: 200, body: { request_id: "r", jobs: [] } }]);
    await a.vl.jobs.list();
    expect(a.calls).toHaveLength(2);

    const b = make([new TypeError("fetch failed"), { status: 200, body: {} }]);
    const err = await b.vl.search.run({ query: "x" }).catch((e) => e);
    expect(err).toMatchObject({ code: "network_error", status: 0 });
    expect(b.calls).toHaveLength(1);
  });
});

describe("idempotency", () => {
  it("generates an Idempotency-Key for bookings and reuses it on retry", async () => {
    const booking = { booking_id: "bk_1", status: "queued", hotel_id: "h" };
    const { vl, calls } = make([
      { status: 503, body: { error: { code: "unavailable", message: "x" } } },
      { status: 202, body: booking },
    ]);
    const r = await vl.bookings.create({
      hotel_id: "h",
      offer_id: "off_1",
      stay: { check_in: "2026-11-14", check_out: "2026-11-16" },
      guests: [{ room: 0, lead: { first_name: "Ada", last_name: "Rossi", email: "ada@example.com", phone: "+390600000000" } }],
      payment: { mode: "checkout" },
    });
    expect(r.booking_id).toBe("bk_1");
    const k1 = calls[0].headers.get("idempotency-key");
    expect(k1).toMatch(/^[0-9a-f-]{32,36}$/);
    expect(calls[1].headers.get("idempotency-key")).toBe(k1);
  });

  it("sends the key as the declared header parameter on every keyed POST", async () => {
    const { vl, calls } = make([{ status: 202, body: JOB("queued", { kind: "rooms.reconcile" }) }]);
    await vl.rooms.reconcile(
      { hotel_id: "h1", sources: [{ kind: "booking_url", url: "https://www.booking.com/hotel/it/x.html" }] },
      { idempotencyKey: "rk-1", headers: { "X-Trace": "t" } },
    );
    expect(calls[0].headers.get("idempotency-key")).toBe("rk-1");
    expect(calls[0].headers.get("x-trace")).toBe("t");
  });

  it("uses the caller's key when given", async () => {
    const { vl, calls } = make([{ status: 202, body: JOB("queued", { kind: "rates.batch" }) }]);
    await vl.rates.batch({ hotels: ["h1"], stays: [{ check_in: "2026-11-14", check_out: "2026-11-16" }] }, { idempotencyKey: "my-key-1" });
    expect(calls[0].headers.get("idempotency-key")).toBe("my-key-1");
  });

  it("sets a key on live rates and reconcile, not on cached rates or search", async () => {
    const { vl, calls } = make([
      { status: 202, body: JOB("queued") },
      { status: 200, body: { request_id: "r", results: [] } },
      { status: 202, body: JOB("queued", { kind: "rooms.reconcile" }) },
      { status: 200, body: { request_id: "r", hotels: [] } },
    ]);
    const stay = { check_in: "2026-11-14", check_out: "2026-11-16" };
    const job = await vl.rates.live({ hotels: ["h1"], stay });
    expect(isJob(job)).toBe(true);
    await vl.rates.cached({ hotels: ["h1"], stay });
    await vl.rooms.reconcile({ hotel_id: "h1", sources: [{ kind: "booking_url", url: "https://www.booking.com/hotel/it/x.html" }] });
    await vl.search.run({ query: "x" });
    expect(calls[0].body).toMatchObject({ freshness: "live" });
    expect(calls[0].headers.has("idempotency-key")).toBe(true);
    expect(calls[1].body).toMatchObject({ freshness: "cached" });
    expect(calls[1].headers.has("idempotency-key")).toBe(false);
    expect(calls[2].headers.has("idempotency-key")).toBe(true);
    expect(calls[3].headers.has("idempotency-key")).toBe(false);
  });
});

describe("errors", () => {
  it("maps the v2 envelope", async () => {
    const { vl } = make([
      {
        status: 403,
        body: { error: { code: "forbidden", message: "third-party channel", request_id: "req_9", details: { reason: "enterprise_only" } } },
      },
    ]);
    const err = await vl.rates.cached({ hotels: ["h"], stay: { check_in: "2026-11-14", check_out: "2026-11-15" }, channel: "third_party" }).catch((e) => e);
    expect(err).toBeInstanceOf(VistaLinkError);
    expect(err).toMatchObject({ code: "forbidden", status: 403, requestId: "req_9", details: { reason: "enterprise_only" } });
    expect(err.message).toBe("third-party channel");
  });

  it("falls back to X-Request-Id and status codes for non-envelope bodies", async () => {
    const { vl } = make([{ status: 402, body: "nope", headers: { "X-Request-Id": "req_h" } }]);
    const err = await vl.catalog.engines().catch((e) => e);
    expect(err).toMatchObject({ code: "insufficient_credit", status: 402, requestId: "req_h" });
  });

  it("maps FastAPI 422 to bad_request with details.fields", async () => {
    const { vl } = make([{ status: 422, body: { detail: [{ loc: ["body", "limit"], msg: "too big", type: "x" }] } }]);
    const err = await vl.search.run({ limit: 999 }).catch((e) => e);
    expect(err.code).toBe("bad_request");
    expect(err.details.fields[0].loc).toEqual(["body", "limit"]);
  });
});

describe("empty bodies", () => {
  it("webhooks.delete accepts the 204 with no body", async () => {
    const { vl, calls } = make([{ status: 204 }]);
    await expect(vl.webhooks.delete("wh_1")).resolves.toBeUndefined();
    expect(calls[0]).toMatchObject({ method: "DELETE", url: "https://api.test/v2/webhooks/wh_1" });
  });
});

describe("waiting", () => {
  it("jobs.wait polls until a terminal state", async () => {
    const { vl, calls, sleeps } = make([
      { status: 200, body: JOB("queued") },
      { status: 200, body: JOB("running") },
      { status: 200, body: JOB("succeeded", { result: { results: [] } }) },
    ]);
    const seen: string[] = [];
    const job = await vl.jobs.wait("job_1", { intervalMs: 100, onPoll: (j) => seen.push(j.status) });
    expect(job.status).toBe("succeeded");
    expect(seen).toEqual(["queued", "running", "succeeded"]);
    expect(calls.every((c) => c.url.endsWith("/v2/jobs/job_1"))).toBe(true);
    expect(sleeps).toEqual([100, 150]);
  });

  it("jobs.wait throws job_failed with the job error, unless told not to", async () => {
    const failed = JOB("failed", { error: { code: "upstream_error", message: "engine timeout" } });
    const a = make([{ status: 200, body: failed }]);
    await expect(a.vl.jobs.wait("job_1")).rejects.toMatchObject({ code: "job_failed", message: "engine timeout" });
    const b = make([{ status: 200, body: failed }]);
    await expect(b.vl.jobs.wait("job_1", { throwOnFailure: false })).resolves.toMatchObject({ status: "failed" });
  });

  it("jobs.wait times out", async () => {
    vi.useFakeTimers();
    try {
      const m = mockFetch([{ status: 200, body: JOB("running") }]);
      const vl = new VistaLink({
        apiKey: "k",
        baseUrl: "https://api.test",
        fetch: m.fetch,
        sleep: async (ms) => void vi.advanceTimersByTime(ms),
      });
      await expect(vl.jobs.wait("job_1", { timeoutMs: 1000, intervalMs: 400 })).rejects.toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("bookings.wait stops at requires_payment", async () => {
    const b = (status: string, extra = {}) => ({ booking_id: "bk_1", status, hotel_id: "h", ...extra });
    const { vl } = make([
      { status: 200, body: b("queued") },
      { status: 200, body: b("requires_payment", { payment: { mode: "checkout", status: "pending", checkout_url: "https://checkout.stripe.com/c/pay/cs_1", payee: "property" } }) },
    ]);
    const r = await vl.bookings.wait("bk_1", { intervalMs: 1 });
    expect(r.status).toBe("requires_payment");
    expect(r.payment?.checkout_url).toContain("checkout.stripe.com");
  });
});

describe("job results", () => {
  const NDJSON = '{"hotel_id":"h1","status":"observed"}\n{"hotel_id":"h2","status":"unavailable"}\n';

  it("jobs.download uses GET /v2/jobs/{id}/result when result_url is null", async () => {
    const { vl, calls } = make([{ status: 200, text: NDJSON }]);
    const text = await vl.jobs.download({ job_id: "job_1", result_url: null });
    expect(text).toBe(NDJSON);
    expect(calls[0].url).toBe("https://api.test/v2/jobs/job_1/result");
    expect(calls[0].headers.get("authorization")).toBe("Bearer vl_test_abc");
    expect(parseNdjson(text)).toEqual([{ hotel_id: "h1", status: "observed" }, { hotel_id: "h2", status: "unavailable" }]);
  });

  it("jobs.download fetches a signed result_url without the API key", async () => {
    const { vl, calls } = make([{ status: 200, text: NDJSON }]);
    await vl.jobs.download({ job_id: "job_1", result_url: "https://files.test/r.ndjson?sig=abc" });
    expect(calls[0].url).toBe("https://files.test/r.ndjson?sig=abc");
    expect(calls[0].headers.has("authorization")).toBe(false);
  });

  it("jobs.download keeps the key when result_url points back at the API", async () => {
    const { vl, calls } = make([{ status: 200, text: NDJSON }]);
    await vl.jobs.download({ job_id: "job_1", result_url: "https://api.test/v2/jobs/job_1/result" });
    expect(calls[0].url).toBe("https://api.test/v2/jobs/job_1/result");
    expect(calls[0].headers.get("authorization")).toBe("Bearer vl_test_abc");
  });

  it("streams the first API result chunk before the producer finishes and cancels upstream", async () => {
    let release!: () => void;
    let finished = false;
    let cancelled = false;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(new TextEncoder().encode('{"hotel_id":"h1"}\n'));
          return;
        }
        await gate;
        finished = true;
        controller.enqueue(new TextEncoder().encode('{"hotel_id":"h2"}\n'));
        controller.close();
      },
      cancel() {
        cancelled = true;
        release();
      },
    });
    const vl = new VistaLink({ apiKey: "vl_test_abc", baseUrl: "https://api.test", fetch: async () => new Response(body) });
    const reader = (await vl.jobs.resultStream("job_1")).getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('{"hotel_id":"h1"}\n');
    expect(finished).toBe(false);
    await reader.cancel();
    expect(cancelled).toBe(true);
  });

  it("aborts a result stream after response headers and cancels the upstream body", async () => {
    const abort = new AbortController();
    const reason = new DOMException("stop after headers", "AbortError");
    let canceled = false;
    let calls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel(cancelReason) {
        canceled = true;
        expect(cancelReason).toBe(reason);
      },
    }, { highWaterMark: 0 });
    const vl = new VistaLink({
      apiKey: "vl_test_abc",
      baseUrl: "https://api.test",
      maxRetries: 3,
      fetch: async () => {
        calls += 1;
        return new Response(body);
      },
    });
    const stream = await vl.jobs.resultStream("job_1", { signal: abort.signal });
    const pendingRead = stream.getReader().read();
    abort.abort(reason);

    await expect(pendingRead).rejects.toBe(reason);
    expect(canceled).toBe(true);
    expect(calls).toBe(1);
  });

  it("cancels an already-aborted stream without retrying after a mocked response", async () => {
    const abort = new AbortController();
    const reason = new DOMException("already stopped", "AbortError");
    abort.abort(reason);
    let canceled = false;
    let calls = 0;
    const body = new ReadableStream<Uint8Array>({
      cancel(cancelReason) {
        canceled = true;
        expect(cancelReason).toBe(reason);
      },
    });
    const vl = new VistaLink({
      apiKey: "vl_test_abc",
      baseUrl: "https://api.test",
      maxRetries: 3,
      // This mock deliberately returns headers despite the pre-aborted request.
      fetch: async () => {
        calls += 1;
        return new Response(body);
      },
    });
    const stream = await vl.jobs.resultStream("job_1", { signal: abort.signal });

    await expect(stream.getReader().read()).rejects.toBe(reason);
    expect(canceled).toBe(true);
    expect(calls).toBe(1);
  });

  it("aborts authenticated error-body reads after headers and cancels upstream", async () => {
    const abort = new AbortController();
    const reason = new DOMException("stop error body", "AbortError");
    let notifyBodyRead!: () => void;
    const bodyReadStarted = new Promise<void>((resolve) => { notifyBodyRead = resolve; });
    let canceled = false;
    let calls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        notifyBodyRead();
        return new Promise<void>(() => {});
      },
      cancel() {
        canceled = true;
      },
    }, { highWaterMark: 0 });
    const vl = new VistaLink({
      apiKey: "vl_test_abc",
      baseUrl: "https://api.test",
      maxRetries: 3,
      fetch: async () => {
        calls += 1;
        return new Response(body, { status: 403, headers: { "x-request-id": "req_slow_error" } });
      },
    });
    const request = vl.jobs.resultStream("job_1", { signal: abort.signal });
    await bodyReadStarted;
    abort.abort(reason);

    await expect(request).rejects.toBe(reason);
    expect(canceled).toBe(true);
    expect(calls).toBe(1);
  });

  it("bounds authenticated error-body reads and preserves the request ID", async () => {
    let pulls = 0;
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new TextEncoder().encode("x".repeat(128 * 1024)));
      },
      cancel() {
        canceled = true;
      },
    }, { highWaterMark: 0 });
    const vl = new VistaLink({
      apiKey: "vl_test_abc",
      baseUrl: "https://api.test",
      fetch: async () => new Response(body, { status: 403, headers: { "x-request-id": "req_large_error" } }),
    });

    await expect(vl.jobs.resultStream("job_1")).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
      requestId: "req_large_error",
    });
    expect(pulls).toBe(1);
    expect(canceled).toBe(true);
  });

  it("streams signed URLs without API or caller headers", async () => {
    let request!: Request;
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } });
    const vl = new VistaLink({
      apiKey: "vl_test_abc",
      baseUrl: "https://api.test",
      headers: { "X-Private": "do-not-send" },
      fetch: async (req) => {
        request = req;
        return new Response(body);
      },
    });
    const stream = await vl.jobs.downloadStream({ job_id: "job_1", result_url: "https://files.test/r.ndjson" }, { headers: { "X-Caller": "secret" } });
    await new Response(stream).arrayBuffer();
    expect(request.headers.has("authorization")).toBe(false);
    expect(request.headers.has("x-private")).toBe(false);
    expect(request.headers.has("x-caller")).toBe(false);
    expect(request.credentials).toBe("omit");
    expect(request.redirect).toBe("follow");
  });

  it("keeps relative same-origin result URLs authenticated and blocks redirects", async () => {
    let request!: Request;
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } });
    const vl = new VistaLink({ apiKey: "vl_test_abc", baseUrl: "https://api.test", fetch: async (req) => { request = req; return new Response(body); } });
    const stream = await vl.jobs.downloadStream({ job_id: "job_1", result_url: "/v2/jobs/job_1/result" });
    await new Response(stream).arrayBuffer();
    expect(new URL(request.url).origin).toBe("https://api.test");
    expect(request.headers.get("authorization")).toBe("Bearer vl_test_abc");
    expect(request.redirect).toBe("error");
  });

  it("retries stream responses and keeps API error mapping", async () => {
    const { vl, calls } = make([
      { status: 503, body: { error: { code: "unavailable", message: "retry" } } },
      { status: 200, text: NDJSON },
    ], { maxRetries: 1 });
    const stream = await vl.jobs.resultStream("job_1");
    expect(await new Response(stream).text()).toBe(NDJSON);
    expect(calls).toHaveLength(2);

    const failure = make([{
      status: 403,
      body: { error: { code: "forbidden", message: "blocked" } },
      headers: { "x-request-id": "req_stream_error" },
    }]);
    await expect(failure.vl.jobs.resultStream("job_1")).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
      requestId: "req_stream_error",
    });
  });

  it("jobs.waitForResult waits, then downloads", async () => {
    const { vl, calls } = make([
      { status: 200, body: JOB("running", { kind: "rates.batch" }) },
      { status: 200, body: JOB("succeeded", { kind: "rates.batch", result_url: null }) },
      { status: 200, text: NDJSON },
    ]);
    const { job, ndjson } = await vl.jobs.waitForResult("job_1", { intervalMs: 1 });
    expect(job.status).toBe("succeeded");
    expect(ndjson).toBe(NDJSON);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/v2/jobs/job_1", "/v2/jobs/job_1", "/v2/jobs/job_1/result"]);
  });
});

describe("bookings", () => {
  const b = (status: Booking["status"], extra: Partial<Booking> = {}): Booking => ({ booking_id: "bk_1", status, hotel_id: "h", ...extra });

  it("bookingNextStep covers the three payment modes and the final states", () => {
    expect(bookingNextStep(b("requires_payment", { payment: { mode: "checkout", status: "pending", checkout_url: "https://checkout.stripe.com/c/pay/cs_1", expires_at: "2026-10-07T10:00:00Z" } }))).toEqual({
      action: "checkout",
      url: "https://checkout.stripe.com/c/pay/cs_1",
      expiresAt: "2026-10-07T10:00:00Z",
    });
    expect(bookingNextStep(b("requires_user_action", { payment: { mode: "handoff", status: "pending" }, handoff: { url: "https://bookings.vistalink.com/s/abc" } }))).toMatchObject({ action: "handoff", url: "https://bookings.vistalink.com/s/abc" });
    expect(bookingNextStep(b("requires_user_action", { payment: { mode: "external", status: "pending" }, handoff: { url: "https://engine.test/prefilled" } }))).toMatchObject({ action: "external", url: "https://engine.test/prefilled" });
    expect(bookingNextStep(b("processing")).action).toBe("wait");
    expect(bookingNextStep(b("confirmation_pending")).action).toBe("wait");
    for (const s of ["confirmed", "failed", "expired", "canceled"] as const) expect(bookingNextStep(b(s)).action).toBe("done");
  });

  it("bookings.wait stops at canceled", async () => {
    const { vl } = make([{ status: 200, body: b("queued") }, { status: 200, body: b("canceled") }]);
    await expect(vl.bookings.wait("bk_1", { intervalMs: 1 })).resolves.toMatchObject({ status: "canceled" });
  });

  it("a failed booking carries payment_unavailable", async () => {
    const { vl } = make([{ status: 200, body: b("failed", { failure: { reason: "payment_unavailable", message: "no checkout for this property" } }) }]);
    const r = await vl.bookings.get("bk_1");
    expect(r.failure?.reason).toBe("payment_unavailable");
    expect(bookingNextStep(r).action).toBe("done");
  });
});

describe("pagination", () => {
  it("jobs.listAll follows next_cursor", async () => {
    const { vl, calls } = make([
      { status: 200, body: { request_id: "r1", jobs: [JOB("succeeded", { job_id: "a" })], next_cursor: "c2" } },
      { status: 200, body: { request_id: "r2", jobs: [JOB("failed", { job_id: "b" })], next_cursor: null } },
    ]);
    const ids: string[] = [];
    for await (const j of vl.jobs.listAll({ kind: "rates.live" })) ids.push(j.job_id);
    expect(ids).toEqual(["a", "b"]);
    expect(new URL(calls[0].url).searchParams.get("cursor")).toBeNull();
    expect(new URL(calls[1].url).searchParams.get("cursor")).toBe("c2");
    expect(new URL(calls[1].url).searchParams.get("kind")).toBe("rates.live");
  });

  it("search.pages carries search_id and cursor", async () => {
    const { vl, calls } = make([
      { status: 200, body: { request_id: "r", search_id: "srch_1", status: "completed", hotels: [], next_cursor: "p2" } },
      { status: 200, body: { request_id: "r", search_id: "srch_1", status: "completed", hotels: [], next_cursor: null } },
    ]);
    let n = 0;
    for await (const _ of vl.search.pages({ query: "rome" })) n++;
    expect(n).toBe(2);
    expect(calls[1].body).toEqual({ query: "rome", search_id: "srch_1", cursor: "p2" });
  });
});

describe("quotes", () => {
  const q = (status: string, extra = {}) => ({ quote_id: "qte_1", status, hotel_id: "h", offers: [], ...extra });

  it("create sends a generated Idempotency-Key and reuses it on retry", async () => {
    const { vl, calls } = make([
      { status: 503, body: { error: { code: "unavailable", message: "x" } } },
      { status: 202, body: q("contacting") },
    ]);
    const r = await vl.quotes.create({
      hotel_id: "h",
      stay: { check_in: "2026-11-27", check_out: "2026-11-30", rooms: [{ adults: 2, children_ages: [] }] },
    });
    expect(r.quote_id).toBe("qte_1");
    expect(calls[0].url).toBe("https://api.test/v2/quotes");
    const k1 = calls[0].headers.get("idempotency-key");
    expect(k1).toMatch(/^[0-9a-f-]{32,36}$/);
    expect(calls[1].headers.get("idempotency-key")).toBe(k1);
  });

  it("accept posts the guest to the offer with an Idempotency-Key", async () => {
    const { vl, calls } = make([{ status: 200, body: q("accepted", { accepted_offer_id: "qof_1" }) }]);
    const r = await vl.quotes.accept("qte_1", "qof_1", { guest: { first_name: "Ada", last_name: "Rossi", email: "ada@example.com" } }, { idempotencyKey: "acc-1" });
    expect(r.status).toBe("accepted");
    expect(calls[0].url).toBe("https://api.test/v2/quotes/qte_1/offers/qof_1/accept");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers.get("idempotency-key")).toBe("acc-1");
    expect(calls[0].body).toEqual({ guest: { first_name: "Ada", last_name: "Rossi", email: "ada@example.com" } });
  });

  it("get and cancel hit their routes", async () => {
    const { vl, calls } = make([
      { status: 200, body: q("waiting") },
      { status: 200, body: q("cancelled") },
    ]);
    await vl.quotes.get("qte_1");
    await expect(vl.quotes.cancel("qte_1")).resolves.toMatchObject({ status: "cancelled" });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://api.test/v2/quotes/qte_1",
      "POST https://api.test/v2/quotes/qte_1/cancel",
    ]);
  });

  it("wait stops at the first offer, or when the quote closes without one", async () => {
    const { vl } = make([
      { status: 200, body: q("contacting") },
      { status: 200, body: q("waiting") },
      { status: 200, body: q("offer_received", { offers: [{ offer_id: "qof_1", total: "240.00", currency: "EUR" }] }) },
    ]);
    await expect(vl.quotes.wait("qte_1", { intervalMs: 1 })).resolves.toMatchObject({ status: "offer_received" });
    const { vl: vl2 } = make([{ status: 200, body: q("waiting") }, { status: 200, body: q("no_response") }]);
    await expect(vl2.quotes.wait("qte_1", { intervalMs: 1 })).resolves.toMatchObject({ status: "no_response" });
  });
});

describe("package shopping preview", () => {
  const trip = {
    provider: "easyjet" as const,
    origin: "LTN",
    destination: "BCN",
    departure_date: "2027-10-12",
    nights: 7,
    rooms: [{ adults: 2, children_ages: [] }],
    currency: "GBP" as const,
    max_hotels: 1,
    hotel_id: "11111111-1111-4111-8111-111111111111",
    client_reference: "ada-preview-1",
  };

  it("keeps batch access for the current key separate from public availability", async () => {
    const source = { provider: "tui_uk", routes: ["LGW-TFS"] };
    const { vl } = make([
      { status: 200, body: { request_id: "r1", billing: null, providers: [
        { ...source, batch_enabled: true }, { provider: "easyjet", routes: ["LTN-BCN"] },
      ] } },
      { status: 200, body: { request_id: "r2", billing: null, providers: [
        { ...source, access: "validation_only", batch_enabled: false },
      ] } },
    ]);
    const released = await vl.packages.availability();
    expect(released.providers.filter((p) => p.batch_enabled === true).map((p) => p.provider)).toEqual(["tui_uk"]);
    const keyed = await vl.packages.providers();
    expect(keyed.providers[0]?.batch_enabled).toBe(false);
  });

  it("calls providers, free validation and quotes with a required reusable key", async () => {
    const { vl, calls } = make([
      { status: 200, body: { request_id: "r1", billing: null, providers: [] } },
      { status: 200, body: { request_id: "r2", billing: null, query: trip, access: "available", availability_checked: false, maximum_charge: null } },
      { status: 200, body: { request_id: "r3", billing: null, truncated: false, client_reference: "ada-preview-1", status: "unknown", offers: [], complete: false, cached: null, coverage: null, reason: "provider_unavailable", retry_after_s: null } },
    ]);
    await expect(vl.packages.providers()).resolves.toMatchObject({ request_id: "r1", providers: [] });
    await expect(vl.packages.validate(trip)).resolves.toMatchObject({ availability_checked: false });
    await expect(vl.packages.quotes(trip, { idempotencyKey: "saved-search-1" })).resolves.toMatchObject({ status: "unknown" });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /v2/packages/providers",
      "POST /v2/packages/validate",
      "POST /v2/packages/quotes",
    ]);
    expect(calls[1].body).toEqual(trip);
    expect(calls[2].body).toEqual(trip);
    expect(calls[2].headers.get("idempotency-key")).toBe("saved-search-1");
  });

  it("posts exact supplier IDs and keeps the response input indexes", async () => {
    const ids = ["001234", "005678", "001234"];
    const hotelId = "11111111-1111-4111-8111-111111111111";
    const results = [
      { input: 0, status: "mapped", hotel_id: hotelId },
      { input: 1, status: "unmapped", hotel_id: null },
      { input: 2, status: "mapped", hotel_id: hotelId },
    ];
    const { vl, calls } = make([{ status: 200, body: { request_id: "lookup", billing: null, results } }]);
    const response = await vl.packages.resolve("tui_uk", ids);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).pathname).toBe("/v2/packages/resolve");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toEqual({ provider: "tui_uk", source_hotel_ids: ids });
    expect(response.billing).toBeNull();
    expect(response.results).toEqual(results);
  });

  it("checks package coverage for up to 100 canonical hotel IDs", async () => {
    const hotelIds = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ];
    const { vl, calls } = make([{
      status: 200,
      body: {
        request_id: "req_coverage",
        billing: null,
        results: [{
          hotel_id: hotelIds[0],
          providers: { easyjet: { status: "mapped", batch_group: 7 }, tui_uk: { status: "ambiguous" } },
        }, {
          hotel_id: hotelIds[1],
          providers: { easyjet: { status: "unmapped" } },
        }, {
          hotel_id: hotelIds[2],
          providers: { easyjet: { status: "mapped", batch_group: null } },
        }],
      },
    }]);

    const response = await vl.packages.coverage(hotelIds);

    expect(new URL(calls[0].url).pathname).toBe("/v2/packages/coverage");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toEqual({ hotel_ids: hotelIds });
    expect(response.billing).toBeNull();
    expect(response.results[0].providers.easyjet?.status).toBe("mapped");
    expect(response.results[0].providers.tui_uk?.status).toBe("ambiguous");
    expect(response.results[0].providers.easyjet?.batch_group).toBe(7);
    expect(response.results[0].providers.easyjet?.live_ready).toBeUndefined();
    expect(response.results[1].providers.easyjet?.status).toBe("unmapped");
    expect(response.results[1].providers.easyjet?.batch_group).toBeUndefined();
    expect(response.results[2].providers.easyjet?.batch_group).toBeNull();
  });

  it.each([true, "7", 0, 101, 1.5])("rejects malformed coverage batch_group value %s", async (batchGroup) => {
    const hotelId = "11111111-1111-4111-8111-111111111111";
    const { vl } = make([{
      status: 200,
      body: {
        request_id: "req_coverage",
        billing: null,
        results: [{ hotel_id: hotelId, providers: { easyjet: { status: "mapped", batch_group: batchGroup } } }],
      },
    }]);

    await expect(vl.packages.coverage([hotelId])).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("retains the canonical hotel ID returned on a package quote", async () => {
    const hotelId = trip.hotel_id;
    const { vl, calls } = make([{
      status: 200,
      body: {
        request_id: "req_package", billing: null, truncated: false, client_reference: null,
        status: "offers", complete: false, cached: null, coverage: null, reason: null, retry_after_s: null,
        offers: [{
          provider: "easyjet", offer_id: "off_t1234", observed_at: "2027-10-01T10:00:00Z",
          origin: "LTN", destination: "BCN", departure_date: "2027-10-12", check_in: null,
          return_date: "2027-10-19", nights: 7, rooms: [{ adults: 2, children_ages: [] }],
          source_hotel_id: "hotel-1", hotel_id: hotelId, hotel_name: "Example Hotel",
          source_room_code: null, room_name: null, board: null,
          flights: [
            { direction: "outbound", origin: "LTN", destination: "BCN", departure: "2027-10-12T07:00:00+01:00", arrival: "2027-10-12T10:00:00+02:00", flight_number: "EZ123" },
            { direction: "inbound", origin: "BCN", destination: "LTN", departure: "2027-10-19T13:00:00+02:00", arrival: "2027-10-19T14:00:00+01:00", flight_number: "EZ124" },
          ],
          total: "500.00", currency: "GBP", price_basis: "party_package", tax_basis: "included",
          refundable: null, comparison_gaps: [], price_review: null,
        }],
      },
    }]);

    const response = await vl.packages.quotes(trip, { idempotencyKey: "saved-package-1" });

    expect(response.offers[0].hotel_id).toBe(hotelId);
    expect(calls[0].body).toMatchObject({ hotel_id: hotelId, max_hotels: 1 });
    expect(calls[0].body).not.toHaveProperty("source_hotel_id");
  });

  it("returns the next contiguous On the Beach page without making a request", () => {
    const { vl, calls } = make([]);
    const onTheBeachTrip = {
      provider: "onthebeach",
      origin: "LGW",
      destination: "TFS",
      departure_date: "2027-10-12",
      nights: 7,
      rooms: [{ adults: 2, children_ages: [] }],
      currency: "GBP",
      max_hotels: 1,
      source_hotel_id: "000123",
      client_reference: "beach-search-1",
    } satisfies Trip;
    const incompleteQuote: QuoteResponse = {
      request_id: "req_beach_page_1",
      billing: null,
      truncated: false,
      client_reference: "beach-search-1",
      status: "unknown",
      offers: [],
      hotel_results: null,
      complete: false,
      cached: null,
      coverage: { pages: [1, 2], pages_remaining: 3 },
      reason: "hotel_search_incomplete",
      retry_after_s: null,
    };

    expect(vl.packages.nextPage(onTheBeachTrip, incompleteQuote)).toBe(3);
    expect(calls).toEqual([]);
  });

  it("uses page one by default and treats an omitted trip reference as null", () => {
    const { vl } = make([]);
    const onTheBeachTrip = {
      provider: "onthebeach",
      origin: "LGW",
      destination: "TFS",
      departure_date: "2027-10-12",
      nights: 7,
      rooms: [{ adults: 2, children_ages: [] }],
      currency: "GBP",
      max_hotels: 1,
      hotel_id: "11111111-1111-4111-8111-111111111111",
    } satisfies Trip;
    const incompleteQuote = {
      request_id: "req_beach_page_1",
      billing: null,
      truncated: false,
      client_reference: null,
      status: "unknown",
      offers: [],
      complete: false,
      cached: null,
      coverage: { pages: [1], pages_remaining: 1 },
      reason: "hotel_search_incomplete",
      retry_after_s: null,
    } satisfies QuoteResponse;

    expect(vl.packages.nextPage(onTheBeachTrip, incompleteQuote)).toBe(2);
    expect(vl.packages.nextPage({ ...onTheBeachTrip, client_reference: " " }, incompleteQuote)).toBeNull();
    expect(vl.packages.nextPage(onTheBeachTrip, { ...incompleteQuote, client_reference: "different" })).toBeNull();
  });

  it.each([
    ["different provider", { provider: "easyjet" }],
    ["multiple hotels", { max_hotels: 2 }],
    ["no exact hotel reference", { hotel_id: null, source_hotel_id: null }],
    ["both exact hotel references", { hotel_id: "11111111-1111-4111-8111-111111111111", source_hotel_id: "source-1" }],
    ["blank source hotel reference", { source_hotel_id: "  " }],
    ["hotel ID batch", { hotel_ids: [] }],
    ["null page", { page: null }],
    ["fractional page", { page: 1.5 }],
    ["page below range", { page: 0 }],
    ["page above range", { page: 1001 }],
    ["unsafe page", { page: Number.MAX_SAFE_INTEGER + 1 }],
  ])("fails closed for malformed trip data with %s", (_label, tripChanges) => {
    const { vl } = make([]);
    const validTrip = {
      provider: "onthebeach",
      origin: "LGW",
      destination: "TFS",
      departure_date: "2027-10-12",
      nights: 7,
      rooms: [{ adults: 2, children_ages: [] }],
      currency: "GBP",
      max_hotels: 1,
      source_hotel_id: "000123",
      client_reference: "beach-search-1",
    };
    const validQuote: QuoteResponse = {
      request_id: "req_beach_page_1",
      billing: null,
      truncated: false,
      client_reference: "beach-search-1",
      status: "unknown",
      offers: [],
      hotel_results: null,
      complete: false,
      cached: null,
      coverage: { pages: [1], pages_remaining: 1 },
      reason: "hotel_search_incomplete",
      retry_after_s: null,
    };

    expect(vl.packages.nextPage(
      { ...validTrip, ...tripChanges } as unknown as Trip,
      validQuote,
    )).toBeNull();
  });

  it.each([
    ["offers status", { status: "offers" }],
    ["different reason", { reason: "provider_unavailable" }],
    ["complete response", { complete: true }],
    ["truncated response", { truncated: true }],
    ["non-null billing", { billing: { amount: "0.01", currency: "USD", sku: "packages.live", units: 1 } }],
    ["non-null retry delay", { retry_after_s: 1 }],
    ["hotel results", { hotel_results: [] }],
    ["offers", { offers: [{}] }],
    ["missing pages", { coverage: { pages_remaining: 1 } }],
    ["null pages", { coverage: { pages: null, pages_remaining: 1 } }],
    ["empty pages", { coverage: { pages: [], pages_remaining: 1 } }],
    ["more than four pages", { coverage: { pages: [1, 2, 3, 4, 5], pages_remaining: 1 } }],
    ["wrong starting page", { coverage: { pages: [2], pages_remaining: 1 } }],
    ["noncontiguous pages", { coverage: { pages: [1, 3], pages_remaining: 1 } }],
    ["noninteger page coverage", { coverage: { pages: [1.5], pages_remaining: 1 } }],
    ["unsafe page coverage", { coverage: { pages: [Number.MAX_SAFE_INTEGER + 1], pages_remaining: 1 } }],
    ["zero pages remaining", { coverage: { pages: [1], pages_remaining: 0 } }],
    ["fractional pages remaining", { coverage: { pages: [1], pages_remaining: 1.5 } }],
    ["unsafe pages remaining", { coverage: { pages: [1], pages_remaining: Number.MAX_SAFE_INTEGER + 1 } }],
    ["missing pages remaining", { coverage: { pages: [1] } }],
    ["next page over limit", { coverage: { pages: [1000], pages_remaining: 1 } }],
  ])("fails closed for quote data with %s", (_label, quoteChanges) => {
    const { vl } = make([]);
    const onTheBeachTrip = {
      provider: "onthebeach",
      origin: "LGW",
      destination: "TFS",
      departure_date: "2027-10-12",
      nights: 7,
      rooms: [{ adults: 2, children_ages: [] }],
      currency: "GBP",
      max_hotels: 1,
      source_hotel_id: "000123",
      client_reference: "beach-search-1",
    } satisfies Trip;
    const validQuote = {
      request_id: "req_beach_page_1",
      billing: null,
      truncated: false,
      client_reference: "beach-search-1",
      status: "unknown",
      offers: [],
      hotel_results: null,
      complete: false,
      cached: null,
      coverage: { pages: [1], pages_remaining: 1 },
      reason: "hotel_search_incomplete",
      retry_after_s: null,
    };

    expect(vl.packages.nextPage(
      onTheBeachTrip,
      { ...validQuote, ...quoteChanges } as unknown as QuoteResponse,
    )).toBeNull();
  });

  it("validates easyJet and TUI UK batches before one ordered quote request", async () => {
    const hotelIds = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ];
    const replies = ["easyjet", "tui_uk"].flatMap((provider) => {
      const batch = {
        provider,
        origin: provider === "tui_uk" ? "LGW" : "LTN",
        destination: "TFS",
        departure_date: "2027-10-12",
        nights: 7,
        rooms: [{ adults: 2, children_ages: [] }],
        currency: "GBP",
        max_hotels: hotelIds.length,
        hotel_ids: hotelIds,
      };
      return [
        {
          status: 200,
          body: {
            request_id: `validate-${provider}`, billing: null, query: batch, access: "available",
            availability_checked: false,
            maximum_charge: { sku: "rates.ota.live", units: hotelIds.length, amount: "0.0034", currency: "USD" },
          },
        },
        {
          status: 200,
          body: {
            request_id: `quote-${provider}`, billing: null, truncated: false, client_reference: null,
            status: "unknown", offers: [],
            hotel_results: hotelIds.map((hotel_id, index) => ({
              hotel_id,
              source_hotel_id: provider === "tui_uk" ? (index ? "222222" : "111111") : (index ? "/hotel-two" : "/hotel-one"),
              status: "unknown", offer_count: 0, reason: "no_exact_offer_on_page",
            })),
            complete: false, cached: false, coverage: null, reason: "no_exact_offer_on_page", retry_after_s: null,
          },
        },
      ];
    });
    const { vl, calls } = make(replies);

    for (const provider of ["easyjet", "tui_uk"] as const) {
      const batch = {
        provider,
        origin: provider === "tui_uk" ? "LGW" : "LTN",
        destination: "TFS",
        departure_date: "2027-10-12",
        nights: 7,
        rooms: [{ adults: 2, children_ages: [] }],
        currency: "GBP" as const,
        max_hotels: hotelIds.length,
        hotel_ids: hotelIds,
      };
      const validation = await vl.packages.validate(batch);
      expect(validation.access).toBe("available");
      expect(validation.maximum_charge?.units).toBe(hotelIds.length);
      const response = await vl.packages.quotes(batch, { idempotencyKey: `batch-${provider}` });
      expect(response.billing).toBeNull();
      expect(response.reason).toBe("no_exact_offer_on_page");
      expect(response.hotel_results?.map((row) => row.hotel_id)).toEqual(hotelIds);
      expect(response.hotel_results?.every((row) => row.status === "unknown" && row.offer_count === 0)).toBe(true);
    }

    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      "POST /v2/packages/validate",
      "POST /v2/packages/quotes",
      "POST /v2/packages/validate",
      "POST /v2/packages/quotes",
    ]);
    expect(calls[1].body).toMatchObject({ provider: "easyjet", max_hotels: 2, hotel_ids: hotelIds });
    expect(calls[3].body).toMatchObject({ provider: "tui_uk", max_hotels: 2, hotel_ids: hotelIds });
    expect(calls[1].body).not.toHaveProperty("hotel_id");
    expect(calls[1].body).not.toHaveProperty("source_hotel_id");
    expect(calls[3].body).not.toHaveProperty("check_in");
  });

  it.each([429, 503])("does not replay a supplier lookup after %i", async (status) => {
    const { vl, calls, sleeps } = make([
      { status, body: { error: { code: "unavailable", message: "limited" } } },
    ]);
    await expect(vl.packages.resolve("tui_uk", ["001234"])).rejects.toBeInstanceOf(VistaLinkError);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("does not automatically retry a batch quote", async () => {
    const batch = {
      provider: "tui_uk",
      origin: "LGW",
      destination: "TFS",
      departure_date: "2027-10-12",
      nights: 7,
      rooms: [{ adults: 2, children_ages: [] }],
      currency: "GBP" as const,
      max_hotels: 2,
      hotel_ids: [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
      ],
    };
    const { vl, calls, sleeps } = make([
      { status: 503, body: { error: { code: "unavailable", message: "retry" } } },
    ]);

    await expect(vl.packages.quotes(batch, { idempotencyKey: "saved-batch-1" })).rejects.toBeInstanceOf(VistaLinkError);

    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it.each([429, 503])("does not retry a single On the Beach quote after HTTP %i", async (status) => {
    const onTheBeachTrip = {
      ...trip,
      provider: "onthebeach",
      hotel_id: undefined,
      source_hotel_id: "000123",
    };
    const { vl, calls, sleeps } = make([
      { status, body: { error: { code: "unavailable", message: "retry" } } },
    ]);

    await expect(vl.packages.quotes(onTheBeachTrip, { idempotencyKey: "saved-beach-page-1" }))
      .rejects.toBeInstanceOf(VistaLinkError);

    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("does not retry a single On the Beach quote after a transport failure", async () => {
    const onTheBeachTrip = {
      ...trip,
      provider: "onthebeach",
      hotel_id: undefined,
      source_hotel_id: "000123",
    };
    const { vl, calls, sleeps } = make([new Error("connection reset")]);

    await expect(vl.packages.quotes(onTheBeachTrip, { idempotencyKey: "saved-beach-page-1" }))
      .rejects.toMatchObject({ code: "network_error" });

    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("generates and reuses an Idempotency-Key for quotes on a retry", async () => {
    const { vl, calls } = make([
      { status: 503, body: { error: { code: "unavailable", message: "retry" } } },
      { status: 200, body: { request_id: "r3", billing: null, truncated: false, client_reference: null, status: "unknown", offers: [], complete: false, cached: null, coverage: null, reason: "provider_unavailable", retry_after_s: null } },
    ]);
    await vl.packages.quotes(trip);
    const key = calls[0].headers.get("idempotency-key");
    expect(key).toMatch(/^[0-9a-f-]{32,36}$/);
    expect(calls[1].headers.get("idempotency-key")).toBe(key);
  });
});

describe("hotel-only Expedia preview", () => {
  it("sends an Expedia live rates request and retains its offer fields", async () => {
    const ratesResult: RatesResponse = {
      request_id: "req_expedia",
      billing: null,
      results: [{
        hotel_id: "11111111-1111-4111-8111-111111111111",
        input: 0,
        status: "observed",
        channel: "expedia",
        engine: null,
        rooms: [{
          room_id: "22222222-2222-4222-8222-222222222222",
          name: "Superior Room",
          listing_key: "expedia_room:000172",
          offers: [{
            offer_id: "off_t3c8e1a9b4f2d7e6a5c0b",
            channel: "expedia",
            listing_key: "expedia_room:000172",
            total: "486.00",
            currency: "EUR",
            rate_plan_code: "FLEXBB",
            payment: null,
            board: null,
            tax_total: null,
            fee_total: null,
          }],
        }],
      }],
    };
    const { vl, calls } = make([
      { status: 202, body: JOB("queued") },
      { status: 200, body: JOB("succeeded", { result: ratesResult }) },
    ]);
    const job = await vl.rates.live({
      hotels: ["11111111-1111-4111-8111-111111111111"],
      channel: "expedia",
      currency: "EUR",
      stay: {
        check_in: "2027-04-20",
        check_out: "2027-04-22",
        rooms: [{ adults: 2, children_ages: [] }],
      },
    }, { idempotencyKey: "expedia-preview-1" });
    const completed = await vl.jobs.get(job.job_id);
    const decoded = completed.result as RatesResponse;

    expect(calls[0].method).toBe("POST");
    expect(new URL(calls[0].url).pathname).toBe("/v2/rates");
    expect(calls[0].body).toMatchObject({ channel: "expedia", freshness: "live", currency: "EUR" });
    expect(calls[0].body).toMatchObject({ hotels: ["11111111-1111-4111-8111-111111111111"] });
    expect(calls[0].headers.get("idempotency-key")).toBe("expedia-preview-1");
    expect(decoded.results[0].channel).toBe("expedia");
    expect(decoded.results[0].rooms?.[0]?.offers?.[0]).toMatchObject({
      offer_id: "off_t3c8e1a9b4f2d7e6a5c0b",
      listing_key: "expedia_room:000172",
      rate_plan_code: "FLEXBB",
      total: "486.00",
      payment: null,
      board: null,
      tax_total: null,
      fee_total: null,
    });
  });
});
