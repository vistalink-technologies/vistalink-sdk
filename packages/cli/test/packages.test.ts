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
  client_reference: "ada-preview-1",
};

describe("packages CLI preview", () => {
  it("discovers released airport pairs", async () => {
    const h = harness(() => ({ status: 200, body: { providers: [] } }));
    expect(await h.run(["packages", "availability", "--json"])).toBe(0);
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
});
