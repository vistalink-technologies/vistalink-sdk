# @vistalink/api

> 0.0.x reserves the name; the first working release is 2.0.0, tracking API v2.

TypeScript client for the VistaLink hotel API v2. Types are generated from
`spec/openapi.v2.json` with `openapi-typescript`; requests go through
`openapi-fetch`. ESM + CJS, Node 20+, browsers and edge runtimes (no Node
built-ins; webhook verification uses WebCrypto).


```bash
npm install @vistalink/api
```

```ts
import { VistaLink, VistaLinkError, bookingNextStep, isJob, parseNdjson } from "@vistalink/api";

const vl = new VistaLink({ apiKey: process.env.VISTALINK_API_KEY });
// baseUrl defaults to https://api.vistalink.com
```

What the client does for you:

- `Authorization: Bearer <key>` on every call.
- `Idempotency-Key` generated for every POST that creates a job or a booking
  (`/v2/bookings`, `/v2/rates/batch`, `/v2/rooms/reconcile`, `/v2/rates` with
  `freshness: "live"`). Pass `{ idempotencyKey }` to choose it; retries resend
  the same key.
- Retries 429 (honouring `Retry-After`) and 503 with jittered exponential
  backoff (default 3 retries). A Free live-rates daily-cap 429 returns
  immediately because its `Retry-After` points to the UTC reset. Network
  errors are retried only for GET/DELETE and idempotency-keyed POSTs.
- Throws `VistaLinkError { code, message, requestId, status, details }` for
  every non-2xx (`code` is the API's `error.code`), plus client-side codes
  `network_error`, `timeout`, `job_failed`, `job_canceled`.
- `jobs.wait()` / `bookings.wait()` polling, `jobs.download()` /
  `jobs.waitForResult()` for buffered `rates.batch` NDJSON, plus
  `jobs.downloadStream()` / `jobs.resultStream()` for raw byte streaming (signed `result_url`, else
  `GET /v2/jobs/{id}/result`), `bookingNextStep()`, `jobs.listAll()` /
  `search.pages()` cursor pagination, `webhooks.verify()`.
- `vl.raw` is the typed openapi-fetch client for anything else.

## Package shopping preview

This branch exposes the preview routes through `vl.packages`. Use the preview
API host and a key the server has enabled. The service controls plan access and
production access is not enabled yet. A package response is an observation and
cannot be submitted to the booking endpoint.

`packages.coverage(hotelIds)` accepts one to 100 canonical hotel UUID strings
and reports `mapped`, `unmapped` or `ambiguous` for each eligible provider
without requesting prices. For validation and quotes, `hotel_id` and
`source_hotel_id` are mutually exclusive. Either exact property reference
requires `max_hotels: 1`. EasyJet and TUI UK batches accept 2 to 30 distinct
canonical `hotel_ids`. Set `max_hotels` to the list length and omit
`hotel_id`, `source_hotel_id` and `board`. TUI UK batches also omit `check_in`.
Require the exact route and `batch_enabled === true` in public availability.
Also require authenticated `access === "available"`, `batch_enabled === true`
and a matching route.

`ProviderCoverage.batch_group` is an optional nullable easyJet preview hint
with values from 1 to 100. Group only mapped easyJet hotels with the same
non-null hint from one `CoverageResponse`. For `packages.reconcile()`, use the
pair `(coverage_request_id, batch_group)` as the group key because the integer
can recur in later responses. Require the exact route and `batch_enabled === true` in public
availability, plus `access === "available"`, the exact route and
`batch_enabled === true` in the authenticated provider response. A
`live_ready === false` result means skip quotes. Missing or null readiness
makes no claim and is never permission by itself. A missing or null grouping
hint or rows from separate coverage responses means single-hotel requests.
Keep each batch within the endpoint's 2–30 distinct canonical hotel ID limit.
The hint is not a supplier or canonical hotel ID, access grant, or availability
signal. The SDK does not batch or quote from it automatically.

Package quotes can take about 130 seconds. The client uses a 150-second
per-attempt timeout for that route by default. An explicit `timeoutMs` overrides
it. Persist the exact body and idempotency key before the first billable search.
Reusing both lets a caller retry safely after a process restart.

Single On the Beach page quotes use one HTTP attempt per call. A transport
failure, 429 or 503 is returned without an automatic retry. To continue an
incomplete search, pair the quote with the exact trip used for that request and
call `packages.nextPage(trip, quote)`. It returns a page only for a matching
On the Beach single-hotel result with contiguous page coverage and no offers.
It is a synchronous check and sends no request. Validate each trip that uses a
returned page before quoting it, then use a new idempotency key for that page.
Keep each page's exact body and key if you need to retry that same page
explicitly.

```ts
const preview = new VistaLink({
  apiKey: process.env.VISTALINK_API_KEY,
  baseUrl: process.env.VISTALINK_BASE_URL,
  timeoutMs: 150_000,
});
const trip: Parameters<typeof preview.packages.validate>[0] = {
  provider: "easyjet",
  origin: "LTN",
  destination: "BCN",
  departure_date: "2027-10-12",
  nights: 7,
  rooms: [{ adults: 2, children_ages: [] }],
  currency: "GBP",
  max_hotels: 1,
  hotel_id: "11111111-1111-4111-8111-111111111111",
};
const providers = await preview.packages.providers();
const coverage = await preview.packages.coverage([
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
]);
const validation = await preview.packages.validate(trip);
if (validation.access === "available") {
  const quotes = await preview.packages.quotes(trip, {
    idempotencyKey: process.env.PACKAGE_SEARCH_IDEMPOTENCY_KEY!,
  });
  console.log(providers, quotes.offers);
}
console.log(coverage.results);
```

```ts
// Use a released route and replace this example with your verified supplier ID.
const beachTrip = { ...trip, provider: "onthebeach", origin: "MAN", destination: "FAO",
  hotel_id: undefined, source_hotel_id: "000123", client_reference: "beach-search-1" };
const firstCheck = await preview.packages.validate(beachTrip);
if (firstCheck.access === "available") {
  const quote = await preview.packages.quotes(beachTrip, {
    idempotencyKey: process.env.PACKAGE_PAGE_1_IDEMPOTENCY_KEY!,
  });
  const page = preview.packages.nextPage(beachTrip, quote);
  if (page !== null) {
    // Let the caller decide whether to request another potentially billable quote.
    console.log("Next trip to validate", { ...beachTrip, page });
  }
}
```

For a batch, call `validate` first and only quote when `access` is `available`.
The response's `hotel_results` follows the requested `hotel_ids` order, and
`unknown` results are not charged. Batch quote calls use one HTTP attempt and
are never split. The TypeScript client generates a key when one is omitted.
Persist the exact body and `idempotencyKey` before quoting, then reuse both for
an explicit retry after an uncertain result.

```ts
const hotelIds = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
];
const batchTrip: Parameters<typeof preview.packages.validate>[0] = {
  provider: "tui_uk",
  origin: "LGW",
  destination: "TFS",
  departure_date: "2027-10-12",
  nights: 7,
  rooms: [{ adults: 2, children_ages: [] }],
  currency: "GBP",
  hotel_ids: hotelIds,
  max_hotels: hotelIds.length,
};
const source = providers.providers.find((entry) => entry.provider === batchTrip.provider);
if (source?.access !== "available" || source.batch_enabled !== true ||
    !source.routes.includes(`${batchTrip.origin}-${batchTrip.destination}`)) {
  throw new Error("Batch unavailable for this key or route");
}
const batchCheck = await preview.packages.validate(batchTrip);
if (batchCheck.access === "available") {
  const batchQuotes = await preview.packages.quotes(batchTrip, {
    idempotencyKey: process.env.PACKAGE_BATCH_IDEMPOTENCY_KEY!,
  });
  console.log(batchQuotes.hotel_results);
}
```

## Hotel-only Expedia preview

Expedia uses the existing `POST /v2/rates` live-job workflow. It requires a
live Scale or Enterprise key with `rates` scope and unrestricted inventory,
plus one approved VistaLink hotel UUID. Use one room with two adults and no
children, 1–28 nights, checkout within 500 days of UTC today, EUR and
`channel: "expedia"`. Cached and batch requests are excluded. The resulting
offers are observations and cannot be booked through VistaLink.

Regenerate this branch's preview types with
`scripts/regenerate.sh --sdk-preview --test`. Against a controlled preview API
with recorded supplier replies, an end-to-end client call follows the usual
live-job flow:

```ts
import { VistaLink, type RatesResponse } from "@vistalink/api";

const preview = new VistaLink({
  apiKey: process.env.VISTALINK_API_KEY,
  baseUrl: process.env.PREVIEW_API_ORIGIN,
});
const job = await preview.rates.live({
  hotels: ["11111111-1111-4111-8111-111111111111"],
  channel: "expedia",
  currency: "EUR",
  stay: {
    check_in: "2027-04-20",
    check_out: "2027-04-22",
    rooms: [{ adults: 2, children_ages: [] }],
  },
}, { idempotencyKey: process.env.EXPEDIA_PREVIEW_IDEMPOTENCY_KEY });
const finished = await preview.jobs.wait(job.job_id, { timeoutMs: 180_000 });
const result = finished.result as RatesResponse | null;
console.log(result?.results[0]?.rooms);
```

The SDK tests use mocked HTTP replies and never contact Expedia. Keep the
request body and idempotency key together when retrying a preview call.

## 1. Resolve identifiers to hotel ids (free)

```ts
const { results } = await vl.hotels.resolve({
  identifiers: [
    { booking_url: "https://www.booking.com/hotel/it/umilta-36.en-gb.html" },
    { website_url: "https://umilta36.com" },
    { name: "Umiltà 36", city: "Rome", country: "IT" },
  ],
});
for (const r of results) console.log(r.input, r.status, r.hotel_id, r.match);
```

## 2. Search — the 2×2 (structured/loose × filters/semantic)

```ts
// Structured + filters ($0.003): no free text, deterministic filtering.
const structured = await vl.search.run({
  filters: {
    location: { city: "Rome", country: "IT" },
    stay: { check_in: "2026-11-14", check_out: "2026-11-16", rooms: [{ adults: 2 }] },
    budget: { max: "400", currency: "EUR" },
    min_stars: 4,
    amenities: ["SPA"],
  },
  ranking: "filters",
});

// Loose + semantic ($0.012): free text, ranked on review/image evidence.
const loose = await vl.search.run({
  query: "quiet place near the Colosseum with a rooftop, under 400 a night",
  ranking: "semantic",
  limit: 10,
});

if (loose.status === "needs_clarification") {
  const q = loose.clarifications![0];
  await vl.search.answer(loose.search_id!, [{ clarification_id: q.id, option_id: q.options![0].id }]);
}
// The other two quadrants: `query` + `ranking: "filters"` (loose.filters, $0.005),
// filters only + `ranking: "semantic"` (structured.semantic, $0.008).
```

## 3. Hotel detail, reusing the search's warm cache

```ts
const top = loose.hotels![0];
const hotel = await vl.hotels.get(top.hotel_id, {
  search_id: loose.search_id!,          // same price, cache hit
  sections: "core,images,rooms,rates",
  check_in: "2026-11-14",
  check_out: "2026-11-16",
  adults: 2,
});
console.log(hotel.core?.name, hotel.rooms?.length, hotel.rates?.channels);
```

## 4. Cached rates, then a live refresh job

```ts
const stay = { check_in: "2026-11-14", check_out: "2026-11-16", rooms: [{ adults: 2 }] };

const cached = await vl.rates.cached({ hotels: [top.hotel_id], stay, max_age_hours: 24 });
console.log(cached.summary, cached.results[0]?.status);

const job = await vl.rates.live({ hotels: [top.hotel_id], stay });   // 202, Idempotency-Key set
const done = await vl.jobs.wait(job.job_id, {
  timeoutMs: 120_000,
  onPoll: (j) => console.log(j.status, j.progress),
});
console.log(done.result);   // same shape as the cached response
```

Free test keys can use `rates.live()` for direct rates on one stay, with up to
10 submitted hotel inputs per job and 30 inputs per workspace per UTC day.
Repeated, unresolved and alias inputs use the daily allowance. An idempotent
replay does not use it again. The existing live-rate credit is $0.02 per
distinct hotel with an available positive-priced offer returned. Live batch
rates, the `third_party` channel and hotel-detail live refresh are unavailable
to Free test keys.

### Batch rates: the NDJSON result

```ts
const job = await vl.rates.batch({ hotels: ids, stays: [stay] });
const { ndjson } = await vl.jobs.waitForResult(job.job_id, { timeoutMs: 30 * 60_000 });
for (const row of parseNdjson(ndjson)) console.log(row.hotel_id, row.status);
// jobs.download(job) alone: a signed result_url is fetched without the key;
// when result_url is null it is GET /v2/jobs/{id}/result with the key (free).

// Large results can be consumed without building one large string in memory.
import { pipeline } from "node:stream/promises";
const stream = await vl.jobs.downloadStream(job);
await pipeline(stream, process.stdout); // Node applies backpressure and propagates output errors.
```

`timeoutMs` bounds each fetch attempt through the response headers; it does not set a
deadline for reading the stream body. Pass `{ signal }` to `downloadStream()` or
`resultStream()` to cancel body consumption after the response begins.

## 5. Booking (the guest always pays the property)

```ts
const offerId = cached.results[0].rooms![0].offers![0].offer_id;

const booking = await vl.bookings.create(
  {
    hotel_id: top.hotel_id,
    offer_id: offerId,
    stay,
    guests: [{ room: 0, lead: { first_name: "Ada", last_name: "Rossi", email: "ada@example.com" } }],
    payment: { mode: "checkout", return_url: "https://partner.example/booking/done", locale: "en" },
  },
  { idempotencyKey: `booking-${orderId}` },    // reuse on retry; omitted → generated
);

const ready = await vl.bookings.wait(booking.booking_id);   // stops when the guest has to act, or final
const next = bookingNextStep(ready);
if (next.url) showLink(next.url);   // checkout → payment.checkout_url; handoff / external → handoff.url
const final = await vl.bookings.wait(booking.booking_id, { until: ["confirmed", "confirmation_pending", "failed", "expired", "canceled"] });
if (final.status === "failed") console.log(final.failure?.reason);   // e.g. payment_unavailable
```

`payment.mode` is one of:

| mode | the booking stops at | send the guest to |
|---|---|---|
| `checkout` | `requires_payment` | `payment.checkout_url` (hosted checkout; the property is paid) |
| `handoff` | `requires_user_action` | `handoff.url` (hosted guest session) |
| `external` | `requires_user_action` | `handoff.url` (the engine's own prefilled page) |

`bookings.cancel(id)` moves a booking to `canceled` while it is `queued`,
`requires_payment` or `requires_user_action` (or `processing` before the engine
submit). After that it answers 409 `conflict`. `webhooks.delete(id)` resolves
to `undefined` (204).

## Quotes (ask the hotel for a direct price)

```ts
const quote = await vl.quotes.create({
  hotel_id: "43d0be71-5f3c-4c8e-9a52-1d7e2b6f0a19",
  stay: { check_in: "2026-11-27", check_out: "2026-11-30", rooms: [{ adults: 2, children_ages: [] }] },
  wants: { refundable: true, room_type: "double" },
});                                                   // VistaLink emails the hotel; Idempotency-Key generated
const ready = await vl.quotes.wait(quote.quote_id, { timeoutMs: 6 * 3_600_000 }); // first offer, or closed
if (ready.status === "offer_received") {
  const offer = ready.offers[0];                      // total, board, free_cancellation, beats_by, evidence…
  await vl.quotes.accept(quote.quote_id, offer.offer_id, {
    guest: { first_name: "Ada", last_name: "Rossi", email: "ada@example.com" },
  });                                                 // ONE intro email to the hotel, guest copied
}
```

$0.25 per quote the hotel answers with a price; accept and cancel are free.
Test keys get a simulated hotel within seconds (`sandbox_outcome`). For live
keys, prefer the `quote.updated` webhook to a long `wait`.

## Errors

```ts
try {
  await vl.rates.cached({ hotels: ["…"], stay, channel: "third_party" });
} catch (e) {
  if (e instanceof VistaLinkError) console.error(e.status, e.code, e.message, e.requestId, e.details);
}
```

## Webhooks

```ts
// Express: app.post("/hooks", express.raw({ type: "application/json" }), …)
const event = await vl.webhooks.verify(process.env.VISTALINK_WEBHOOK_SECRET!, req.headers, req.body);
// throws WebhookVerificationError on a bad/missing signature or a timestamp > 5 min off
if (event.event === "booking.updated") { /* … */ }
```

`verifyWebhook(secret, headers, rawBody, { toleranceSeconds })` is also
exported standalone; it needs the raw bytes, not re-serialised JSON.

## Development

```bash
pnpm run generate   # src/generated/schema.ts from ../../spec/openapi.v2.json
pnpm test           # vitest, mocked fetch
pnpm build          # tsup → dist/ (ESM + CJS + d.ts)
```

## Reconcile inventory

Use a preview client with rates access and the search scope for identifier
lookups. Replace the sample values with your own.

```typescript
const rows = await vl.packages.reconcile([
  { reference: "property-97", identifier: { booking_hotel_id: "8244638" } },
  { reference: "property-98", hotel_id: "11111111-1111-4111-8111-111111111111" },
]);
for (const row of rows) {
  if (row.coverage?.providers.tui_uk?.status === "mapped") {
    const action = row.coverage.providers.tui_uk.live_ready === false
      ? "save mapping only" : "validate trip";
    console.log(row.reference, row.coverage.hotel_id, action, row.coverage_request_id);
  }
}
```

Local references stay in the SDK. UUID-only imports skip resolution.
Exact and verified matches share coverage requests in groups of up to
100 distinct IDs. A probable match stays available for manual review with
no coverage result. The SDK preserves input order and returns request IDs
for troubleshooting. An unavailable provider or a failed lookup cannot
establish an unmapped property. No price request is made.

A provider can return a mapping while live searches are paused. When
`live_ready` is false, keep the mapping and skip quotes. If the field is
absent or null, check the provider and validate the trip before quoting.

## Reconcile a supplier inventory

`packages.reconcileSources(provider, rows)` keeps each local reference beside
its exact supplier ID, resolves distinct IDs in input order, then checks
coverage for the mapped canonical hotels. It accepts 1 to 50,000 rows and sends
sequential batches of at most 100 IDs. EasyJet IDs must be reviewed relative
hotel paths, TUI UK IDs must be six ASCII digits, and On the Beach IDs must be
1 to 14 ASCII digits. Leading zeroes are preserved. Supplier resolution uses
the account's source-lookup quota. Duplicate source IDs are sent once per
import. Submitted IDs can count even when a worker is unavailable. A failed
batch ends the import, and earlier batches may have consumed quota.

```typescript
const inventory = await vl.packages.reconcileSources("tui_uk", [
  { reference: "local-1", source_hotel_id: "001234" },
  { reference: "local-2", source_hotel_id: "005678" },
]);
for (const row of inventory) {
  console.log(row.reference, row.status, row.hotel_id, row.coverage_request_id);
}
```

Coverage confirms that the provider is currently `mapped` for each returned
canonical hotel and preserves optional `live_ready` values. It does not include
the supplier ID. Since source resolution and coverage are separate requests,
the helper cannot detect a supplier ID replacement between them. It never
requests prices.
