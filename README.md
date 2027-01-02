# VistaLink API v2 SDKs and CLI

Client libraries and a command line for the VistaLink hotel API v2. The normal
source is `spec/openapi.v2.json`. This branch adds opt-in package and Expedia
preview overlays that are merged into a temporary copy for generation.

Official SDKs for the VistaLink hotel API v2 (https://api.vistalink.com/v2):
TypeScript (`@vistalink/api`), Python (`vistalink`) and the `vistalink` CLI.
Generated from the published OpenAPI document at
https://api.vistalink.com/v2/openapi.json. `@vistalink/api`, `@vistalink/cli`
and `vistalink` on PyPI are 0.0.1 name reservations. The unscoped `vistalink`
npm package is not published: npm blocks the name as too similar to an
existing package, and an exception has been requested. Until then the
publish workflow skips it. The first working release is 2.1.0 (Quotes),
published from this repository. Docs: https://vistalink.com/developers/docs.

## Layout

```
spec/
  openapi.v2.json        the API's published OpenAPI document (https://api.vistalink.com/v2/openapi.json)
  previews/              small OpenAPI overlays used only by preview SDK branches
packages/
  typescript/            @vistalink/api: openapi-typescript types + thin openapi-fetch client (ESM+CJS, Node 20+, browsers)
  python/                vistalink: datamodel-code-generator pydantic models + thin httpx client (sync + async)
  cli/                   @vistalink/cli: `vistalink` command on commander, built on @vistalink/api
  vistalink-unscoped/    vistalink (npm): the unscoped name, blocked by npm for now; its `vistalink` bin runs @vistalink/cli
scripts/
  regenerate.sh          regenerate all three from the published spec or SDK preview (`--test` builds and tests)
  sync_versions.py       SDK versions follow the spec's info.version, or VERSION_PIN (see Versioning)
  VERSION_PIN            0.0.1 while the names are being reserved
  reserve.sh             prints (never runs) the name-reservation publish commands
  spec_diff.py           structural OpenAPI diff (used for the nightly PR body)
.github/workflows/
  spec-sync.yml          nightly: diff against https://api.vistalink.com/v2/openapi.json, regenerate, test, open a PR (has not run yet)
  publish.yml            on a v* tag: verify, npm publish --provenance (SDK + CLI; unscoped once npm allows the name), PyPI trusted publishing (has not run yet)
```

## Package names

| Artifact | Name | Where it is set |
|---|---|---|
| npm SDK | `@vistalink/api` | `packages/typescript/package.json` |
| npm CLI | `@vistalink/cli` (binary `vistalink`) | `packages/cli/package.json`. The docs already print `npm install -g @vistalink/cli` (`lib/api-content.ts` `CLI_PACKAGE`) |
| npm, unscoped | `vistalink` (binary `vistalink`, runs `@vistalink/cli`). Not published: npm blocks the name pending an exception | `packages/vistalink-unscoped/package.json` |
| PyPI | `vistalink` (import `vistalink`) | `packages/python/pyproject.toml` |

On 2026-10-14, `@vistalink/api`, `@vistalink/cli` (npm org `@vistalink`) and
PyPI `vistalink` were reserved at 0.0.1; the unscoped npm `vistalink` still
404s (support request open).

## What every SDK does

- Bearer auth: `Authorization: Bearer vl_live_…` or `vl_test_…`.
- An `Idempotency-Key` is generated for the POSTs that create jobs or
  bookings: `/v2/bookings`, `/v2/rates/batch`, `/v2/rooms/reconcile`, and
  `/v2/rates` when `freshness: "live"`. The package preview's
  `/v2/packages/quotes` also always sends a key. The caller can override it,
  and retries resend the same key. Multi-hotel and On the Beach package quotes
  make one HTTP attempt. Keep the key and identical request body together
  for recovery after an uncertain result.
- Free test keys can try live direct rates through `/v2/rates` for one stay,
  with up to 10 submitted hotel inputs per job and 30 per workspace per UTC
  day. The daily count includes repeated, unresolved and alias inputs, while
  an idempotent replay does not add another submission. Live rates keep the
  existing $0.02 charge per distinct hotel with an available positive-priced
  offer. Free test keys do not get live batch rates, third-party rates or
  live refreshes through hotel detail.
- Retries on 429 (honouring `Retry-After`) and 503 with jittered exponential
  backoff. A Free live-rates daily-cap 429 returns immediately because its
  `Retry-After` points to the UTC reset. Multi-hotel and On the Beach package
  quote calls make one attempt to avoid automatic billable replays.
- Errors come back as `VistaLinkError{code, message, requestId, status,
  details}`. `code` is the API's `error.code`.
- `jobs.wait` / `bookings.wait` / `quotes.wait` polling, `jobs.download` for buffered `rates.batch`
  NDJSON and `jobs.downloadStream` / `jobs.download_stream` for streaming it
  (signed `result_url`, or `GET /v2/jobs/{id}/result` when it is null),
  a booking next-step helper for the three payment modes (`checkout`,
  `handoff`, `external`), `cursor` / `next_cursor` pagination helpers, and
  `webhooks.verify` (HMAC-SHA256 over `"<t>.<body>"` with a
  5-minute tolerance). The tests check `webhooks.verify` against a vector
  produced by the server's own signer.

## Develop

```bash
corepack enable                 # pnpm 10 via packageManager
pnpm install
scripts/regenerate.sh --test    # generate, typecheck, build, test (TS, CLI, Python)
scripts/regenerate.sh --sdk-preview --test  # reproducibly generate/test package and Expedia preview support
```

Individually: `pnpm --filter @vistalink/api test`, `pnpm --filter @vistalink/cli test`,
`cd packages/python && .venv/bin/pytest`.

To refresh the spec, take the API's published OpenAPI document. A nightly
workflow does the same and opens a pull request when it changes:

```bash
curl -fsSL https://api.vistalink.com/v2/openapi.json -o spec/openapi.v2.json
scripts/regenerate.sh --test
```

This branch includes the package-shopping and hotel-only Expedia previews.
Regenerate both SDK surfaces with `scripts/regenerate.sh --sdk-preview --test`
(`--package-preview` is retained as a compatibility alias). That command merges
`spec/previews/package-shopping.overlay.json` and
`spec/previews/expedia-rates.overlay.json` into a temporary copy of the
published spec, preserves package versions and leaves `spec/openapi.v2.json`
unchanged. Package and Expedia access are controlled by the preview API server.
Use its base URL and key, and do not publish this branch before the API release.

Use `vistalink packages availability --json` or `client.packages.availability()`
to discover released airport pairs. Then call `client.packages.providers()`
with a rates key to check account access and prices. Choose an exact pair
from `routes` and call `validate` before sending a billable `quotes` request.
A listed pair means the search is enabled. Availability for a specific stay
requires a quote.

For a multi-hotel search, require the exact route and `batch_enabled: true`
in public availability. Also require `access: "available"`, the exact route
and `batch_enabled: true` in the authenticated provider response. A missing
or false flag leaves batch mode off. Public availability describes deployment
settings and does not establish account access.

## Start with package supplier IDs

The preview adds `client.packages.resolve(provider, ids)` in Python and
TypeScript. It requires a live Scale or Enterprise key with rates scope
and explicit access to this lookup for the provider. The endpoint is
off by default. It checks reviewed mappings without requesting prices.

Check for `source_resolution_enabled: true` in the authenticated provider
entry. The API and playground share a daily supplier ID limit that resets
at 00:00 UTC. Submitted duplicates and misses count. The SDK and CLI
send each lookup once. An interrupted lookup may consume allowance.

Send 1–100 strings for one provider. Keep leading zeroes on six-digit
TUI UK codes, use the exact relative hotel path for easyJet, and use
numeric hotel ID strings for On the Beach. Keep your local references
alongside the input. Each result's zero-based `input` identifies the
original row, including repeated IDs.

```python
rows = [("local-1", "001234"), ("local-2", "005678")]
lookup = client.packages.resolve("tui_uk", [code for _, code in rows])
matched = [
    {"reference": rows[item.input][0], "hotel_id": str(item.hotel_id)}
    for item in lookup.results
    if item.status == "mapped" and item.hotel_id is not None
]
coverage = client.packages.reconcile(matched) if matched else []
```

```ts
const rows = [{ reference: "local-1", code: "001234" }];
const lookup = await client.packages.resolve("tui_uk", rows.map(r => r.code));
const matched = lookup.results.flatMap(item =>
  item.status === "mapped" && item.hotel_id
    ? [{ reference: rows[item.input].reference, hotel_id: item.hotel_id }]
    : []
);
const coverage = matched.length ? await client.packages.reconcile(matched) : [];
```

The example codes are illustrative. Keep unmapped and ambiguous rows for
review. A denied or unavailable lookup leaves the batch unverified.
A mapped result establishes identity only. Validate the trip and check
the dated quote separately.

## Reconcile a property list before quoting

The Python and TypeScript previews provide `client.packages.reconcile(rows)`.
Use a rates key with package coverage access. Include the search scope when
sending resolver identifiers. Both lookups are free. The helper never calls
the quote endpoint.

Each row has a local `reference` and exactly one of the following fields.

- `hotel_id` is a VistaLink UUID you already hold.
- `identifier` uses the existing hotel resolver format, such as a Booking
  property ID, Expedia listing URL or hotel website. For a supplier listing
  code, use the separate package lookup above when enabled.

The SDK keeps references local. It sends only the identifiers for resolution
and skips resolution entirely for UUID-only input. A request can contain
1–50,000 rows. The resolver accepts at most 500 name or engine identifiers
per call. For large imports, split your inventory into resumable groups.
The SDK checks coverage sequentially for up to 100 distinct UUIDs per request.
Multiple identifiers for the same hotel share a lookup.

Results follow your input order. For a supplied UUID, `resolution` and
`resolve_request_id` are null. Otherwise `resolution.input` indexes the
identifier subset. Only exact and verified matches proceed to coverage.
Review probable matches manually. A null `coverage` means no coverage lookup
was made for that row. A missing provider means its status was not returned
for this key. Keep ambiguous and unmapped rows separate. A failed request
raises an error and does not return a partial inventory.

When a provider returns `live_ready: false`, keep its mapping status and skip
quotes. The API normally omits this field when the provider is ready. An
omitted or null value makes no claim about readiness and grants no permission
on its own. For mapped hotels, check the public route and batch setting, then
the authenticated access, route and batch setting before validating the exact
itinerary.

`ProviderCoverage.batch_group` is an optional, nullable easyJet preview hint
with values from 1 to 100. Its value is scoped to one coverage response. Form
easyJet batches only from mapped hotels with the same non-null hint in that
response. For `packages.reconcile()`, use `(coverage_request_id, batch_group)`
as the group key. The integer may recur in later coverage responses. Independently
require the exact route and `batch_enabled: true` in public availability, plus
`access: "available"`, the exact route and `batch_enabled: true` in the
authenticated provider response. A `live_ready: false` result skips quotes.
Missing or null readiness makes no claim and is never permission by itself.
Missing or null hints, rows from separate coverage responses, and groups that
cannot form a valid batch stay single-hotel. Keep batches within the endpoint's
2–30 distinct canonical hotel ID limit. The hint is not a supplier or canonical
hotel ID, an access grant, or an availability signal. The SDKs do not batch or
quote from it automatically.
The package guides include [Python](packages/python/README.md#reconcile-inventory)
and [TypeScript](packages/typescript/README.md#reconcile-inventory) examples.

## Continue an exact On the Beach search

For a single mapped hotel, pair the exact submitted trip with its response.
Python `client.packages.next_page(trip, quote)` and TypeScript
`client.packages.nextPage(trip, quote)` return a candidate page number only
for a free, incomplete hotel search with contiguous progress. Neither method
sends a request. A missing suggestion means stop. It says nothing about
whether the hotel is sold out.

To continue, change only `page`, validate again and use a new idempotency
key for the changed request. Each new quote may incur a charge. A refusal
or pause ends the search. When `comparison_gaps` contains
`partial_price_comparison`, the prices used for outlier checks cover only
part of the search. A match can leave cheaper offers unobserved.

## Hotel-only Expedia preview

The Expedia preview uses the existing `POST /v2/rates` live-job workflow. It
requires a live Scale or Enterprise key with the `rates` scope and unrestricted
inventory, plus one approved VistaLink hotel UUID. Only one room with two adults,
no children, 1–28 nights and checkout within 500 days of UTC today is supported.
Use EUR and `freshness: live`. Cached and batch calls are excluded. Expedia
offers are observations and cannot be booked through VistaLink. A fresh verified
publication may be reused for up to five minutes. Each distinct hotel with a
positive available offer costs one `rates.ota.live` unit, including reuse.
Confirmed sold out, unknown and failed results cost zero. A timeout or missing
room binding never establishes sold out.

For a local SDK smoke test against an isolated preview API with recorded supplier
replies, build the preview clients first with
`scripts/regenerate.sh --sdk-preview --test`. A TypeScript request can then use
the same method as a live rates job:

```ts
import { VistaLink, type RatesResponse } from "@vistalink/api";

const vl = new VistaLink({
  apiKey: process.env.VISTALINK_API_KEY,
  baseUrl: process.env.PREVIEW_API_ORIGIN,
});
const job = await vl.rates.live({
  hotels: ["11111111-1111-4111-8111-111111111111"],
  channel: "expedia",
  currency: "EUR",
  stay: {
    check_in: "2027-04-20",
    check_out: "2027-04-22",
    rooms: [{ adults: 2, children_ages: [] }],
  },
}, { idempotencyKey: process.env.EXPEDIA_PREVIEW_IDEMPOTENCY_KEY });
const finished = await vl.jobs.wait(job.job_id, { timeoutMs: 180_000 });
const result = finished.result as RatesResponse | null;
console.log(result?.results[0]?.rooms);
```

Set `baseUrl` to the controlled preview API origin and use a persisted
`Idempotency-Key` when retrying the same request. The test suite uses mocked
HTTP replies and never contacts Expedia.

## Versioning

- **SDK major.minor = spec `info.version` major.minor.** Spec 2.0.x gives
  SDKs 2.0.x, and a spec at 2.1.0 moves every SDK to 2.1.0.
- The **patch** belongs to the SDKs: client fixes and docs that leave the API
  unchanged. It resets to 0 when the spec's minor moves.
  `scripts/sync_versions.py` enforces this in all six places the version
  lives. `--check` fails CI on drift.
- **Pin (name reservation).** While `scripts/VERSION_PIN` exists, its version
  is used everywhere and the spec rule is suspended, so neither a plain run nor
  the nightly spec-sync bumps 0.0.1 back to 2.0.0.
  `python3 scripts/sync_versions.py --reserve [0.0.x]` writes the pin (default
  0.0.1) and applies it; `--unpin` deletes it and re-applies the spec rule
  (0.0.x becomes the spec's `major.minor.0`). Unpin when the API v2 launch
  release is cut.
- The three packages always ship the same version from the same commit, so
  `@vistalink/api@2.1.3`, `@vistalink/cli@2.1.3` and `vistalink==2.1.3` were
  built from the same spec.
- Breaking API changes come with a new spec major and therefore a new SDK
  major. `X-VistaLink-Client: vistalink-ts/<v>` and
  `vistalink-python/<v>` are sent on every request so the API can see which
  versions are in use.

## Publishing

### Reserving the names (once, by hand)

`scripts/reserve.sh` prints the exact commands, in order, and runs none of
them: preflight (`sync_versions.py --check`, `regenerate.sh --test`),
`npm login`, then `pnpm --filter <pkg> publish --tag reserve --access public
--no-git-checks` for `@vistalink/api`, `@vistalink/cli` and `vistalink`, then
`python -m build`, `twine check --strict` and `twine upload` for PyPI.

- `pnpm publish` is used rather than `npm publish` in the package directory
  because it rewrites `workspace:*` to the real version and runs each
  package's `prepublishOnly` (typecheck, build, tests). `npm login`'s
  credentials are what it publishes with.
- The `reserve` dist-tag keeps 0.0.x off `latest` where the registry allows it.
  On a brand-new package npm may still point `latest` at the only version
  that exists.
- `publishConfig` is `{"access": "public"}` only. Provenance is passed on the
  command line in CI, because `publishConfig.provenance: true` makes a laptop
  publish fail.

### Releases (CI, on a `v*` tag)

`.github/workflows/publish.yml` checks `sync_versions.py --check` and that the
tag equals the package version, runs `regenerate.sh --test` and fails on
uncommitted generated code. Then:

- **npm**, with `permissions: id-token: write`: `pnpm pack` each package, then
  `npm publish <tarball> --provenance --access public --tag <reserve|latest>`,
  SDK first. Once the packages exist, set up **trusted publishing** on
  npmjs.com for each one (package settings → Trusted publisher → GitHub Actions:
  repo plus `publish.yml`), and then no `NPM_TOKEN` is needed. Until then the
  job falls back to the `NPM_TOKEN` secret. The CLI bundles the SDK at build
  time, so its only runtime dependency is `commander`. The package also vendors
  the Studio CLI source and ships it beside `dist/cli.js`. The command
  `vistalink studio <args>` runs it locally on Node 22+ without a download.
  After publishing, CI retries a clean install of the npm packages during
  registry propagation, then checks the published Studio help and JSON modes.
- **PyPI**, with **trusted publishing**: on pypi.org add a publisher for
  project `vistalink` (owner/repo, workflow `publish.yml`, environment `pypi`).
  The job builds sdist + wheel, runs `twine check --strict`, and uploads with
  `pypa/gh-action-pypi-publish`.

Neither registry needs a long-lived token after the reservation.

## Status and known gaps

- **Open vocabularies (Python).** The API adds values to some response fields without a new major:
  `reason`, `no_price_reason`, `failure_reason`, `basis`, `resolved_basis`, `kind`. In the Python
  models those are plain `str` (the values known at build time are in the field description), so
  a value this build has never seen is accepted instead of failing validation of the whole
  response. Request models keep closed enums. TypeScript types list the known values as a union;
  nothing is checked at run time, so an unknown value arrives as a string outside the union:
  write a `default` branch.

- The SDKs are generated from the API's published spec, `https://api.vistalink.com/v2/openapi.json`.
- When `Job.result_url` is null, the result is downloaded from
  `GET /v2/jobs/{id}/result` with the API key. A signed `result_url` elsewhere
  is fetched without the key.
- API v2 has no key-management endpoints. `vistalink keys create|revoke`
  point to the dashboard.
