import { describe, expect, it } from "vitest";
import { harness } from "./harness.js";

const trip = {
  provider: "easyjet",
  origin: "LTN",
  destination: "BCN",
  departure_date: "2027-10-12",
  nights: 7,
  rooms: [{ adults: 2, children_ages: [] }],
  currency: "GBP",
  max_hotels: 1,
  hotel_id: "11111111-1111-4111-8111-111111111111",
  client_reference: "ada-preview-1",
};

describe("packages CLI preview", () => {
  it("makes one attempt when an On the Beach page is unavailable", async () => {
    const body = { ...trip, provider: "onthebeach", origin: "MAN", destination: "FAO", page: 5 };
    const h = harness(() => ({ status: 503, body: { error: { code: "unavailable", message: "stop" } } }));
    const exit = await h.run(["packages", "quotes", "--data", JSON.stringify(body),
      "--idempotency-key", "second-window", "--json"]);
    expect(exit).not.toBe(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].body).toEqual(body);
    expect(h.sent[0].headers.get("idempotency-key")).toBe("second-window");
  });

  it("discovers released airport pairs", async () => {
    const providers = [
      { provider: "tui_uk", routes: ["LGW-TFS"], batch_enabled: true },
      { provider: "easyjet", routes: ["LTN-BCN"], batch_enabled: false },
    ];
    const h = harness(() => ({ status: 200, body: { providers } }));
    expect(await h.run(["packages", "availability", "--json"])).toBe(0);
    expect(JSON.parse(h.out).providers).toEqual(providers);
    expect(h.sent[0].url.pathname).toBe("/v2/packages/availability");
  });

  it("exposes providers, validate and quotes commands with an Idempotency-Key", async () => {
    const h = harness((req) => {
      if (req.url.pathname === "/v2/packages/providers") {
        return { status: 200, body: { request_id: "r1", billing: null, providers: [] } };
      }
      if (req.url.pathname === "/v2/packages/validate") {
        return { status: 200, body: { request_id: "r2", billing: null, query: req.body, access: "available", availability_checked: false, maximum_charge: null } };
      }
      if (req.url.pathname === "/v2/packages/quotes") {
        return { status: 200, body: { request_id: "r3", billing: null, truncated: false, client_reference: "ada-preview-1", status: "unknown", offers: [], complete: false, cached: null, coverage: null, reason: "provider_unavailable", retry_after_s: null } };
      }
      return { status: 404, body: { error: { code: "not_found", message: "unexpected route" } } };
    });

    expect(await h.run(["packages", "providers", "--json"])).toBe(0);
    expect(await h.run(["packages", "validate", "--data", JSON.stringify(trip), "--json"])).toBe(0);
    expect(await h.run(["packages", "quotes", "--data", JSON.stringify(trip), "--idempotency-key", "saved-search-1", "--json"])).toBe(0);
    expect(h.err).toBe("");
    expect(h.sent.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "GET /v2/packages/providers",
      "POST /v2/packages/validate",
      "POST /v2/packages/quotes",
    ]);
    expect(h.sent[1].body).toEqual(trip);
    expect(h.sent[2].body).toEqual(trip);
    expect(h.sent[2].headers.get("idempotency-key")).toBe("saved-search-1");
  });

  it("generates an Idempotency-Key when a quote key is omitted", async () => {
    const h = harness([{ status: 200, body: { request_id: "r3" } }]);
    expect(await h.run(["packages", "quotes", "--data", JSON.stringify(trip), "--json"])).toBe(0);
    expect(h.sent[0].headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{32,36}$/);
  });

  it("preserves leading zeroes and duplicate supplier IDs", async () => {
    const ids = ["001234", "005678", "001234"];
    const h = harness([{ status: 200, body: {
      request_id: "lookup", billing: null,
      results: ids.map((_, input) => ({ input, status: "unmapped", hotel_id: null })),
    } }]);
    expect(await h.run(["packages", "resolve", "--provider", "tui_uk", "--source-hotel-ids", ids.join(","), "--json"])).toBe(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].url.pathname).toBe("/v2/packages/resolve");
    expect(h.sent[0].body).toEqual({ provider: "tui_uk", source_hotel_ids: ids });
    expect(JSON.parse(h.out).results[2].input).toBe(2);
  });

  it("checks package coverage for canonical hotel IDs", async () => {
    const hotelIds = [trip.hotel_id, "22222222-2222-4222-8222-222222222222"];
    const h = harness([{ status: 200, body: {
      request_id: "req_coverage", billing: null,
      results: [
        { hotel_id: hotelIds[0], providers: { easyjet: { status: "mapped" }, tui_uk: { status: "ambiguous" } } },
        { hotel_id: hotelIds[1], providers: { easyjet: { status: "unmapped" } } },
      ],
    } }]);
    expect(await h.run(["packages", "coverage", "--hotel-ids", hotelIds.join(","), "--json"])).toBe(0);
    expect(h.sent[0].method).toBe("POST");
    expect(h.sent[0].url.pathname).toBe("/v2/packages/coverage");
    expect(h.sent[0].body).toEqual({ hotel_ids: hotelIds });
    expect(JSON.parse(h.out).results[0].providers.tui_uk.status).toBe("ambiguous");
  });

  it("renders provider coverage as a table", async () => {
    const h = harness([{ status: 200, body: {
      request_id: "req_coverage", billing: null,
      results: [{ hotel_id: trip.hotel_id, providers: { easyjet: { status: "mapped" } } }],
    } }]);
    expect(await h.run(["packages", "coverage", "--hotel-ids", trip.hotel_id])).toBe(0);
    expect(h.out).toMatch(/HOTEL_ID\s+EASYJET/);
    expect(h.out).toContain("mapped");
  });
});
