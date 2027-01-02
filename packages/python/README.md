# vistalink (Python)

> 0.0.x reserves the name; the first working release is 2.0.0, tracking API v2.

Python client for the VistaLink hotel API v2: a thin sync + async client on
`httpx`, with pydantic v2 models generated from `spec/openapi.v2.json`.


```bash
pip install vistalink
```

```python
import os
from vistalink import VistaLink, AsyncVistaLink, VistaLinkError, booking_next_step, parse_ndjson

vl = VistaLink(api_key=os.environ["VISTALINK_API_KEY"])   # base_url defaults to https://api.vistalink.com
```

**Models:** generated with `datamodel-code-generator`, chosen because it emits
plain pydantic v2 models and nothing else, which suits a hand-written thin
client better than `openapi-python-client`'s full generated client with attrs
models. Request bodies accept either a dict or a model
(`vistalink.models.SearchRequest(...)`). Responses are always parsed into
models (`SearchResponse`, `Job`, `Booking`, …). Unknown fields are kept
(`extra="allow"`).

What the client does for you, same as the TypeScript SDK:

- `Authorization: Bearer <key>` on every call.
- `Idempotency-Key` generated for `bookings.create`, `rates.batch`,
  `rooms.reconcile` and live `rates`. Pass `idempotency_key=` to set it
  yourself. Retries reuse the same key.
- Retries 429 (honouring `Retry-After`) and 503 with jittered exponential
  backoff (`max_retries=3`). A Free live-rates daily-cap 429 returns
  immediately because its `Retry-After` points to the UTC reset. Network
  errors are retried only for GET/DELETE and POSTs that carry an idempotency
  key.
- Raises `VistaLinkError(code, message, status, request_id, details)` for
  every non-2xx. Client-side codes are `network_error`, `timeout`,
  `job_failed` and `job_canceled`.
- `jobs.wait()` / `bookings.wait()`, `jobs.download()` /
  `jobs.wait_for_result()` for buffered `rates.batch` NDJSON, plus
  `jobs.download_stream()` / `jobs.result_stream()` for raw byte streaming (signed `result_url`, else
  `GET /v2/jobs/{id}/result`), `booking_next_step()`, `jobs.list_all()` /
  `search.pages()`, and `webhooks.verify()`.

## Package shopping preview

This branch exposes `packages.providers()`, `packages.coverage(hotel_ids)`,
`packages.validate()` and `packages.quotes()` on both `VistaLink` and `AsyncVistaLink`. Use the preview
API host and a key enabled by the API server. Production access is not enabled
yet. Quote results are observations and cannot be booked.

Coverage accepts one to 100 canonical hotel UUID strings and reports each
eligible provider as `mapped`, `unmapped` or `ambiguous`. It does not request
prices. For validation or quotes, name a property with `hotel_id` or
`source_hotel_id`, never both, and set `max_hotels=1`. EasyJet and TUI UK
batches accept 2 to 30 distinct canonical `hotel_ids`. Set `max_hotels` to the
list length and omit `hotel_id`, `source_hotel_id` and `board`. TUI UK batches
also omit `check_in`. A missing `batch_enabled` flag defaults to false.
Require the exact route and `batch_enabled is True` in public availability,
then authenticated access, its batch flag and the exact route before validation.

`ProviderCoverage.batch_group` is an optional nullable easyJet preview hint
with values from 1 to 100. Group only mapped easyJet hotels with the same
non-null hint from one `CoverageResponse`. For `packages.reconcile()`, use the
pair `(coverage_request_id, batch_group)` as the group key because the integer
can recur in later responses. Require the exact route and `batch_enabled is True` in public
availability, plus `access == "available"`, the exact route and
`batch_enabled is True` in the authenticated provider response. A
`live_ready is False` result means skip quotes. Missing or null readiness
makes no claim and is never permission by itself. A missing or null grouping
hint or rows from separate coverage responses means single-hotel requests.
Keep each batch within the endpoint's 2–30 distinct canonical hotel ID limit.
The hint is not a supplier or canonical hotel ID, access grant, or availability
signal. The SDK does not batch or quote from it automatically.

The preview search can take about 130 seconds. The clients use a 150-second
per-request timeout on package quote calls when they manage the HTTP client.
An explicit `timeout` overrides it, and a caller-supplied HTTP client keeps its
own timeout. Persist the exact body and `idempotency_key` before the first
billable search. Reuse both after a process restart.

```python
trip = {
    "provider": "easyjet",
    "origin": "LTN",
    "destination": "BCN",
    "departure_date": "2027-10-12",
    "nights": 7,
    "rooms": [{"adults": 2, "children_ages": []}],
    "currency": "GBP",
    "max_hotels": 1,
    "hotel_id": "11111111-1111-4111-8111-111111111111",
}

with VistaLink(
    api_key=os.environ["VISTALINK_API_KEY"],
    base_url=os.environ["VISTALINK_BASE_URL"],
    timeout=150.0,
) as preview:
    providers = preview.packages.providers()
    coverage = preview.packages.coverage([
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
    ])
    validation = preview.packages.validate(trip)
    if validation.access == "available":
        result = preview.packages.quotes(
            trip,
            idempotency_key=os.environ["PACKAGE_SEARCH_IDEMPOTENCY_KEY"],
        )
    print(coverage.results)
```

For a single On the Beach hotel, pair the exact submitted trip and its
quote. The response does not echo the full trip. Use a unique
`client_reference` to distinguish concurrent requests. Both Python
clients expose the same synchronous helper. It performs no I/O.

```python
# Use the original On the Beach request and the response to that request.
page = preview.packages.next_page(trip, result)
if page is not None:
    candidate = {**trip, "page": page}
    print("Next page to validate", candidate["page"])
```

A page is suggested only for an uncharged `hotel_search_incomplete` response
with consecutive pages starting at the requested page and more pages remaining.
Stop when the helper returns `None`, including on a match, refusal or pause.
A miss cannot prove the property is sold out. To continue, validate the
changed trip and persist a new idempotency key before quoting. Each On the
Beach quote makes one HTTP attempt and may incur a charge. The
`partial_price_comparison` gap means price outlier checks use a partial sample.

For a batch, call `validate()` first and only quote when `access` is
`available`. The response's `hotel_results` follows the requested `hotel_ids`
order, and `unknown` results are not charged. Batch quote calls use one HTTP
attempt and are never split. Persist the exact body and `idempotency_key`
before quoting, then reuse both for an explicit retry after an uncertain
result.

```python
hotel_ids = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
]
batch_trip = {
    "provider": "tui_uk",
    "origin": "LGW",
    "destination": "TFS",
    "departure_date": "2027-10-12",
    "nights": 7,
    "rooms": [{"adults": 2, "children_ages": []}],
    "currency": "GBP",
    "hotel_ids": hotel_ids,
    "max_hotels": len(hotel_ids),
}
with VistaLink(
    api_key=os.environ["VISTALINK_API_KEY"],
    base_url=os.environ["VISTALINK_BASE_URL"],
    timeout=150.0,
) as preview:
    sources = preview.packages.providers().providers
    pair = f"{batch_trip['origin']}-{batch_trip['destination']}"
    if not any(
        entry.provider == batch_trip["provider"] and entry.access == "available"
        and entry.batch_enabled is True and pair in entry.routes
        for entry in sources
    ):
        raise RuntimeError("Batch unavailable for this key or route")
    validation = preview.packages.validate(batch_trip)
    if validation.access == "available":
        batch_quotes = preview.packages.quotes(
            batch_trip,
            idempotency_key=os.environ["PACKAGE_BATCH_IDEMPOTENCY_KEY"],
        )
        print(batch_quotes.hotel_results)
```

## Hotel-only Expedia preview

Expedia uses the existing `POST /v2/rates` live-job workflow. It requires a
live Scale or Enterprise key with `rates` scope and unrestricted inventory,
plus one approved VistaLink hotel UUID. Use one room with two adults and no
children, 1–28 nights, checkout within 500 days of UTC today, EUR and
`channel="expedia"`. Cached and batch requests are excluded. Expedia offers
are observations and cannot be booked through VistaLink.

Regenerate both preview surfaces with `scripts/regenerate.sh --sdk-preview
--test`. With the API configured for recorded supplier replies, the client can
submit and poll an Expedia live job as follows:

```python
from vistalink import models

request = models.RatesRequest(
    hotels=["11111111-1111-4111-8111-111111111111"],
    channel="expedia",
    currency="EUR",
    stay={
        "check_in": "2027-04-20",
        "check_out": "2027-04-22",
        "rooms": [{"adults": 2, "children_ages": []}],
    },
)
with VistaLink(
    api_key=os.environ["VISTALINK_API_KEY"],
    base_url=os.environ["PREVIEW_API_ORIGIN"],
    timeout=180.0,
) as preview:
    job = preview.rates.live(
        request,
        idempotency_key=os.environ["EXPEDIA_PREVIEW_IDEMPOTENCY_KEY"],
    )
    finished = preview.jobs.wait(job.job_id, timeout=180.0)
    rates = models.RatesResponse.model_validate(finished.result)
    print(rates.results[0].rooms)
```

The SDK tests use mocked HTTP replies and do not contact Expedia. Keep the
request body and idempotency key together when retrying a preview call.

## 1. Resolve identifiers (free)

```python
res = vl.hotels.resolve({"identifiers": [
    {"booking_url": "https://www.booking.com/hotel/it/umilta-36.en-gb.html"},
    {"website_url": "https://umilta36.com"},
    {"name": "Umiltà 36", "city": "Rome", "country": "IT"},
]})
for r in res.results:
    print(r.input, r.status, r.hotel_id, r.match)
```

## 2. Search, the 2×2

```python
# structured + filters ($0.003)
structured = vl.search.run({
    "filters": {
        "location": {"city": "Rome", "country": "IT"},
        "stay": {"check_in": "2026-11-14", "check_out": "2026-11-16", "rooms": [{"adults": 2}]},
        "budget": {"max": "400", "currency": "EUR"},
        "min_stars": 4,
        "amenities": ["SPA"],
    },
    "ranking": "filters",
})

# loose + semantic ($0.012)
loose = vl.search.run({
    "query": "quiet place near the Colosseum with a rooftop, under 400 a night",
    "ranking": "semantic",
    "limit": 10,
})
if loose.status == "needs_clarification":
    q = loose.clarifications[0]
    loose = vl.search.answer(loose.search_id, [{"clarification_id": q.id, "option_id": q.options[0].id}])
# query + "filters" = loose.filters ($0.005); filters only + "semantic" = structured.semantic ($0.008)
```

## 3. Hotel detail with the search's `search_id`

```python
top = loose.hotels[0]
hotel = vl.hotels.get(
    top.hotel_id,
    search_id=loose.search_id,          # warmed cache, same price
    sections="core,images,rooms,rates",
    check_in="2026-11-14", check_out="2026-11-16", adults=2,
)
print(hotel.core.name, len(hotel.rooms or []))
```

## 4. Cached rates, then a live job

```python
stay = {"check_in": "2026-11-14", "check_out": "2026-11-16", "rooms": [{"adults": 2}]}

cached = vl.rates.cached({"hotels": [top.hotel_id], "stay": stay, "max_age_hours": 24})
print(cached.summary, cached.results[0].status)

job = vl.rates.live({"hotels": [top.hotel_id], "stay": stay})        # 202 + Idempotency-Key
done = vl.jobs.wait(job.job_id, timeout=120, on_poll=lambda j: print(j.status, j.progress))
print(done.result)                                                    # same shape as the cached response
```

Free test keys can use `rates.live()` for direct rates on one stay, with up to
10 submitted hotel inputs per job and 30 inputs per workspace per UTC day.
Repeated, unresolved and alias inputs use the daily allowance. An idempotent
replay does not use it again. The existing live-rate credit is $0.02 per
distinct hotel with an available positive-priced offer returned. Live batch
rates, the `third_party` channel and hotel-detail live refresh are unavailable
to Free test keys.

### Batch rates: the NDJSON result

```python
job = vl.rates.batch({"hotels": ids, "stays": [stay]})
job, ndjson = vl.jobs.wait_for_result(job.job_id, timeout=1800)
for row in parse_ndjson(ndjson):
    print(row["hotel_id"], row["status"])
# jobs.download(job) alone: a signed result_url is fetched without the key;
# when result_url is None it is GET /v2/jobs/{id}/result with the key (free).

# Large results can be copied incrementally without building one large string.
with open("rates.ndjson", "wb") as output:
    for chunk in vl.jobs.download_stream(job):
        output.write(chunk)
```

`AsyncVistaLink` exposes the same streaming methods as async iterators, for example
`async for chunk in vl.jobs.download_stream(job): ...`.

## 5. Booking (the guest always pays the property)

```python
offer_id = cached.results[0].rooms[0].offers[0].offer_id
booking = vl.bookings.create(
    {
        "hotel_id": top.hotel_id,
        "offer_id": offer_id,
        "stay": stay,
        "guests": [{"room": 0, "lead": {"first_name": "Ada", "last_name": "Rossi", "email": "ada@example.com"}}],
        "payment": {"mode": "checkout", "return_url": "https://partner.example/booking/done", "locale": "en"},
    },
    idempotency_key=f"booking-{order_id}",    # reuse on retry; omitted, one is generated
)
ready = vl.bookings.wait(booking.booking_id)           # stops when the guest has to act, or final
step = booking_next_step(ready)
if step.url:
    show_link(step.url)   # checkout: payment.checkout_url; handoff / external: handoff.url
final = vl.bookings.wait(booking.booking_id, until=["confirmed", "confirmation_pending", "failed", "expired", "canceled"])
if final.status == "failed":
    print(final.failure.reason)                         # e.g. payment_unavailable
```

`payment.mode` (`PAYMENT_MODES`) is `checkout` (stops at `requires_payment`,
`payment.checkout_url`), `handoff` (stops at `requires_user_action`, hosted
session at `handoff.url`) or `external` (stops at `requires_user_action`, the
engine's own prefilled page at `handoff.url`). `bookings.cancel(id)` moves a
booking to `canceled`. `webhooks.delete(id)` returns `None` (204).

## 6. Quotes (ask the hotel for a direct price)

```python
quote = vl.quotes.create({
    "hotel_id": "43d0be71-5f3c-4c8e-9a52-1d7e2b6f0a19",
    "stay": {"check_in": "2026-11-27", "check_out": "2026-11-30", "rooms": [{"adults": 2, "children_ages": []}]},
    "wants": {"refundable": True, "room_type": "double"},
})                                                     # VistaLink emails the hotel; Idempotency-Key generated
ready = vl.quotes.wait(quote.quote_id, timeout=6 * 3600)  # first offer, or the quote closing
if ready.status == "offer_received":
    vl.quotes.accept(quote.quote_id, ready.offers[0].offer_id,
                     {"guest": {"first_name": "Ada", "last_name": "Rossi", "email": "ada@example.com"}})
```

$0.25 per quote the hotel answers with a price; accept and cancel are free.
Test keys get a simulated hotel within seconds (`sandbox_outcome`).

## Async

```python
async with AsyncVistaLink(api_key=os.environ["VISTALINK_API_KEY"]) as vl:
    res = await vl.search.run({"query": "rooftop near the Pantheon"})
    job = await vl.rates.live({"hotels": [res.hotels[0].hotel_id], "stay": stay})
    done = await vl.jobs.wait(job.job_id)
    async for j in vl.jobs.list_all(kind="rates.live"):
        ...
```

## Errors

```python
try:
    vl.rates.cached({"hotels": ["…"], "stay": stay, "channel": "third_party"})
except VistaLinkError as e:
    print(e.status, e.code, e.message, e.request_id, e.details)
```

## Webhooks

```python
from vistalink import webhooks, WebhookVerificationError

@app.post("/hooks")                      # Flask: request.get_data(); FastAPI: await request.body()
def hook():
    try:
        event = webhooks.verify(os.environ["VISTALINK_WEBHOOK_SECRET"], request.headers, request.get_data())
    except WebhookVerificationError:
        return "", 400
    ...
```

The tolerance is 5 minutes (`tolerance=300`). Pass the raw body, not
re-serialised JSON.

## Development

```bash
uv venv .venv && uv pip install -e '.[dev]'
./scripts/generate.sh     # models.py + _async_client.py from ../../spec/openapi.v2.json
.venv/bin/pytest          # respx-mocked tests, sync + async
```

## Reconcile inventory

Use a preview client with rates access and the search scope for identifier
lookups. Replace the sample values with your own. With `AsyncVistaLink`, await the same method.

```python
rows = vl.packages.reconcile([
    {"reference": "property-97", "identifier": {"booking_hotel_id": "8244638"}},
    {"reference": "property-98", "hotel_id": "11111111-1111-4111-8111-111111111111"},
])
for row in rows:
    provider = row.coverage.providers.get("tui_uk") if row.coverage else None
    if provider and provider.status == "mapped":
        action = "save mapping only" if provider.live_ready is False else "validate trip"
        print(row.reference, row.coverage.hotel_id, action, row.coverage_request_id)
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

### Import inventory by supplier hotel ID

With a preview key enabled for supplier lookup, import one provider at a time.
Keep IDs as strings so leading zeros survive. Use a relative hotel path for
`easyjet`, six digits for `tui_uk` and up to 14 digits for `onthebeach`.
Replace these example values with your inventory.

```python
rows = vl.packages.reconcile_sources("tui_uk", [
    {"reference": "property-97", "source_hotel_id": "001234"},
    {"reference": "property-98", "source_hotel_id": "005678"},
])
for row in rows:
    if row.coverage is None:
        print(row.reference, row.status, row.resolve_request_id)
        continue
    source = row.coverage.providers[row.provider]
    print(row.reference, row.hotel_id, source.live_ready, row.coverage_request_id)
```

With `AsyncVistaLink`, await the same method. The client preserves order and
duplicate references locally. Each call accepts 1–50,000 rows. It looks up each
distinct supplier ID once in batches of up to 100, then checks coverage for
mapped hotels only. Check your remaining lookup quota first. Earlier batches
can consume quota even if a later request fails. A supplier lookup can also
consume quota when its worker is unavailable. No price request is made.

A failed request, conflicting ownership or missing source confirmation raises
an error for the import. These separate requests cannot detect every change
between snapshots, such as a replacement ID on a still-mapped hotel. Use the
returned canonical ID for subsequent trip validation. A false `live_ready`
means skip quotes. A missing flag gives no permission to quote. Confirm key
access, route and dates separately. Group easyJet hints only within the same
coverage request.
