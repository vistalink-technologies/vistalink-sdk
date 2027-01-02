import { describe, expect, it } from "vitest";
import {
  VistaLink,
  type PackageSourceInventoryRow,
  type VistaLinkOptions,
} from "../src/index.js";
import { mockFetch, noSleep } from "./helpers.js";

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function sourceResult(input: number, status: "mapped" | "unmapped" | "ambiguous", hotelId: string | null = null) {
  return { input, status, hotel_id: hotelId };
}

function sourceResponse(results: unknown[], requestId = "req_source") {
  return { request_id: requestId, billing: null, results };
}

function coverageResult(hotelId: string, easyjet: Record<string, unknown> = { status: "mapped" }) {
  return { hotel_id: hotelId, providers: { easyjet } };
}

function make(fetch: NonNullable<VistaLinkOptions["fetch"]>): VistaLink {
  return new VistaLink({ baseUrl: "https://api.test", fetch, sleep: noSleep, maxRetries: 0 });
}

function mockClient(replies: Parameters<typeof mockFetch>[0]) {
  const mock = mockFetch(replies);
  return { vl: make(mock.fetch), calls: mock.calls };
}

describe("packages.reconcileSources", () => {
  it("does not retry quota-consuming lookups when the client allows retries", async () => {
    const { fetch, calls } = mockFetch([{ status: 429, body: { error: { code: "rate_limited" } } }]);
    const client = new VistaLink({ baseUrl: "https://api.test", fetch, sleep: noSleep, maxRetries: 3 });
    await expect(client.packages.reconcileSources("tui_uk", [
      { reference: "local", source_hotel_id: "001234" },
    ])).rejects.toMatchObject({ status: 429 });
    expect(calls).toHaveLength(1);
  });

  it("deduplicates supplier IDs, restores shuffled receipts, checks mapped coverage, and keeps references local", async () => {
    const { vl, calls } = mockClient([
      {
        status: 200,
        body: sourceResponse([
          sourceResult(3, "ambiguous"),
          sourceResult(1, "mapped", ID_B.toUpperCase()),
          sourceResult(2, "unmapped"),
          sourceResult(0, "mapped", ID_A.toUpperCase()),
        ]),
      },
      {
        status: 200,
        body: {
          request_id: "req_coverage",
          billing: null,
          results: [
            coverageResult(ID_B, { status: "mapped", live_ready: true }),
            coverageResult(ID_A, { status: "mapped", live_ready: false }),
          ],
        },
      },
    ]);
    const rows: PackageSourceInventoryRow[] = [
      { reference: "local-a", source_hotel_id: "/hotel/one" },
      { reference: "alias-a", source_hotel_id: "/hotel/one" },
      { reference: "local-b", source_hotel_id: "/hotel/two" },
      { reference: "missing", source_hotel_id: "/hotel/missing" },
      { reference: "review", source_hotel_id: "/hotel/review" },
    ];

    const result = await vl.packages.reconcileSources("easyjet", rows);

    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/v2/packages/resolve",
      "/v2/packages/coverage",
    ]);
    expect(calls[0].body).toEqual({
      provider: "easyjet",
      source_hotel_ids: ["/hotel/one", "/hotel/two", "/hotel/missing", "/hotel/review"],
    });
    expect(calls[0].body).not.toHaveProperty("reference");
    expect(calls[1].body).toEqual({ hotel_ids: [ID_A, ID_B] });

    expect(result.map((row) => row.reference)).toEqual(rows.map((row) => row.reference));
    expect(result.map((row) => row.status)).toEqual(["mapped", "mapped", "mapped", "unmapped", "ambiguous"]);
    expect(result.map((row) => row.hotel_id)).toEqual([ID_A, ID_A, ID_B, null, null]);
    expect(result.every((row) => row.provider === "easyjet")).toBe(true);
    expect(result.map((row) => row.resolve_request_id)).toEqual(Array(5).fill("req_source"));
    expect(result.map((row) => row.coverage_request_id)).toEqual([
      "req_coverage", "req_coverage", "req_coverage", null, null,
    ]);
    expect(result[0].coverage?.providers.easyjet.live_ready).toBe(false);
    expect(result[1].coverage).not.toBe(result[0].coverage);
    expect(result[1].coverage?.providers).not.toBe(result[0].coverage?.providers);
    expect(result[3].coverage).toBeNull();
  });

  it("preserves leading zeroes for TUI UK and passes the supplied provider to both calls", async () => {
    const { vl, calls } = mockClient([
      { status: 200, body: sourceResponse([sourceResult(0, "mapped", ID_A)]) },
      { status: 200, body: {
        request_id: "req_tui_cov", billing: null,
        results: [{ hotel_id: ID_A, providers: { tui_uk: { status: "mapped", live_ready: false } } }],
      } },
    ]);

    const [row] = await vl.packages.reconcileSources("tui_uk", [
      { reference: "code", source_hotel_id: "001234" },
    ]);

    expect(calls[0].body).toEqual({ provider: "tui_uk", source_hotel_ids: ["001234"] });
    expect(calls[1].body).toEqual({ hotel_ids: [ID_A] });
    expect(row.source_hotel_id).toBe("001234");
    expect(row.coverage?.providers.tui_uk.live_ready).toBe(false);
    expect(row.coverage_request_id).toBe("req_tui_cov");
  });

  it("validates every row and provider-specific source ID before any request", async () => {
    const { vl, calls } = mockClient([]);
    const invalidRows: Array<[
      "easyjet" | "tui_uk" | "onthebeach" | string,
      unknown,
    ]> = [
      ["easyjet", []],
      ["easyjet", [{ reference: "", source_hotel_id: "/hotel/one" }]],
      ["easyjet", [{ reference: "ok", source_hotel_id: "hotel/one" }]],
      ["easyjet", [{ reference: "ok", source_hotel_id: "/" }]],
      ["easyjet", [{ reference: "ok", source_hotel_id: "/hotel//one" }]],
      ["easyjet", [{ reference: "ok", source_hotel_id: "/hotel/../one" }]],
      ["easyjet", [{ reference: "ok", source_hotel_id: "/hotel/." }]],
      ["easyjet", [{ reference: "ok", source_hotel_id: "/hotel one" }]],
      ["easyjet", [{ reference: "ok", source_hotel_id: `/hotel/${"x".repeat(498)}` }]],
      ["tui_uk", [{ reference: "ok", source_hotel_id: "12345" }]],
      ["tui_uk", [{ reference: "ok", source_hotel_id: "１２３４５６" }]],
      ["tui_uk", [{ reference: "ok", source_hotel_id: "123456 " }]],
      ["onthebeach", [{ reference: "ok", source_hotel_id: "123456789012345" }]],
      ["onthebeach", [{ reference: "ok", source_hotel_id: "12x" }]],
      ["unknown", [{ reference: "ok", source_hotel_id: "1" }]],
      ["easyjet", [
        { reference: "valid first row", source_hotel_id: "/hotel/one" },
        { reference: "invalid later row", source_hotel_id: "/hotel?query" },
      ]],
    ];
    for (const [provider, rows] of invalidRows) {
      await expect(vl.packages.reconcileSources(
        provider as "easyjet" | "tui_uk" | "onthebeach",
        rows as PackageSourceInventoryRow[],
      )).rejects.toThrow();
    }
    await expect(vl.packages.reconcileSources(
      "tui_uk",
      Array.from({ length: 50_001 }, (_, index) => ({
        reference: String(index), source_hotel_id: "001234",
      })),
    )).rejects.toThrow("between 1 and 50,000");
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["missing request ID", { billing: null, results: [sourceResult(0, "mapped", ID_A)] }, 1],
    ["blank request ID", { request_id: "  ", billing: null, results: [sourceResult(0, "mapped", ID_A)] }, 1],
    ["non-null billing", { request_id: "req", billing: { amount: 1 }, results: [sourceResult(0, "mapped", ID_A)] }, 1],
    ["missing billing", { request_id: "req", results: [sourceResult(0, "mapped", ID_A)] }, 1],
    ["invalid status", { request_id: "req", billing: null, results: [{ input: 0, status: "maybe", hotel_id: null }] }, 1],
    ["malformed mapped ID", { request_id: "req", billing: null, results: [sourceResult(0, "mapped", "bad")] }, 1],
    ["nil mapped ID", { request_id: "req", billing: null, results: [sourceResult(0, "mapped", "00000000-0000-0000-0000-000000000000")] }, 1],
    ["unmapped with omitted ID", { request_id: "req", billing: null, results: [{ input: 0, status: "unmapped" }] }, 1],
    ["string input", { request_id: "req", billing: null, results: [{ input: "0", status: "unmapped", hotel_id: null }] }, 1],
    ["unexpected input", { request_id: "req", billing: null, results: [sourceResult(1, "unmapped")] }, 1],
    ["duplicate input", { request_id: "req", billing: null, results: [sourceResult(0, "unmapped"), sourceResult(0, "unmapped")] }, 2],
    ["omitted input", { request_id: "req", billing: null, results: [] }, 1],
  ] as const)("rejects source-resolution receipt with %s", async (_label, response, rowCount) => {
    const { vl, calls } = mockClient([{ status: 200, body: response }]);
    await expect(vl.packages.reconcileSources("easyjet", [
      ...Array.from({ length: rowCount }, (_, index) => ({
        reference: `row-${index}`,
        source_hotel_id: index === 0 ? "/hotel/one" : "/hotel/two",
      })),
    ])).rejects.toMatchObject({ code: "invalid_response" });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).pathname).toBe("/v2/packages/resolve");
  });

  it("rejects different supplier IDs that resolve to the same canonical UUID", async () => {
    const { vl, calls } = mockClient([{ status: 200, body: sourceResponse([
      sourceResult(0, "mapped", ID_A), sourceResult(1, "mapped", ID_A.toUpperCase()),
    ]) }]);
    await expect(vl.packages.reconcileSources("easyjet", [
      { reference: "one", source_hotel_id: "/hotel/one" },
      { reference: "two", source_hotel_id: "/hotel/two" },
    ])).rejects.toMatchObject({ code: "invalid_response" });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["omitted mapped result", { request_id: "req_cov", billing: null, results: [] }],
    ["duplicate hotel result", { request_id: "req_cov", billing: null, results: [
      coverageResult(ID_A), coverageResult(ID_A),
    ] }],
    ["unexpected hotel ID", { request_id: "req_cov", billing: null, results: [coverageResult(ID_B)] }],
    ["provider is not mapped", { request_id: "req_cov", billing: null, results: [
      coverageResult(ID_A, { status: "unmapped" }),
    ] }],
    ["queried provider is absent", { request_id: "req_cov", billing: null, results: [
      { hotel_id: ID_A, providers: { tui_uk: { status: "mapped" } } },
    ] }],
    ["blank coverage request ID", { request_id: " ", billing: null, results: [coverageResult(ID_A)] }],
    ["coverage has billing", { request_id: "req_cov", billing: { amount: 1 }, results: [coverageResult(ID_A)] }],
  ] as const)("rejects coverage receipt when it has %s", async (_label, response) => {
    const { vl, calls } = mockClient([
      { status: 200, body: sourceResponse([sourceResult(0, "mapped", ID_A)]) },
      { status: 200, body: response },
    ]);
    await expect(vl.packages.reconcileSources("easyjet", [
      { reference: "one", source_hotel_id: "/hotel/one" },
    ])).rejects.toMatchObject({ code: "invalid_response" });
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1].url).pathname).toBe("/v2/packages/coverage");
  });

  it("batches 205 unique sources and mapped hotel IDs sequentially and associates each receipt", async () => {
    const sourceChunks: number[] = [];
    const coverageChunks: number[] = [];
    let active = 0;
    let maxActive = 0;
    let resolveBatch = 0;
    let coverageBatch = 0;
    const idFor = (index: number) =>
      `${String(index + 1).padStart(8, "0")}-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    const vl = make(async (request) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      const path = new URL(request.url).pathname;
      const body = await request.json() as { source_hotel_ids?: string[]; hotel_ids?: string[] };
      let response: unknown;
      if (path === "/v2/packages/resolve") {
        const sourceIds = body.source_hotel_ids ?? [];
        sourceChunks.push(sourceIds.length);
        response = sourceResponse(sourceIds.map((sourceId, input) =>
          sourceResult(input, "mapped", idFor(Number(sourceId.slice(1)) - 1))), `req_resolve_${resolveBatch++}`);
      } else {
        const hotelIds = body.hotel_ids ?? [];
        coverageChunks.push(hotelIds.length);
        response = {
          request_id: `req_coverage_${coverageBatch++}`,
          billing: null,
          results: [...hotelIds].reverse().map((hotelId) => coverageResult(hotelId)),
        };
      }
      active -= 1;
      return json(response);
    });
    const rows = Array.from({ length: 205 }, (_, index) => ({
      reference: `row-${index}`,
      source_hotel_id: `/${index + 1}`,
    }));

    const result = await vl.packages.reconcileSources("easyjet", rows);

    expect(sourceChunks).toEqual([100, 100, 5]);
    expect(coverageChunks).toEqual([100, 100, 5]);
    expect(maxActive).toBe(1);
    expect(result).toHaveLength(205);
    expect(result[0].resolve_request_id).toBe("req_resolve_0");
    expect(result[99].resolve_request_id).toBe("req_resolve_0");
    expect(result[100].resolve_request_id).toBe("req_resolve_1");
    expect(result[199].resolve_request_id).toBe("req_resolve_1");
    expect(result[200].resolve_request_id).toBe("req_resolve_2");
    expect(result[0].coverage_request_id).toBe("req_coverage_0");
    expect(result[99].coverage_request_id).toBe("req_coverage_0");
    expect(result[100].coverage_request_id).toBe("req_coverage_1");
    expect(result[199].coverage_request_id).toBe("req_coverage_1");
    expect(result[200].coverage_request_id).toBe("req_coverage_2");
  });

  it("snapshots references and source IDs before awaiting the first receipt", async () => {
    let beginResolve!: () => void;
    let releaseResolve!: (response: Response) => void;
    const started = new Promise<void>((resolve) => { beginResolve = resolve; });
    const waiting = new Promise<Response>((resolve) => { releaseResolve = resolve; });
    const requestBodies: unknown[] = [];
    const vl = make(async (request) => {
      const path = new URL(request.url).pathname;
      const body = await request.json();
      requestBodies.push(body);
      if (path === "/v2/packages/resolve") {
        beginResolve();
        return waiting;
      }
      return json({
        request_id: "req_cov", billing: null,
        results: [{ hotel_id: ID_A, providers: { tui_uk: { status: "mapped" } } }],
      });
    });
    const rows: PackageSourceInventoryRow[] = [{ reference: "original reference", source_hotel_id: "001234" }];

    const pending = vl.packages.reconcileSources("tui_uk", rows);
    await started;
    rows[0].reference = "changed reference";
    rows[0].source_hotel_id = "009999";
    releaseResolve(json(sourceResponse([sourceResult(0, "mapped", ID_A)])));
    const [result] = await pending;

    expect(result.reference).toBe("original reference");
    expect(result.source_hotel_id).toBe("001234");
    expect(requestBodies[0]).toEqual({ provider: "tui_uk", source_hotel_ids: ["001234"] });
  });
});
