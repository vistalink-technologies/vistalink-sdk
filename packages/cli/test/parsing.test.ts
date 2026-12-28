import { describe, expect, it } from "vitest";
import { hotelRef, hotelsFromFile, parseValue } from "../src/flags.js";
import { OPERATIONS } from "../src/generated/operations.js";
import { JOB, harness } from "./harness.js";

const H1 = "43d0be71-5f3c-4c8e-9a52-1d7e2b6f0a19";
const H2 = "9b2f3c11-0000-4c8e-9a52-1d7e2b6f0a20";

describe("value parsing (docs grammar)", () => {
  const rf = (p: string) => (p === "body.json" ? '{"a":1}' : "");
  it("scalars, lists, JSON and @file", () => {
    expect(parseValue("10", "integer", "limit", rf)).toBe(10);
    expect(() => parseValue("1.5", "integer", "limit", rf)).toThrow("integer");
    expect(parseValue("0.5", "number", "min-confidence", rf)).toBe(0.5);
    expect(parseValue("a,b , c", "list", "events", rf)).toEqual(["a", "b", "c"]);
    expect(parseValue('["a"]', "list", "events", rf)).toEqual(["a"]);
    expect(parseValue(`${H1},${H2}`, "list_or_json", "hotels", rf)).toEqual([H1, H2]);
    expect(parseValue('[{"name":"x"}]', "list_or_json", "hotels", rf)).toEqual([{ name: "x" }]);
    expect(parseValue("@body.json", "json", "stay", rf)).toEqual({ a: 1 });
    expect(() => parseValue("{nope", "json", "stay", rf)).toThrow("--stay expects JSON");
  });

  it("a bare word or an object (price_to_beat: auto | {total, currency})", () => {
    expect(parseValue("auto", "string_or_json", "price-to-beat", rf)).toBe("auto");
    expect(parseValue('{"total":"250.00","currency":"EUR"}', "string_or_json", "price-to-beat", rf)).toEqual({
      total: "250.00",
      currency: "EUR",
    });
    expect(parseValue("@body.json", "string_or_json", "price-to-beat", rf)).toEqual({ a: 1 });
    expect(() => parseValue("{nope", "string_or_json", "price-to-beat", rf)).toThrow("--price-to-beat expects JSON");
  });

  it("hotel references from bare arguments", () => {
    expect(hotelRef(H1)).toBe(H1);
    expect(hotelRef("https://www.booking.com/hotel/it/umilta-36.en-gb.html")).toEqual({ booking_url: "https://www.booking.com/hotel/it/umilta-36.en-gb.html" });
    expect(hotelRef("https://www.expedia.com/Rome-Hotels-Umilta-36.h12345.Hotel-Information")).toHaveProperty("expedia_url");
    expect(hotelRef("https://umilta36.com")).toEqual({ website_url: "https://umilta36.com" });
    expect(hotelRef("Umiltà 36", { city: "Rome", country: "IT" })).toEqual({ name: "Umiltà 36", city: "Rome", country: "IT" });
    expect(hotelsFromFile(`# hotels\n${H1}\n\nhttps://umilta36.com\n{"name":"X","city":"Rome"}\n`)).toEqual([
      H1,
      { website_url: "https://umilta36.com" },
      { name: "X", city: "Rome" },
    ]);
  });
});

describe("commands → requests", () => {
  it('search "<query>" with convenience filters', async () => {
    const h = harness([{ status: 200, body: { request_id: "r", search_id: "s", status: "completed", hotels: [] } }]);
    const code = await h.run([
      "search", "rooftop near the Pantheon", "--city", "Rome", "--country", "IT", "--check-in", "2026-11-14", "--check-out", "2026-11-16",
      "--adults", "2", "--budget-max", "400", "--currency", "EUR", "--ranking", "semantic", "--limit", "5",
    ]);
    expect(code).toBe(0);
    expect(h.sent[0].method).toBe("POST");
    expect(h.sent[0].url.pathname).toBe("/v2/search");
    expect(h.sent[0].body).toEqual({
      query: "rooftop near the Pantheon",
      currency: "EUR",
      ranking: "semantic",
      limit: 5,
      filters: {
        location: { city: "Rome", country: "IT" },
        stay: { check_in: "2026-11-14", check_out: "2026-11-16", rooms: [{ adults: 2 }] },
        budget: { max: "400", currency: "EUR" },
      },
    });
    expect(h.sent[0].headers.get("authorization")).toBe("Bearer vl_test_envkey123456");
  });

  it("search run (docs grammar) and the budget/currency rule", async () => {
    const h = harness([{ status: 200, body: { request_id: "r", status: "completed", hotels: [] } }]);
    expect(await h.run(["search", "run", "--query", "x", "--filters", '{"min_stars":4}', "--limit", "3"])).toBe(0);
    expect(h.sent[0].body).toEqual({ query: "x", filters: { min_stars: 4 }, limit: 3 });
    expect(await h.run(["search", "x", "--budget-max", "400"])).toBe(2);
    expect(h.err).toContain("--currency");
    expect(await h.run(["search"])).toBe(2);
  });

  it("search accepts a cursor by itself for the next page", async () => {
    const h = harness([{ status: 200, body: { request_id: "r", search_id: "s", status: "completed", hotels: [], next_cursor: null } }]);
    expect(await h.run(["--json", "search", "run", "--cursor", "cursor_page_2"])).toBe(0);
    expect(h.sent[0].body).toEqual({ cursor: "cursor_page_2" });
    expect(JSON.parse(h.out).search_id).toBe("s");
  });

  it("hotel <id> and hotels get <id> map flags to the query string", async () => {
    const h = harness([{ status: 200, body: { request_id: "r", hotel_id: H1, core: { name: "Umiltà 36" } } }]);
    for (const argv of [["hotel", H1], ["hotels", "get", H1]]) {
      expect(await h.run([...argv, "--sections", "core,rooms", "--check-in", "2026-11-14", "--check-out", "2026-11-16", "--search-id", "srch_1"])).toBe(0);
    }
    for (const s of h.sent) {
      expect(s.method).toBe("GET");
      expect(s.url.pathname).toBe(`/v2/hotels/${H1}`);
      expect(Object.fromEntries(s.url.searchParams)).toEqual({ sections: "core,rooms", check_in: "2026-11-14", check_out: "2026-11-16", search_id: "srch_1" });
    }
  });

  it("rates <ids...> --live waits for the job and prints its result", async () => {
    const result = { request_id: "r", results: [{ input: 0, hotel_id: H1, status: "observed", channel: "direct", rooms: [] }] };
    const h = harness((req) => (req.method === "POST" ? { status: 202, body: JOB("queued") } : { status: 200, body: JOB("succeeded", { result }) }));
    const code = await h.run(["rates", H1, "https://umilta36.com", "--check-in", "2026-11-14", "--check-out", "2026-11-16", "--live", "--channel", "direct", "--json"]);
    expect(code).toBe(0);
    expect(h.sent[0].body).toEqual({
      hotels: [H1, { website_url: "https://umilta36.com" }],
      stay: { check_in: "2026-11-14", check_out: "2026-11-16" },
      channel: "direct",
      freshness: "live",
    });
    expect(h.sent[0].headers.get("idempotency-key")).toBeTruthy();
    expect(h.sent[1].url.pathname).toBe("/v2/jobs/job_1");
    expect(JSON.parse(h.out)).toEqual(result);
  });

  it("surfaces the Free live-rate daily cap without retrying until the reset", async () => {
    const details = { reason: "free_live_daily_cap", cap: 30, used: 30, remaining: 0, resets_at: 1_798_761_600, retryable: true };
    const h = harness([{
      status: 429,
      body: { error: { code: "rate_limited", message: "Free live rates daily cap reached", request_id: "req_cap", details } },
      headers: { "Retry-After": "43200" },
    }]);
    const code = await h.run(["--json", "rates", H1, "--check-in", "2026-11-14", "--check-out", "2026-11-16", "--live"]);
    expect(code).toBe(7);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].url.pathname).toBe("/v2/rates");
    expect(h.sent[0].body).toMatchObject({ hotels: [H1], freshness: "live", stay: { check_in: "2026-11-14", check_out: "2026-11-16" } });
    expect(JSON.parse(h.err).error).toMatchObject({ code: "rate_limited", request_id: "req_cap", details });
  });

  it("rates get (cached) sends no Idempotency-Key unless given", async () => {
    const h = harness([{ status: 200, body: { request_id: "r", results: [] } }]);
    await h.run(["rates", "get", "--hotels", `${H1},${H2}`, "--stay", '{"check_in":"2026-11-14","check_out":"2026-11-16"}']);
    expect(h.sent[0].body.hotels).toEqual([H1, H2]);
    expect(h.sent[0].headers.has("idempotency-key")).toBe(false);
    await h.run(["rates", "get", "--hotels", H1, "--check-in", "2026-11-14", "--check-out", "2026-11-15", "--idempotency-key", "k1"]);
    expect(h.sent[1].headers.get("idempotency-key")).toBe("k1");
  });

  it("rates get sends the Expedia live body and preserves returned offer fields", async () => {
    const result = {
      request_id: "req_expedia",
      billing: null,
      results: [{
        hotel_id: H1,
        input: 0,
        status: "observed",
        channel: "expedia",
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
    const h = harness((req) => req.url.pathname === "/v2/rates"
      ? { status: 202, body: JOB("queued") }
      : { status: 200, body: JOB("succeeded", { result }) });
    expect(await h.run([
      "rates", "get",
      "--hotels", H1,
      "--stay", '{"check_in":"2027-04-20","check_out":"2027-04-22","rooms":[{"adults":2,"children_ages":[]}]}',
      "--channel", "expedia",
      "--freshness", "live",
      "--currency", "EUR",
      "--json",
    ])).toBe(0);
    expect(h.sent[0].body).toEqual({
      hotels: [H1],
      stay: { check_in: "2027-04-20", check_out: "2027-04-22", rooms: [{ adults: 2, children_ages: [] }] },
      channel: "expedia",
      freshness: "live",
      currency: "EUR",
    });
    expect(h.sent[0].headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{32,36}$/);
    expect(h.sent[1].url.pathname).toBe("/v2/jobs/job_1");
    const observed = JSON.parse(h.out).results[0];
    expect(observed.channel).toBe("expedia");
    expect(observed.rooms[0].offers[0]).toMatchObject({
      offer_id: "off_t3c8e1a9b4f2d7e6a5c0b",
      listing_key: "expedia_room:000172",
      rate_plan_code: "FLEXBB",
      payment: null,
      board: null,
      tax_total: null,
      fee_total: null,
    });
  });

  it("rates batch --file waits and downloads the NDJSON", async () => {
    const ndjson = `{"hotel_id":"${H1}","status":"observed"}\n{"hotel_id":"${H2}","status":"unknown"}\n`;
    const h = harness(
      (req) =>
        req.url.hostname === "files.test"
          ? { status: 200, text: ndjson }
          : req.method === "POST"
            ? { status: 202, body: JOB("queued", { kind: "rates.batch" }) }
            : { status: 200, body: JOB("succeeded", { kind: "rates.batch", result_url: "https://files.test/r.ndjson?sig=abc" }) },
      { files: { "hotels.txt": `${H1}\n${H2}\n` } },
    );
    const code = await h.run(["rates", "batch", "--file", "hotels.txt", "--check-in", "2026-11-14", "--check-out", "2026-11-16", "--out", "out.ndjson"]);
    expect(code).toBe(0);
    expect(h.sent[0].body).toEqual({ hotels: [H1, H2], stays: [{ check_in: "2026-11-14", check_out: "2026-11-16" }] });
    expect(h.sent[0].headers.get("idempotency-key")).toBeTruthy();
    const download = h.sent.find((s) => s.url.hostname === "files.test")!;
    expect(download.headers.has("authorization")).toBe(false);
    expect(h.written["out.ndjson"]).toBe(ndjson);
  });

  it("rates batch downloads GET /v2/jobs/{id}/result with the key when result_url is null", async () => {
    const ndjson = `{"hotel_id":"${H1}","status":"observed"}\n`;
    const h = harness(
      (req) =>
        req.url.pathname === "/v2/jobs/job_1/result"
          ? { status: 200, text: ndjson, headers: { "content-type": "application/x-ndjson" } }
          : req.method === "POST"
            ? { status: 202, body: JOB("queued", { kind: "rates.batch" }) }
            : { status: 200, body: JOB("succeeded", { kind: "rates.batch", result_url: null }) },
      { files: { "hotels.txt": `${H1}\n` } },
    );
    expect(await h.run(["rates", "batch", "--file", "hotels.txt", "--check-in", "2026-11-14", "--check-out", "2026-11-16"])).toBe(0);
    const dl = h.sent.at(-1)!;
    expect(`${dl.method} ${dl.url.pathname}`).toBe("GET /v2/jobs/job_1/result");
    expect(dl.headers.get("authorization")).toBe("Bearer vl_test_envkey123456");
    expect(h.out).toBe(ndjson);
  });

  it("jobs wait downloads a rates.batch result; jobs result prints the NDJSON", async () => {
    const ndjson = `{"hotel_id":"${H1}","status":"observed"}\n{"hotel_id":"${H2}","status":"unknown"}\n`;
    const h = harness((req) =>
      req.url.pathname.endsWith("/result")
        ? { status: 200, text: ndjson, headers: { "content-type": "application/x-ndjson" } }
        : { status: 200, body: JOB("succeeded", { kind: "rates.batch", result_url: null }) },
    );
    expect(await h.run(["jobs", "wait", "job_1", "--out", "r.ndjson"])).toBe(0);
    expect(h.written["r.ndjson"]).toBe(ndjson);
    expect(h.sent.map((s) => s.url.pathname)).toEqual(["/v2/jobs/job_1", "/v2/jobs/job_1/result"]);
    expect(await h.run(["jobs", "wait", "job_1", "--no-download", "--json"])).toBe(0);
    expect(JSON.parse(h.out).kind).toBe("rates.batch");
    expect(await h.run(["jobs", "result", "job_1"])).toBe(0);
    expect(h.out.endsWith(ndjson)).toBe(true);
    expect(h.sent.at(-1)!.url.pathname).toBe("/v2/jobs/job_1/result");
  });

  it("bookings create --payment-mode takes the three modes and prints the next step", async () => {
    const handoff = { booking_id: "bk_2", status: "requires_user_action", hotel_id: H1, payment: { mode: "external", status: "pending" }, handoff: { url: "https://engine.test/prefilled" } };
    const h = harness([{ status: 202, body: { booking_id: "bk_2", status: "queued", hotel_id: H1 } }, { status: 200, body: handoff }]);
    const base = ["bookings", "create", "--hotel-id", H1, "--offer-id", "off_1", "--stay", '{"check_in":"2026-11-14","check_out":"2026-11-16"}', "--guests", '[{"room":0,"lead":{"first_name":"Ada","last_name":"Rossi","email":"ada@example.com","phone":"+390600000000"}}]'];
    expect(await h.run([...base, "--payment-mode", "external", "--wait"])).toBe(0);
    expect(h.sent[0].body.payment).toEqual({ mode: "external" });
    expect(h.sent[0].headers.get("idempotency-key")).toBeTruthy();
    expect(h.out).toMatch(/next\s+external: send the guest to https:\/\/engine\.test\/prefilled/);
    expect(h.err).toContain("next: external → https://engine.test/prefilled");
    expect(await h.run([...base, "--payment-mode", "handoff", "--return-url", "https://p.example/done"])).toBe(0);
    expect(h.sent.at(-1)!.body.payment).toEqual({ mode: "handoff", return_url: "https://p.example/done" });
    expect(await h.run([...base, "--payment-mode", "card"])).toBe(2);
  });

  it("a canceled booking renders as final", async () => {
    const h = harness([{ status: 200, body: { booking_id: "bk_3", status: "canceled", hotel_id: H1, payment: { mode: "checkout", status: "expired" } } }]);
    expect(await h.run(["bookings", "cancel", "bk_3"])).toBe(0);
    expect(h.out).toMatch(/status\s+canceled/);
    expect(h.out).not.toContain("next");
  });

  it("rooms reconcile --hotel --source --supplied", async () => {
    const h = harness([{ status: 202, body: JOB("queued", { kind: "rooms.reconcile" }) }], {
      files: { "rooms.json": '[{"key":"SUP-K","name":"Superior King","size_m2":28}]' },
    });
    const code = await h.run([
      "rooms", "reconcile", "--hotel", H1, "--source", "booking_url=https://www.booking.com/hotel/it/umilta-36.html",
      "--source", "website_url=https://umilta36.com", "--supplied", "rooms.json", "--no-wait", "--json",
    ]);
    expect(code).toBe(0);
    expect(h.sent[0].body).toEqual({
      hotel_id: H1,
      sources: [
        { kind: "booking_url", url: "https://www.booking.com/hotel/it/umilta-36.html" },
        { kind: "website_url", url: "https://umilta36.com" },
        { kind: "rooms", label: "supplied", rooms: [{ key: "SUP-K", name: "Superior King", size_m2: 28 }] },
      ],
    });
    expect(JSON.parse(h.out).job_id).toBe("job_1");
    expect(await h.run(["rooms", "reconcile", "--hotel", H1, "--source", "airbnb=https://x"])).toBe(2);
  });

  it("bookings create --data @file with --idempotency-key; get; cancel", async () => {
    const booking = { booking_id: "bk_1", status: "requires_payment", hotel_id: H1, payment: { mode: "checkout", status: "pending", checkout_url: "https://checkout.stripe.com/c/pay/cs_1", payee: "property" } };
    const h = harness([{ status: 202, body: booking }], {
      files: {
        "booking.json": JSON.stringify({
          hotel_id: H1, offer_id: "off_1", stay: { check_in: "2026-11-14", check_out: "2026-11-16" },
          guests: [{ room: 0, lead: { first_name: "Ada", last_name: "Rossi", email: "ada@example.com", phone: "+390600000000" } }], payment: { mode: "checkout" },
        }),
      },
    });
    expect(await h.run(["bookings", "create", "--data", "@booking.json", "--special-requests", "Late arrival", "--idempotency-key", "bk-ada-1"])).toBe(0);
    expect(h.sent[0].headers.get("idempotency-key")).toBe("bk-ada-1");
    expect(h.sent[0].body.special_requests).toBe("Late arrival");
    expect(h.out).toContain("checkout.stripe.com");
    await h.run(["bookings", "get", "bk_1"]);
    await h.run(["bookings", "cancel", "bk_1"]);
    expect(h.sent.slice(1).map((s) => `${s.method} ${s.url.pathname}`)).toEqual(["GET /v2/bookings/bk_1", "POST /v2/bookings/bk_1/cancel"]);
    expect(await h.run(["bookings", "create", "--hotel-id", H1])).toBe(2);
    expect(h.err).toContain("Missing required --offer-id");
  });

  it("jobs list/get/wait/cancel and webhooks commands", async () => {
    const h = harness((req) => {
      if (req.url.pathname === "/v2/jobs") return { status: 200, body: { request_id: "r", jobs: [JOB("succeeded")], next_cursor: null } };
      if (req.url.pathname.startsWith("/v2/jobs/")) return { status: 200, body: JOB("succeeded") };
      if (req.url.pathname === "/v2/webhooks" && req.method === "POST") return { status: 201, body: { request_id: "r", webhook_id: "wh_1", url: "https://x.example/h", events: ["booking.updated"], created_at: "2026-10-07T12:00:00Z", secret: "whsec_1" } };
      if (req.method === "DELETE") return { status: 204 };
      return { status: 200, body: { request_id: "r", webhooks: [] } };
    });
    expect(await h.run(["jobs", "list", "--kind", "rates.live", "--limit", "5"])).toBe(0);
    expect(Object.fromEntries(h.sent[0].url.searchParams)).toEqual({ kind: "rates.live", limit: "5" });
    expect(await h.run(["jobs", "wait", "job_1"])).toBe(0);
    expect(await h.run(["jobs", "cancel", "job_1"])).toBe(0);
    expect(await h.run(["webhooks", "create", "--url", "https://x.example/h", "--events", "booking.updated,rates.completed"])).toBe(0);
    expect(h.sent.at(-1)!.body).toEqual({ url: "https://x.example/h", events: ["booking.updated", "rates.completed"] });
    expect(h.out).toContain("whsec_1");
    expect(await h.run(["webhooks", "delete", "wh_1"])).toBe(0);
    expect(h.sent.at(-1)!.method).toBe("DELETE");
    expect(h.out.endsWith("deleted\n")).toBe(true);
    expect(await h.run(["webhooks", "delete", "wh_1", "--json"])).toBe(0);
    expect(JSON.parse(h.out.slice(h.out.lastIndexOf("{")))).toEqual({ webhook_id: "wh_1", deleted: true });
  });

  it("resolve <inputs...> builds identifiers", async () => {
    const h = harness([{ status: 200, body: { request_id: "r", billing: null, results: [] } }]);
    await h.run(["resolve", "https://www.booking.com/hotel/it/umilta-36.en-gb.html", "Umiltà 36", "--city", "Rome", "--country", "IT"]);
    expect(h.sent[0].body).toEqual({
      identifiers: [{ booking_url: "https://www.booking.com/hotel/it/umilta-36.en-gb.html" }, { name: "Umiltà 36", city: "Rome", country: "IT" }],
    });
  });

  it("unknown options and commands are usage errors (exit 2)", async () => {
    const h = harness();
    expect(await h.run(["search", "run", "--nope", "x"])).toBe(2);
    expect(await h.run(["frobnicate"])).toBe(2);
    expect(await h.run(["--help"])).toBe(0);
    expect(h.sent).toHaveLength(0);
  });

  it.each([
    [["frobnicate", "--json"]],
    [["search", "run", "--nope", "--json"]],
    [["jobs", "get", "--json"]],
    [["search", "run", "--json", "--city"]],
  ])("--json turns Commander parse errors into one JSON error: %j", async (argv) => {
    const h = harness();
    expect(await h.run(argv)).toBe(2);
    const parsed = JSON.parse(h.err);
    expect(parsed.error).toMatchObject({ code: "usage" });
    expect(parsed.error.message).toBeTruthy();
    expect(h.out).toBe("");
    expect(h.sent).toHaveLength(0);
  });

  it("studio explains both CLIs, Node 22, pairing and local versus remote keys", async () => {
    const h = harness([], { withKey: false, nodeVersion: "v20.19.0" });
    expect(await h.run(["studio"])).toBe(0);
    expect(h.out).toContain("One install provides the VistaLink API CLI and VistaLink Studio");
    expect(h.out).toContain("Studio requires Node.js 22 or newer");
    expect(h.out).toContain("vistalink keys list");
    expect(h.out).toContain("vistalink studio keys list");
    expect(h.out).toContain("https://vistalink.com/developers/agents/studio");
    expect(h.out).toContain("https://vistalink.com/developers/dashboard?tab=overview#workspace-cli");
    expect(h.out).toContain("https://vistalink.com/developers/onboarding?tier=free");

    const j = harness([], { withKey: false, nodeVersion: "v22.1.0" });
    expect(await j.run(["studio", "--json"])).toBe(0);
    const result = JSON.parse(j.out);
    expect(result.node).toEqual({ version: "v22.1.0", required: ">=22 for Studio", ok: true });
    expect(result.keys.local).toContain("vistalink keys list");
    expect(result.keys.remote).toContain("vistalink studio keys list");
  });

  it("bundles Studio commands and accepts JSON before or after the Studio command", async () => {
    const h = harness([], { runStudio: async () => 7 });
    expect(await h.run(["--json", "studio", "keys", "list"])).toBe(7);
    expect(h.studioCalls[0]).toEqual(["keys", "list", "--json"]);
    expect(await h.run(["studio", "--json", "keys", "list"])).toBe(7);
    expect(h.studioCalls[1]).toEqual(["--json", "keys", "list"]);
    expect(await h.run(["studio", "keys", "list", "--json"])).toBe(7);
    expect(h.studioCalls[2]).toEqual(["keys", "list", "--json"]);
    expect(await h.run(["studio", "--help"])).toBe(7);
    expect(h.studioCalls[3]).toEqual(["--help"]);
  });

  it("requires Node 22 only for embedded Studio commands", async () => {
    const bare = harness([], { withKey: false, nodeVersion: "v20.19.0" });
    expect(await bare.run(["studio"])).toBe(0);
    expect(bare.out).toContain("Studio requires Node.js 22 or newer");

    const command = harness([], { nodeVersion: "v20.19.0" });
    expect(await command.run(["studio", "keys", "list"])).toBe(2);
    expect(command.err).toContain("requires Node.js 22 or newer");
    expect(command.studioCalls).toHaveLength(0);

    const json = harness([], { nodeVersion: "v20.19.0" });
    expect(await json.run(["--json", "studio", "keys", "list"])).toBe(2);
    expect(JSON.parse(json.err).error).toMatchObject({ code: "studio_node_version" });
    expect(json.out).toBe("");
  });

  it("rejects API-only options on Studio commands with the matching Studio settings", async () => {
    for (const argv of [
      ["--profile", "local", "studio", "keys", "list"],
      ["--base-url", "https://api.example.test", "studio", "keys", "list"],
      ["studio", "--profile", "local", "keys", "list"],
      ["studio", "--base-url", "https://api.example.test", "keys", "list"],
    ]) {
      const h = harness();
      expect(await h.run(argv)).toBe(2);
      expect(h.err).toContain("VISTALINK_STUDIO_HOME");
      expect(h.err).toContain("--origin URL");
      expect(h.studioCalls).toHaveLength(0);
    }
  });

  it("generated help descriptions retain the full normalized text", () => {
    const field = OPERATIONS.find((o) => o.key === "POST /v2/rooms/reconcile")!.body!.find((f) => f.name === "min_confidence")!;
    expect(field.description).toBe("Lowest match confidence, above 0 and at most 1, for two listings to be grouped as one room; weaker pairs stay in `unmatched`.");
  });

  it("rates help includes the Free test-key live limits from the spec", async () => {
    const h = harness([], { withKey: false });
    await h.run(["rates", "--help"]);
    const help = (h.out + h.err).replace(/\s+/g, " ");
    expect(help).toContain("Free test key limits are under --freshness");
    expect(help).toContain("up to 10 direct hotel inputs per job and 30 submitted rows per workspace per UTC day");
  });
});
