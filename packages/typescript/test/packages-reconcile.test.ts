import { describe, expect, it } from "vitest";
import {
  VistaLink,
  VistaLinkError,
  type HotelCoverage,
  type PackageReconcileRow,
  type ResolveResult,
  type VistaLinkOptions,
} from "../src/index.js";
import { mockFetch, noSleep } from "./helpers.js";

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function resolveResult(
  input: number,
  hotelId: string,
  match: "exact" | "verified" | "probable" = "exact",
): ResolveResult {
  return { input, status: "resolved", match, hotel_id: hotelId, basis: "hotel_id" };
}

function coverage(hotelId: string, status: "mapped" | "unmapped" | "ambiguous" = "mapped"): HotelCoverage {
  return { hotel_id: hotelId, providers: { easyjet: { status } } };
}

function resolveResponse(results: unknown[], requestId = "req_resolve") {
  return { request_id: requestId, billing: null, results };
}

function make(fetch: NonNullable<VistaLinkOptions["fetch"]>): VistaLink {
  return new VistaLink({ baseUrl: "https://api.test", fetch, sleep: noSleep, maxRetries: 0 });
}

function mockClient(replies: Parameters<typeof mockFetch>[0]) {
  const mock = mockFetch(replies);
  return { vl: make(mock.fetch), calls: mock.calls };
}

describe("packages.reconcile", () => {
  it("preserves paused mappings without inferring readiness or quoting", async () => {
    const { vl, calls } = mockClient([{ status: 200, body: {
      request_id: "req_cov", billing: null, results: [{
        hotel_id: ID_A,
        providers: { tui_uk: { status: "mapped", live_ready: false }, easyjet: { status: "unmapped" } },
      }],
    } }]);
    const rows = await vl.packages.reconcile([
      { reference: "one", hotel_id: ID_A }, { reference: "two", hotel_id: ID_A },
    ]);
    expect(calls).toHaveLength(1);
    expect(rows.map(row => row.reference)).toEqual(["one", "two"]);
    for (const row of rows) {
      expect(row.coverage?.providers.tui_uk?.status).toBe("mapped");
      expect(row.coverage?.providers.tui_uk?.live_ready).toBe(false);
      expect(row.coverage?.providers.easyjet?.live_ready).toBeUndefined();
    }
  });

  it("rejects malformed batch_group values during reconciliation", async () => {
    const { vl } = mockClient([{ status: 200, body: {
      request_id: "req_cov", billing: null, results: [{
        hotel_id: ID_A,
        providers: { easyjet: { status: "mapped", batch_group: true } },
      }],
    } }]);

    await expect(vl.packages.reconcile([{ reference: "synthetic", hotel_id: ID_A }]))
      .rejects.toMatchObject({ code: "invalid_response" });
  });

  it("restores shuffled subset inputs, deduplicates aliases in caller order, and keeps references local", async () => {
    const { vl, calls } = mockClient([
      {
        status: 200,
        body: resolveResponse([
          resolveResult(1, ID_B.toUpperCase(), "exact"),
          resolveResult(0, ID_A.toUpperCase(), "verified"),
        ]),
      },
      {
        status: 200,
        body: { request_id: "req_coverage", billing: null, results: [coverage(ID_B, "unmapped"), coverage(ID_A)] },
      },
    ]);
    const rows: PackageReconcileRow[] = [
      { reference: "repeat", identifier: { website_url: "https://first.example" } },
      { reference: "repeat", hotel_id: ID_B.toUpperCase() },
      { reference: "resolved alias", identifier: { booking_url: "https://www.booking.com/hotel/it/second.html" } },
      { reference: "direct alias", hotel_id: ID_A },
    ];

    const result = await vl.packages.reconcile(rows);

    expect(calls).toHaveLength(2);
    expect(new URL(calls[0].url).pathname).toBe("/v2/hotels/resolve");
    expect(calls[0].body).toEqual({
      identifiers: [
        { website_url: "https://first.example" },
        { booking_url: "https://www.booking.com/hotel/it/second.html" },
      ],
    });
    expect(JSON.stringify(calls[0].body)).not.toContain("reference");
    expect(new URL(calls[1].url).pathname).toBe("/v2/packages/coverage");
    expect(calls[1].body).toEqual({ hotel_ids: [ID_A, ID_B] });

    expect(result.map((row) => row.reference)).toEqual([
      "repeat",
      "repeat",
      "resolved alias",
      "direct alias",
    ]);
    expect(result.map((row) => row.resolution?.input ?? null)).toEqual([0, null, 1, null]);
    expect(result.map((row) => row.resolve_request_id)).toEqual([
      "req_resolve",
      null,
      "req_resolve",
      null,
    ]);
    expect(result.map((row) => row.coverage_request_id)).toEqual([
      "req_coverage",
      "req_coverage",
      "req_coverage",
      "req_coverage",
    ]);
    expect(result[0].coverage?.hotel_id).toBe(ID_A);
    expect(result[1].coverage?.providers.easyjet.status).toBe("unmapped");
    expect(result[2].coverage?.hotel_id).toBe(ID_B);
    expect(result[3].coverage?.hotel_id).toBe(ID_A);
    expect(result[0].coverage).not.toBe(result[3].coverage);
    expect(result[0].coverage?.providers).not.toBe(result[3].coverage?.providers);
    expect(result[0].coverage?.providers.easyjet).not.toBe(result[3].coverage?.providers.easyjet);
  });

  it("uses direct canonical IDs without resolving and snapshots references before awaiting coverage", async () => {
    let beginCoverage!: () => void;
    let release!: (response: Response) => void;
    const started = new Promise<void>((resolve) => { beginCoverage = resolve; });
    const waiting = new Promise<Response>((resolve) => { release = resolve; });
    const vl = make(async (request) => {
      expect(new URL(request.url).pathname).toBe("/v2/packages/coverage");
      beginCoverage();
      return waiting;
    });
    const rows: PackageReconcileRow[] = [{ reference: "original reference", hotel_id: ID_A }];

    const pending = vl.packages.reconcile(rows);
    await started;
    rows[0].reference = "mutated while pending";
    release(json({ request_id: "req_direct", billing: null, results: [coverage(ID_A)] }));
    const [result] = await pending;

    expect(result.reference).toBe("original reference");
    expect(result.resolution).toBeNull();
    expect(result.resolve_request_id).toBeNull();
    expect(result.coverage?.hotel_id).toBe(ID_A);
    expect(result.coverage_request_id).toBe("req_direct");
  });

  it.each(["/v2/hotels/resolve", "/v2/packages/coverage"])("cancels the in-flight %s request", async (path) => {
    const controller = new AbortController();
    let sawAbort = false;
    const vl = make(async (request) => {
      if (new URL(request.url).pathname !== path) {
        expect(new URL(request.url).pathname).toBe("/v2/hotels/resolve");
        return json(resolveResponse([resolveResult(0, ID_A)]));
      }
      expect(request.signal.aborted).toBe(false);
      controller.abort();
      sawAbort = request.signal.aborted;
      throw new DOMException("Request aborted", "AbortError");
    });

    await expect(vl.packages.reconcile(
      [{ reference: "signal", identifier: { website_url: "https://signal.example" } }],
      { signal: controller.signal },
    )).rejects.toThrow("Request aborted");

    expect(sawAbort).toBe(true);
  });

  it("leaves probable and unresolved identifiers without coverage", async () => {
    const { vl, calls } = mockClient([
      {
        status: 200,
        body: resolveResponse([
          resolveResult(2, ID_A, "probable"),
          { input: 0, status: "known_unindexed", reason: "not_indexed" },
          { input: 1, status: "unresolved", reason: "not_found" },
          { input: 3, status: "unsupported", reason: "expedia_not_ingested" },
        ]),
      },
    ]);
    const result = await vl.packages.reconcile([
      { reference: "known", identifier: { website_url: "https://known.example" } },
      { reference: "missing", identifier: { booking_hotel_id: "1" } },
      { reference: "probable", identifier: { name: "Hotel", city: "Rome" } },
      { reference: "unsupported", identifier: { expedia_url: "https://www.expedia.com/x.h1" } },
    ]);

    expect(calls).toHaveLength(1);
    expect(result.map((row) => row.resolution?.status)).toEqual([
      "known_unindexed",
      "unresolved",
      "resolved",
      "unsupported",
    ]);
    expect(result.every((row) => row.coverage === null && row.coverage_request_id === null)).toBe(true);
    expect(result.every((row) => row.resolve_request_id === "req_resolve")).toBe(true);
  });

  it("batches more than 100 unique IDs sequentially and associates each chunk request ID", async () => {
    const chunks: string[][] = [];
    let active = 0;
    let maxActive = 0;
    const vl = make(async (request) => {
      const body = await request.json() as { hotel_ids: string[] };
      chunks.push(body.hotel_ids);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      const chunkIndex = chunks.length - 1;
      const results = [...body.hotel_ids].reverse().map((hotelId) => coverage(hotelId));
      active -= 1;
      return json({ request_id: `req_chunk_${chunkIndex}`, billing: null, results });
    });
    const ids = Array.from({ length: 205 }, (_, i) =>
      `${String(i).padStart(8, "0")}-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    );
    const rows: PackageReconcileRow[] = ids.map((hotel_id, i) => ({ reference: `row-${i}`, hotel_id }));

    const result = await vl.packages.reconcile(rows);

    expect(chunks.map((chunk) => chunk.length)).toEqual([100, 100, 5]);
    expect(chunks.flat()).toEqual(ids);
    expect(maxActive).toBe(1);
    expect(result).toHaveLength(205);
    expect(result[0].coverage_request_id).toBe("req_chunk_0");
    expect(result[99].coverage_request_id).toBe("req_chunk_0");
    expect(result[100].coverage_request_id).toBe("req_chunk_1");
    expect(result[199].coverage_request_id).toBe("req_chunk_1");
    expect(result[200].coverage_request_id).toBe("req_chunk_2");
    expect(result.every((row) => row.resolution === null && row.resolve_request_id === null)).toBe(true);
  });

  it("rejects invalid rows and malformed canonical IDs before any request", async () => {
    const { vl, calls } = mockClient([]);
    const invalidRows: unknown[][] = [
      [],
      [{ reference: "", hotel_id: ID_A }],
      [{ reference: "   ", hotel_id: ID_A }],
      [{ reference: "none" }],
      [{ reference: "both", identifier: { website_url: "https://x.example" }, hotel_id: ID_A }],
      [{ reference: "bad id", hotel_id: "not-a-uuid" }],
      [
        { reference: "would resolve", identifier: { website_url: "https://x.example" } },
        { reference: "invalid direct id", hotel_id: "not-a-uuid" },
      ],
    ];

    for (const rows of invalidRows) {
      await expect(vl.packages.reconcile(rows as PackageReconcileRow[])).rejects.toThrow();
    }
    await expect(vl.packages.reconcile(
      Array.from({ length: 50_001 }, (_, i) => ({ reference: String(i), hotel_id: ID_A })) as PackageReconcileRow[],
    )).rejects.toThrow("between 1 and 50,000");
    expect(calls).toHaveLength(0);
  });

  it.each(["exact", "verified", "probable"] as const)("rejects a malformed UUID on a resolved %s result", async (match) => {
    const invalidResults = [
      resolveResult(0, "not-a-uuid", match),
      { input: 0, status: "resolved", match },
    ];
    for (const result of invalidResults) {
      const { vl, calls } = mockClient([
        { status: 200, body: resolveResponse([result]) },
      ]);
      await expect(vl.packages.reconcile([
        { reference: "bad canonical result", identifier: { website_url: "https://x.example" } },
      ])).rejects.toMatchObject({ code: "invalid_response" });
      expect(calls).toHaveLength(1);
      expect(new URL(calls[0].url).pathname).toBe("/v2/hotels/resolve");
    }
  });

  it.each([
    ["missing", [resolveResult(0, ID_A)]],
    ["duplicate", [resolveResult(0, ID_A), resolveResult(0, ID_B)]],
    ["unexpected", [resolveResult(0, ID_A), resolveResult(2, ID_B)]],
  ] as const)("rejects %s resolver result indices", async (_label, results) => {
    const { vl, calls } = mockClient([{ status: 200, body: resolveResponse([...results]) }]);
    await expect(vl.packages.reconcile([
      { reference: "a", identifier: { website_url: "https://a.example" } },
      { reference: "b", identifier: { website_url: "https://b.example" } },
    ])).rejects.toMatchObject({ code: "invalid_response" });
    expect(calls).toHaveLength(1);
  });

  it("rejects resolver billing, missing request IDs, and invalid resolution states", async () => {
    const invalid = [
      { request_id: "", billing: null, results: [resolveResult(0, ID_A)] },
      { request_id: "req_billed", billing: { amount: 1, currency: "USD" }, results: [resolveResult(0, ID_A)] },
      { request_id: "req_status", billing: null, results: [{ input: 0, status: "maybe" }] },
      { request_id: "req_match", billing: null, results: [{ ...resolveResult(0, ID_A), match: "close" }] },
      { request_id: "req_unresolved_match", billing: null, results: [{ input: 0, status: "unresolved", match: "probable" }] },
      { request_id: "req_unresolved_id", billing: null, results: [{ input: 0, status: "unresolved", hotel_id: ID_A }] },
    ];
    for (const response of invalid) {
      const { vl, calls } = mockClient([{ status: 200, body: response }]);
      await expect(vl.packages.reconcile([
        { reference: "a", identifier: { website_url: "https://a.example" } },
      ])).rejects.toMatchObject({ code: "invalid_response" });
      expect(calls).toHaveLength(1);
    }
  });

  it.each([
    ["missing result", { request_id: "req_cov", billing: null, results: [] }],
    ["duplicate result", { request_id: "req_cov", billing: null, results: [coverage(ID_A), coverage(ID_A)] }],
    ["unexpected ID", { request_id: "req_cov", billing: null, results: [coverage(ID_B)] }],
    ["invalid readiness", { request_id: "req_cov", billing: null, results: [{
      hotel_id: ID_A,
      providers: { easyjet: { status: "mapped", live_ready: "false" } },
    }] }],
    ["invalid provider state", { request_id: "req_cov", billing: null, results: [{
      hotel_id: ID_A,
      providers: { easyjet: { status: "unknown" } },
    }] }],
    ["non-string provider state", { request_id: "req_cov", billing: null, results: [{
      hotel_id: ID_A,
      providers: { easyjet: { status: 1 } },
    }] }],
    ["missing request ID", { request_id: " ", billing: null, results: [coverage(ID_A)] }],
    ["non-null billing", { request_id: "req_cov", billing: { amount: 0, currency: "USD" }, results: [coverage(ID_A)] }],
  ] as const)("rejects coverage with %s", async (_label, response) => {
    const { vl, calls } = mockClient([{ status: 200, body: response }]);
    await expect(vl.packages.reconcile([{ reference: "direct", hotel_id: ID_A }]))
      .rejects.toMatchObject({ code: "invalid_response" });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).pathname).toBe("/v2/packages/coverage");
  });

  it("propagates resolver request failures instead of falling back", async () => {
    const vl = make(async () => { throw new TypeError("network unavailable"); });
    const failure = vl.packages.reconcile([
      { reference: "only identifier", identifier: { website_url: "https://x.example" } },
    ]);
    await expect(failure).rejects.toBeInstanceOf(VistaLinkError);
    await expect(failure).rejects.toMatchObject({ code: "network_error" });
  });
});
