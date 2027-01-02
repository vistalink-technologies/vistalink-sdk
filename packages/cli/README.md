# @vistalink/cli

> 0.0.x reserves the name; the first working release is 2.0.0, tracking API v2.

`vistalink` is the command line for the VistaLink hotel API v2. It is built on
`@vistalink/api` (bundled into the binary) and `commander`, and the API commands
run on Node 20+.

`vistalink studio` prints setup links and the Node version check. The Studio CLI
is bundled in this package, and `vistalink studio <args>` runs it directly on
Node 22+. Use `vistalink studio login` to pair through your signed-in browser,
then run `vistalink studio --help` to see workspace, team, billing, usage, logs,
jobs, and key commands. `vistalink keys list` lists API CLI profiles stored on
this machine, while `vistalink studio keys list` shows keys in the signed-in
remote workspace. For example, `vistalink --json studio keys list` and
`vistalink studio keys list --json` both emit machine-readable JSON.

The API CLI's `--profile` and `--base-url` options do not apply to Studio.
Studio stores sessions under `~/.config/vistalink/studio` by default, with
`VISTALINK_STUDIO_HOME` to change the location. Use `--origin URL` for a Studio
site origin. See the [Studio setup and pairing guide](https://vistalink.com/developers/agents/studio),
[workspace CLI pairing](https://vistalink.com/developers/dashboard?tab=overview#workspace-cli),
or [free onboarding](https://vistalink.com/developers/onboarding?tier=free).


```bash
npm install -g @vistalink/cli
vistalink login                     # prompts; or: echo "$KEY" | vistalink login
vistalink search "quiet place near the Colosseum with a rooftop" --check-in 2026-11-14 --check-out 2026-11-16
```

## Grammar

The grammar is the one the docs print:

```
vistalink <group> <verb> [id] [--flag value]…
```

Flags are the JSON field names in kebab-case. Scalars are bare, arrays of
scalars are comma-joined, and objects or arrays of objects are JSON
(`@file.json` works too). `--data @body.json` (or `-` for stdin) sends a whole
body, and per-field flags override it. Query parameters are flags as well.
`--json` prints the raw response; without it you get tables. Every command
in the docs works as printed. `test/docs-grammar.test.ts` replays all 22
samples the docs print, plus the same 22 built from `spec/openapi.v2.json`
without the site's parameter overlay.

For the next search page, pass the previous response's `next_cursor` by itself.
The cursor carries the original search and is valid for 30 minutes:

```bash
vistalink --json search run --cursor "$NEXT_CURSOR"
```

The `<group> <verb>` of every API operation comes from the spec's
`x-vistalink-cli` (`scripts/gen-operations.mjs` fails if an operation lacks
it). Whether a command takes `--idempotency-key` comes from the declared
`Idempotency-Key` header. A key is generated when that header is required
(bookings) or the call starts a job (`x-vistalink-kind: job`, or `--live`
rates). Package quotes always send the required header. Pass your own
`--idempotency-key` and keep it with the request body to retry after restarting
the CLI.

| Group | Verbs (docs) | Extras |
|---|---|---|
| `hotels` | `resolve`, `get <hotel_id>` | `resolve <url\|name…> [--city --country]` |
| `search` | `run` | `search "<query>" [--city --country --check-in --check-out --adults --budget-min --budget-max --min-stars --amenities]` |
| `rates` | `get`, `batch` | `rates <ids\|urls…> --check-in --check-out [--live] [--channel direct\|third_party\|expedia]`; `rates batch --file hotels.txt --check-in --check-out [--out r.ndjson]` waits and streams the NDJSON (signed `result_url`, else `GET /v2/jobs/{id}/result`) |
| `rooms` | `reconcile` | `--hotel <id> --source booking_url=… --source website_url=… [--supplied rooms.json]`, waits for the job |
| `bookings` | `create`, `get <id>`, `cancel <id>` | `create --payment-mode checkout\|handoff\|external [--return-url]`; `create --wait` polls until the guest has to act (prints the checkout, handoff or external link as `next`) or the booking is final (`confirmed`, `failed`, `expired`, `canceled`) |
| `quotes` | `create`, `get <id>`, `cancel <id>`, `accept <id> <offer_id>` | `create --hotel-id … --stay @stay.json [--price-to-beat auto\|'{"total":"250.00","currency":"EUR"}'] [--sandbox-outcome offer]`; `accept … --guest @guest.json` sends one intro email to the hotel |
| `jobs` | `list`, `get <id>`, `result <id>`, `cancel <id>` | `wait <id> [--timeout --interval]`. For a `rates.batch` job it streams the NDJSON (`--out`, `--no-download`). `result <id> [--out]` streams the NDJSON as-is |
| `webhooks` | `list`, `create`, `delete <id>`, `deliveries <id>` | `tail <id> [--interval 5] [--once]` |
| `chat` | `send` | |
| `catalog` | `amenities`, `engines`, `health`, `openapi` | `openapi` fetches the document (public). `--url` prints only its URL |
| `packages` | `providers`, `coverage`, `validate`, `quotes` | package shopping preview; quote requests use a 150-second per-attempt timeout by default |

## Package shopping preview

These commands are generated from the preview OpenAPI document in this branch.
Use the preview host and key supplied for your account. The API server controls
access, and production access has not been enabled. A quote result is an
observation and cannot be booked.

```bash
vistalink --base-url "$PREVIEW_API_ORIGIN" packages providers --json
vistalink --base-url "$PREVIEW_API_ORIGIN" packages coverage \
  --hotel-ids "$HOTEL_ID_1,$HOTEL_ID_2" --json
vistalink --base-url "$PREVIEW_API_ORIGIN" packages validate --data @trip.json --json
vistalink --base-url "$PREVIEW_API_ORIGIN" packages quotes --data @trip.json \
  --idempotency-key "$PACKAGE_SEARCH_IDEMPOTENCY_KEY" --timeout 150 --json
```

Coverage takes one to 100 canonical hotel UUIDs and returns each eligible
provider's `mapped`, `unmapped` or `ambiguous` status without requesting prices.
For `validate` and `quotes`, an exact trip may name `hotel_id` or
`source_hotel_id`, never both, and must set `max_hotels` to `1`.
Check the exact route in `packages providers --json`. Use a batch only when
the same provider returns `access: "available"` and `batch_enabled: true`.
Treat a missing flag as disabled. Public availability alone cannot confirm
access for your key.

On the Beach quotes make one HTTP attempt. For an exact hotel, consider
another page only after an uncharged, untruncated `unknown` result with
`reason: "hotel_search_incomplete"`, no offers and no retry hint. Check that
`coverage.pages` lists one to four consecutive pages starting at the requested
page and `coverage.pages_remaining` is positive. For example, after pages
1–4, change only `page` to 5. Validate again and use a new key for the
changed quote. Stop at a match, pause, refusal, missing progress or page 1000.

EasyJet and TUI UK batch trips can instead supply 2 to 30 distinct canonical
`hotel_ids`, with `max_hotels` equal to the list length. Omit `hotel_id`,
`source_hotel_id` and `board`, and omit `check_in` for TUI UK. Validate the
batch first and quote only when access is available. The response includes
ordered `hotel_results`; unknown results are not charged. Batch quote requests
are neither split nor automatically retried.

Save the exact request body and key before a billable quote search. Reuse both
when explicitly retrying after an uncertain result. `--timeout` is per HTTP
attempt, and the default 150 seconds covers the preview's roughly 130-second
search deadline.

Use `vistalink rates <ids…> --live` for a single-stay live rates request. Free
test keys can request the direct channel with up to 10
submitted hotel inputs per job and 30 per workspace per UTC day. Repeated,
unresolved and alias inputs count toward the daily limit. Replaying a request
with the same `Idempotency-Key` does not count it again. Live rates keep the
existing $0.02 charge per distinct hotel with an available positive-priced
offer returned.
Free test keys cannot use live `rates batch`, the `third_party` channel or a
live refresh through hotel detail. Build or higher is required for live
batch rates.

## Hotel-only Expedia preview

Expedia is available only on a live Scale or Enterprise key with `rates` scope
and unrestricted inventory. Supply one approved VistaLink hotel UUID, a single
room with two adults and no children, EUR, and a 1–28 night stay with checkout
within 500 days of UTC today. Use the `expedia` channel with `--live`. Cached
and batch Expedia requests are excluded, and Expedia offers cannot be booked
through VistaLink. The SDK test suite uses mocked replies and never contacts
Expedia.

After generating the SDK preview with `scripts/regenerate.sh --sdk-preview
--test`, use the CLI against a controlled preview API with recorded supplier
replies:

```bash
vistalink --base-url "$PREVIEW_API_ORIGIN" rates "$EXPEDIA_HOTEL_ID" \
  --check-in 2027-04-20 --check-out 2027-04-22 \
  --channel expedia --currency EUR --live --timeout 180 --json \
  --idempotency-key "$EXPEDIA_PREVIEW_IDEMPOTENCY_KEY"
```

The convenience command waits for the `rates.live` job and prints its result.
Keep the request body and idempotency key together when retrying.

When the daily Free allowance is exhausted, the API returns `rate_limited`
with `details.remaining` and `details.resets_at`. The CLI surfaces that
response immediately rather than retrying before the UTC reset.

Shortcuts: `vistalink resolve …` = `hotels resolve`, `vistalink hotel <id>` =
`hotels get`, `vistalink openapi` = `catalog openapi`.

Result downloads stream to stdout by default. With `--out`, the CLI writes a
temporary file beside the destination and replaces it only after the complete
download succeeds, so an interrupted transfer leaves an existing file intact.

Account commands: `login [--no-verify]`, `logout`, `keys list` (keys stored
on this machine, masked). `keys create` and `keys revoke` exit 11 and point
to the dashboard, because API v2 has no key-management endpoint.

Global flags: `--json`, `--profile <name>` (`$VISTALINK_PROFILE`), `--base-url <url>` (`$VISTALINK_BASE_URL`).

## Credentials

The key comes from `VISTALINK_API_KEY` if that is set. Otherwise it is the
key stored for the profile by `vistalink login`. Storage needs no native
modules:

- macOS: login keychain via `/usr/bin/security`. The key goes in on stdin
  (`security -i`), never in argv.
- Linux with a Secret Service: `secret-tool`, key on stdin.
- Everywhere else, or with `VISTALINK_CREDENTIAL_STORE=file`:
  `~/.config/vistalink/credentials` (directory 0700, file 0600).

`~/.config/vistalink/config.json` holds non-secret metadata (store, masked
key, base URL).

## Exit codes

| code | meaning |
|---|---|
| 0 | ok |
| 1 | unexpected error |
| 2 | usage error / `bad_request` |
| 3 | `unauthorized` (also: no key) |
| 4 | `forbidden` |
| 5 | `not_found` |
| 6 | `conflict` |
| 7 | `rate_limited` (after retries) |
| 8 | `insufficient_credit` |
| 9 | `upstream_error` |
| 10 | `unavailable` (after retries) |
| 11 | `not_implemented` |
| 12 | `network_error` |
| 13 | `timeout` (waiting) |
| 14 | `job_failed` |
| 15 | `job_canceled` |

Errors go to stderr as `Error: <message> (code=… status=… request_id=…)`. With
`--json` they are a JSON object instead.

## Development

```bash
pnpm run generate   # src/generated/operations.ts from ../../spec/openapi.v2.json (names from x-vistalink-cli)
pnpm test           # argument parsing, output formatting, exit codes, docs samples
pnpm build          # dist/cli.js (bin) + dist/index.js
node scripts/docs-samples.mjs <vistalink.com>/content/openapi.v2.json "<label>" test/fixtures/docs-cli-samples.json
node scripts/docs-samples.mjs ../../spec/openapi.v2.json "<label>" test/fixtures/spec-cli-samples.json
```

The source for the bundled Studio CLI is copied from the website repository's
`scripts/studio.mjs`. To refresh or verify the vendor, pass a website checkout
or the script path:

```bash
pnpm --filter @vistalink/cli studio:sync -- /path/to/vistalink.com
pnpm --filter @vistalink/cli studio:check -- /path/to/vistalink.com
```

The build copies the vendor to `dist/studio.mjs` and rewrites its help and usage
references to the `vistalink studio` entry point. The website source remains
unchanged.
