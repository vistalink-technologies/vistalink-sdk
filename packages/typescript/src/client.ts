import openapiFetch, { type Client } from "openapi-fetch";
import type { components, paths } from "./generated/schema.js";
import { VistaLinkError } from "./errors.js";
import { DEFAULT_RETRY, type RetryOptions, retryingFetch, sleep as defaultSleep, type Sleep } from "./retry.js";
import { paginate, paginateItems } from "./pagination.js";
import { verifyWebhook, type HeadersLike, type VerifyOptions, type WebhookEvent } from "./webhooks.js";

// The CommonJS build can receive the dependency's module object as its default.
const createClient: typeof openapiFetch = typeof openapiFetch === "function"
  ? openapiFetch
  : (openapiFetch as { default: typeof openapiFetch }).default;

export const SDK_VERSION = "2.13.4";
export const DEFAULT_BASE_URL = "https://api.vistalink.com";

type S = components["schemas"];
export type PackageReconcileRow =
  | { reference: string; identifier: S["HotelIdentifier"]; hotel_id?: never }
  | { reference: string; hotel_id: string; identifier?: never };
export interface PackageReconcileResult {
  reference: string;
  resolution: S["ResolveResult"] | null;
  coverage: S["HotelCoverage"] | null;
  resolve_request_id: string | null;
  coverage_request_id: string | null;
}
export interface PackageSourceInventoryRow {
  reference: string;
  source_hotel_id: string;
}
export interface PackageSourceInventoryResult {
  reference: string;
  source_hotel_id: string;
  provider: S["PackageSourceResolveRequest"]["provider"];
  status: S["PackageSourceResolveResult"]["status"];
  hotel_id: string | null;
  coverage: S["HotelCoverage"] | null;
  resolve_request_id: string;
  coverage_request_id: string | null;
}
export type Job = S["Job"];
export type JobStatus = Job["status"];
export type Booking = S["Booking"];
export type BookingStatus = Booking["status"];
/** Rates results include the Expedia observation channel in this preview. */
export type RatesResponse = Omit<S["RatesResponse"], "results"> & {
  results: Array<Omit<S["RateResult"], "channel"> & {
    channel: S["RateResult"]["channel"] | "expedia" | null;
  }>;
};
type StandardRatesRequest = Omit<S["RatesRequest"], "channel"> & {
  channel?: Exclude<NonNullable<S["RatesRequest"]["channel"]>, "expedia">;
};
/** Expedia is available only for one canonical hotel, a live EUR stay, 2 adults and one room. */
export type ExpediaRatesRequest = Omit<S["RatesRequest"], "hotels" | "channel" | "freshness" | "currency" | "stay"> & {
  hotels: [string];
  channel: "expedia";
  freshness: "live";
  currency: "EUR";
  stay: Omit<S["Stay"], "rooms"> & {
    rooms: [S["RoomOccupancy"] & { adults: 2; children_ages: [] }];
  };
};
export type PaymentMode = S["Payment"]["mode"];
export type Quote = S["Quote"];
export type QuoteStatus = Quote["status"];
export type HotelDetailQuery = NonNullable<paths["/v2/hotels/{hotel_id}"]["get"]["parameters"]["query"]>;
export type JobListQuery = NonNullable<paths["/v2/jobs"]["get"]["parameters"]["query"]>;
export type DeliveryListQuery = NonNullable<paths["/v2/webhooks/{webhook_id}/deliveries"]["get"]["parameters"]["query"]>;

export interface VistaLinkOptions {
  /** `vl_live_…` or `vl_test_…`. Only `catalog.health()` and the spec work without one. */
  apiKey?: string;
  /** Default `https://api.vistalink.com`. */
  baseUrl?: string;
  /** Retries after the first attempt for 429/503 (and safe network errors). Default 3. */
  maxRetries?: number;
  /** Per-attempt time to response headers (0 = none); pass RequestOptions.signal to cancel stream reads. Default 60 000. */
  timeoutMs?: number;
  /** Custom fetch (tests, proxies). Receives a `Request`. */
  fetch?: (input: Request) => Promise<Response>;
  /** Extra headers on every request. */
  headers?: Record<string, string>;
  /** Override the wait used between retries and polls (tests). */
  sleep?: Sleep;
  /** Idempotency-Key generator. Default `crypto.randomUUID()`. */
  idempotencyKey?: () => string;
}

export interface RequestOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export interface IdempotentRequestOptions extends RequestOptions {
  /** Sent as `Idempotency-Key`. Generated when omitted; reuse it to retry safely across processes. */
  idempotencyKey?: string;
}

export interface WaitOptions {
  /** Give up after this long (ms). Default 10 minutes. */
  timeoutMs?: number;
  /** First poll interval (ms). Grows ×1.5 up to `maxIntervalMs`. Default 2 000. */
  intervalMs?: number;
  /** Default 15 000. */
  maxIntervalMs?: number;
  signal?: AbortSignal;
  /** Called after every poll. */
  onPoll?: (value: Job) => void;
  /** Throw `VistaLinkError{code: "job_failed" | "job_canceled"}` for those outcomes. Default true. */
  throwOnFailure?: boolean;
}

export interface QuoteWaitOptions extends Omit<WaitOptions, "onPoll" | "throwOnFailure"> {
  /** Stop when the quote reaches one of these. Default: an offer to act on, or a closed quote. */
  until?: QuoteStatus[];
  onPoll?: (value: Quote) => void;
}

/** Quote states that never change again (`accepted` can still gain the hotel's late confirmation). */
export const QUOTE_FINAL: ReadonlySet<QuoteStatus> = new Set<QuoteStatus>([
  "accepted",
  "completed",
  "no_response",
  "declined",
  "cancelled",
  "failed",
]);
/** Where `quotes.wait` stops by default: the first offer, or the quote closing without one. */
export const QUOTE_STOP_DEFAULT: readonly QuoteStatus[] = ["offer_received", ...QUOTE_FINAL];

export interface BookingWaitOptions extends Omit<WaitOptions, "onPoll" | "throwOnFailure"> {
  /** Stop when the booking reaches one of these. Default: every state that needs the caller or is final. */
  until?: BookingStatus[];
  onPoll?: (value: Booking) => void;
}

export const JOB_TERMINAL: ReadonlySet<JobStatus> = new Set<JobStatus>(["succeeded", "failed", "canceled"]);
/** Booking states that never change again. */
export const BOOKING_FINAL: ReadonlySet<BookingStatus> = new Set<BookingStatus>(["confirmed", "failed", "expired", "canceled"]);
export const BOOKING_STOP_DEFAULT: readonly BookingStatus[] = [
  "requires_payment",
  "requires_user_action",
  "confirmed",
  "confirmation_pending",
  "failed",
  "expired",
  "canceled",
];

/**
 * What the caller has to do next with a booking, by payment mode:
 * - `checkout`: `requires_payment` → send the guest to `payment.checkout_url` (they pay the property).
 * - `handoff`: `requires_user_action` → send the guest to the hosted session at `handoff.url`.
 * - `external`: `requires_user_action` → send the guest to the engine's own prefilled page at `handoff.url`.
 * - `wait`: still `queued | processing | confirmation_pending`; poll or listen for `booking.updated`.
 * - `done`: final (`confirmed | failed | expired | canceled`); see `failure.reason` when not confirmed.
 */
export type BookingNextStep =
  | { action: "checkout" | "handoff" | "external"; url: string; expiresAt: string | null }
  | { action: "wait" | "done"; url: null; expiresAt: null };

export function bookingNextStep(b: Booking): BookingNextStep {
  const mode = b.payment?.mode;
  if (b.status === "requires_payment" && b.payment?.checkout_url) {
    return { action: "checkout", url: b.payment.checkout_url, expiresAt: b.payment.expires_at ?? null };
  }
  if (b.status === "requires_user_action" && b.handoff?.url) {
    return { action: mode === "external" ? "external" : "handoff", url: b.handoff.url, expiresAt: b.handoff.expires_at ?? null };
  }
  return { action: BOOKING_FINAL.has(b.status) ? "done" : "wait", url: null, expiresAt: null };
}

/** Split an NDJSON document (a `rates.batch` result) into parsed rows. */
export function parseNdjson<T = Record<string, unknown>>(text: string): T[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);
}

/** Narrow a 200-or-202 answer: `if (isJob(r)) await vl.jobs.wait(r.job_id)`. */
export function isJob(value: unknown): value is Job {
  return !!value && typeof value === "object" && "job_id" in value && "kind" in value && "status" in value;
}

function defaultIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

type FetchResult<T> = { data?: T; error?: unknown; response: Response };

async function readBodyPrefix(body: ReadableStream<Uint8Array>, maxBytes = 64 * 1024): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = "";
  try {
    while (bytesRead < maxBytes) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      const remaining = maxBytes - bytesRead;
      const prefix = value.subarray(0, remaining);
      bytesRead += prefix.byteLength;
      text += decoder.decode(prefix, { stream: true });
      if (prefix.byteLength < value.byteLength || bytesRead === maxBytes) {
        void reader.cancel().catch(() => {});
        return text + decoder.decode();
      }
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function abortableBody(body: ReadableStream<Uint8Array>, signal?: AbortSignal): ReadableStream<Uint8Array> {
  if (!signal) return body;
  const reader = body.getReader();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let settled = false;
  let aborting = false;
  let released = false;
  const cleanup = (): void => signal.removeEventListener("abort", onAbort);
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      reader.releaseLock();
    } catch {
      // A pending read can only be released after it settles.
    }
  };
  const abortReason = (): unknown => signal.reason ?? new DOMException("The operation was aborted", "AbortError");
  const onAbort = (): void => {
    if (settled || aborting) return;
    aborting = true;
    settled = true;
    cleanup();
    const reason = abortReason();
    try {
      controller?.error(reason);
    } catch {
      // The consumer may have already canceled or errored the wrapper.
    }
    void reader.cancel(reason).catch(() => {}).finally(release);
  };

  return new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(streamController) {
      if (aborting || settled) return;
      try {
        const { value, done } = await reader.read();
        if (settled || aborting) return;
        if (done) {
          settled = true;
          cleanup();
          streamController.close();
          release();
        } else {
          streamController.enqueue(value);
        }
      } catch (error) {
        if (settled || aborting) return;
        settled = true;
        cleanup();
        streamController.error(error);
        release();
      }
    },
    async cancel(reason) {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
}

/**
 * VistaLink API v2 client.
 *
 * ```ts
 * const vl = new VistaLink({ apiKey: process.env.VISTALINK_API_KEY });
 * const { hotels } = await vl.search.run({ query: "rooftop near the Pantheon" });
 * ```
 */
export class VistaLink {
  /** The underlying typed openapi-fetch client, for anything the helpers do not cover. */
  readonly raw: Client<paths>;
  readonly baseUrl: string;
  readonly openapiUrl: string;
  /** @internal Default headers used only to construct authenticated requests. */
  readonly #headers: Record<string, string>;
  private readonly sleep: Sleep;
  private readonly newKey: () => string;
  /** @internal the retrying fetch, without the client's default headers (signed result downloads). */
  readonly _fetch: (input: Request) => Promise<Response>;

  readonly hotels: HotelsResource;
  readonly search: SearchResource;
  readonly rates: RatesResource;
  readonly rooms: RoomsResource;
  readonly bookings: BookingsResource;
  readonly quotes: QuotesResource;
  readonly jobs: JobsResource;
  readonly webhooks: WebhooksResource;
  readonly chat: ChatResource;
  readonly catalog: CatalogResource;
  readonly packages: PackagesResource;

  constructor(opts: VistaLinkOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.openapiUrl = `${this.baseUrl}/v2/openapi.json`;
    this.sleep = opts.sleep ?? defaultSleep;
    this.newKey = opts.idempotencyKey ?? defaultIdempotencyKey;
    const retry: RetryOptions = {
      ...DEFAULT_RETRY,
      ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    };
    const baseFetch = opts.fetch ?? ((r: Request) => globalThis.fetch(r));
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-VistaLink-Client": `vistalink-ts/${SDK_VERSION}`,
      ...opts.headers,
    };
    if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
    this.#headers = headers;
    const defaultFetch = retryingFetch(baseFetch, retry, this.sleep);
    const sourceLookupFetch = retryingFetch(baseFetch, { ...retry, maxRetries: 0 }, this.sleep);
    const packageQuoteFetch = retryingFetch(
      baseFetch,
      { ...retry, timeoutMs: opts.timeoutMs === undefined ? 150_000 : opts.timeoutMs },
      this.sleep,
    );
    const singleAttemptQuoteFetch = retryingFetch(
      baseFetch,
      { ...retry, maxRetries: 0, timeoutMs: opts.timeoutMs === undefined ? 150_000 : opts.timeoutMs },
      this.sleep,
    );
    this._fetch = async (request) => {
      const path = new URL(request.url).pathname;
      // Every submitted supplier ID can consume the team's allowance, even after a timeout.
      if (path.endsWith("/v2/packages/resolve") && request.method === "POST") return sourceLookupFetch(request);
      if (path.endsWith("/v2/packages/quotes") && request.method === "POST") {
        const body = await request.clone().json().catch(() => null) as { hotel_ids?: unknown; provider?: unknown } | null;
        // A batch is one billable observation. Let callers retry it explicitly with its saved key.
        if (Array.isArray(body?.hotel_ids)) return singleAttemptQuoteFetch(request);
        // On the Beach pages are separately billed observations. Each page is one attempt.
        if (body?.provider === "onthebeach") return singleAttemptQuoteFetch(request);
        return packageQuoteFetch(request);
      }
      return defaultFetch(request);
    };
    this.raw = createClient<paths>({ baseUrl: this.baseUrl, headers, fetch: this._fetch });
    this.hotels = new HotelsResource(this);
    this.search = new SearchResource(this);
    this.rates = new RatesResource(this);
    this.rooms = new RoomsResource(this);
    this.bookings = new BookingsResource(this);
    this.quotes = new QuotesResource(this);
    this.jobs = new JobsResource(this);
    this.webhooks = new WebhooksResource(this);
    this.chat = new ChatResource(this);
    this.catalog = new CatalogResource(this);
    this.packages = new PackagesResource(this);
  }

  /** @internal Build stream headers without exposing defaults on the client object. */
  _headersForResult(extraHeaders?: Record<string, string>): Headers {
    const headers = new Headers(this.#headers);
    headers.set("Accept", "application/x-ndjson, application/json");
    for (const [name, value] of Object.entries(extraHeaders ?? {})) headers.set(name, value);
    return headers;
  }

  /** @internal unwrap an openapi-fetch result or throw `VistaLinkError`. */
  async _unwrap<T>(p: Promise<FetchResult<T>>): Promise<T> {
    let r: FetchResult<T>;
    try {
      r = await p;
    } catch (cause) {
      if (cause instanceof VistaLinkError) throw cause;
      if ((cause as Error)?.name === "AbortError") throw cause;
      throw new VistaLinkError({ code: "network_error", message: String((cause as Error)?.message ?? cause), status: 0, cause });
    }
    if (!r.response.ok) throw VistaLinkError.fromResponse(r.response.status, r.error, r.response.headers);
    if (r.response.status === 204) return {} as T; // no body (e.g. a DELETE answered 204)
    if (r.data === undefined) {
      throw new VistaLinkError({
        code: "invalid_response",
        message: `Empty response body (HTTP ${r.response.status})`,
        status: r.response.status,
        requestId: r.response.headers.get("x-request-id"),
      });
    }
    return r.data;
  }

  /** @internal request headers plus an `Idempotency-Key` (the caller's, or a fresh one). */
  _idem(opts?: IdempotentRequestOptions): Record<string, string> {
    return { ...opts?.headers, "Idempotency-Key": opts?.idempotencyKey ?? this.newKey() };
  }

  /** @internal the declared `Idempotency-Key` header parameter. */
  _idemParams(opts?: IdempotentRequestOptions): { header: { "Idempotency-Key": string } } {
    return { header: { "Idempotency-Key": opts?.idempotencyKey ?? this.newKey() } };
  }

  /** @internal generic poller */
  async _poll<T>(
    get: () => Promise<T>,
    done: (v: T) => boolean,
    opts: { timeoutMs?: number; intervalMs?: number; maxIntervalMs?: number; signal?: AbortSignal; onPoll?: (v: T) => void },
    what: string,
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
    const deadline = Date.now() + timeoutMs;
    let interval = opts.intervalMs ?? 2_000;
    const maxInterval = opts.maxIntervalMs ?? 15_000;
    for (;;) {
      const value = await get();
      opts.onPoll?.(value);
      if (done(value)) return value;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new VistaLinkError({ code: "timeout", message: `Timed out after ${timeoutMs} ms waiting for ${what}`, status: 0, details: { last: value } });
      }
      await this.sleep(Math.min(interval, remaining), opts.signal);
      interval = Math.min(maxInterval, Math.round(interval * 1.5));
    }
  }
}

class Resource {
  constructor(protected readonly vl: VistaLink) {}
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

function isCanonicalUuid(value: string): boolean {
  return CANONICAL_UUID.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidReconcileResponse(message: string): VistaLinkError {
  return new VistaLinkError({ code: "invalid_response", message, status: 0 });
}

function requireRequestId(value: unknown, request: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidReconcileResponse(`${request} omitted its request ID`);
  }
  return value;
}

function validatePackageCoverageResponse(response: unknown): S["CoverageResponse"] {
  if (!isRecord(response)) {
    throw invalidReconcileResponse("Package coverage returned an invalid response");
  }
  if (response.billing !== null) {
    throw invalidReconcileResponse("Package coverage returned non-null billing");
  }
  requireRequestId(response.request_id, "package coverage");
  if (!Array.isArray(response.results)) {
    throw invalidReconcileResponse("Package coverage results must be an array");
  }

  for (const result of response.results as unknown[]) {
    if (!isRecord(result) || !isRecord(result.providers)) {
      throw invalidReconcileResponse("Package coverage returned invalid provider states");
    }
    for (const provider of Object.values(result.providers)) {
      if (
        !isRecord(provider)
        || typeof provider.status !== "string"
        || !["mapped", "unmapped", "ambiguous"].includes(provider.status)
        || (provider.live_ready != null && typeof provider.live_ready !== "boolean")
      ) {
        throw invalidReconcileResponse("Package coverage returned an invalid provider state");
      }
      if (
        provider.batch_group != null
        && (typeof provider.batch_group !== "number" || !Number.isInteger(provider.batch_group)
          || provider.batch_group < 1 || provider.batch_group > 100)
      ) {
        throw invalidReconcileResponse("Package coverage returned an invalid batch_group");
      }
    }
  }
  return response as unknown as S["CoverageResponse"];
}

function copyHotelCoverage(coverage: S["HotelCoverage"]): S["HotelCoverage"] {
  return {
    hotel_id: coverage.hotel_id,
    providers: Object.fromEntries(
      Object.entries(coverage.providers).map(([provider, value]) => [provider, { ...value }]),
    ),
  };
}

function isValidPackageSourceHotelId(
  provider: S["PackageSourceResolveRequest"]["provider"],
  sourceHotelId: string,
): boolean {
  if (provider === "tui_uk") return /^[0-9]{6}$/.test(sourceHotelId);
  if (provider === "onthebeach") return /^[0-9]{1,14}$/.test(sourceHotelId);
  if (
    sourceHotelId.length < 2
    || sourceHotelId.length > 500
    || !sourceHotelId.startsWith("/")
    || /\s|\/\/|[?#\\]|\.\./u.test(sourceHotelId)
  ) {
    return false;
  }
  return !sourceHotelId.slice(1).split("/").some((segment) => segment === ".");
}

export class HotelsResource extends Resource {
  /** `POST /v2/hotels/resolve` — free. Up to 50,000 identifiers. */
  resolve(body: S["ResolveRequest"], opts?: RequestOptions): Promise<S["ResolveResponse"]> {
    return this.vl._unwrap(this.vl.raw.POST("/v2/hotels/resolve", { body, ...opts }));
  }

  /** `GET /v2/hotels/{hotel_id}`. Pass `search_id` from a search to hit the warmed cache. */
  get(hotelId: string, query?: HotelDetailQuery, opts?: RequestOptions): Promise<S["HotelDetailResponse"]> {
    return this.vl._unwrap(
      this.vl.raw.GET("/v2/hotels/{hotel_id}", { params: { path: { hotel_id: hotelId }, query }, ...opts }),
    );
  }
}

export class SearchResource extends Resource {
  /** `POST /v2/search`. */
  run(body: S["SearchRequest"], opts?: RequestOptions): Promise<S["SearchResponse"]> {
    return this.vl._unwrap(this.vl.raw.POST("/v2/search", { body, ...opts }));
  }

  /** Answer a `needs_clarification` response. */
  answer(searchId: string, answers: S["ClarificationAnswer"][], opts?: RequestOptions): Promise<S["SearchResponse"]> {
    return this.run({ search_id: searchId, answers }, opts);
  }

  /** Every page of a search (`cursor` → `next_cursor`). Pages after the first are free. */
  pages(body: S["SearchRequest"], opts?: RequestOptions & { maxPages?: number }): AsyncGenerator<S["SearchResponse"]> {
    let searchId: string | undefined;
    return paginate(async (cursor) => {
      const page = await this.run(cursor ? { ...body, search_id: searchId ?? body.search_id, cursor } : body, opts);
      searchId = page.search_id ?? searchId;
      return page;
    }, opts);
  }
}

export class RatesResource extends Resource {
  /** `POST /v2/rates` as sent: cached → `RatesResponse` (200), live → `Job` (202). Use `isJob()` to narrow. */
  get(body: StandardRatesRequest | ExpediaRatesRequest, opts?: IdempotentRequestOptions): Promise<RatesResponse | Job> {
    const live = body.freshness === "live" || opts?.idempotencyKey !== undefined;
    const params = live ? this.vl._idemParams(opts) : undefined;
    const request = this.vl.raw.POST("/v2/rates", {
      body: body as S["RatesRequest"],
      params,
      signal: opts?.signal,
      headers: opts?.headers,
    }) as Promise<FetchResult<RatesResponse | Job>>;
    return this.vl._unwrap(request);
  }

  /** Cached rates, sync. Billed per hotel `observed` (or `stale` within `max_age_hours`). */
  async cached(body: Omit<StandardRatesRequest, "freshness">, opts?: RequestOptions): Promise<RatesResponse> {
    const r = await this.get({ ...body, freshness: "cached" }, opts);
    if (isJob(r)) throw new VistaLinkError({ code: "invalid_response", message: "Expected cached rates, got a job", status: 202 });
    return r;
  }

  /** Live rates: starts a `rates.live` job (202). Wait with `jobs.wait(job.job_id)`. */
  async live(
    body: Omit<StandardRatesRequest, "freshness"> | Omit<ExpediaRatesRequest, "freshness">,
    opts?: IdempotentRequestOptions,
  ): Promise<Job> {
    const r = await this.get({ ...body, freshness: "live" }, opts);
    if (!isJob(r)) throw new VistaLinkError({ code: "invalid_response", message: "Expected a job for live rates", status: 200 });
    return r;
  }

  /**
   * `POST /v2/rates/batch` — 202 `rates.batch` job. When it succeeds the NDJSON
   * result comes from `jobs.download(job)` (`result_url`, or `GET /v2/jobs/{id}/result`).
   */
  batch(body: S["RatesBatchRequest"], opts?: IdempotentRequestOptions): Promise<Job> {
    return this.vl._unwrap(
      this.vl.raw.POST("/v2/rates/batch", { body, params: this.vl._idemParams(opts), signal: opts?.signal, headers: opts?.headers }),
    );
  }
}

export class RoomsResource extends Resource {
  /** `POST /v2/rooms/reconcile` — 202 job, or 200 result when every source is supplied rooms for a known hotel. */
  reconcile(body: S["ReconcileRequest"], opts?: IdempotentRequestOptions): Promise<S["ReconcileResult"] | Job> {
    return this.vl._unwrap(
      this.vl.raw.POST("/v2/rooms/reconcile", { body, params: this.vl._idemParams(opts), signal: opts?.signal, headers: opts?.headers }),
    );
  }
}

export class BookingsResource extends Resource {
  /**
   * `POST /v2/bookings` — `Idempotency-Key` is required by the API and generated here when omitted.
   * `payment.mode` is `checkout` (hosted checkout link), `handoff` (hosted guest session) or
   * `external` (the engine's own prefilled page); the guest always pays the property.
   */
  create(body: S["BookingRequest"], opts?: IdempotentRequestOptions): Promise<Booking> {
    return this.vl._unwrap(
      this.vl.raw.POST("/v2/bookings", { body, params: this.vl._idemParams(opts), signal: opts?.signal, headers: opts?.headers }),
    );
  }

  get(bookingId: string, opts?: RequestOptions): Promise<Booking> {
    return this.vl._unwrap(this.vl.raw.GET("/v2/bookings/{booking_id}", { params: { path: { booking_id: bookingId } }, ...opts }));
  }

  /**
   * Moves the booking to `canceled`. Allowed while `queued | requires_payment | requires_user_action`,
   * and while `processing` before the engine submit (409 `conflict` after it).
   */
  cancel(bookingId: string, opts?: RequestOptions): Promise<Booking> {
    return this.vl._unwrap(
      this.vl.raw.POST("/v2/bookings/{booking_id}/cancel", { params: { path: { booking_id: bookingId } }, ...opts }),
    );
  }

  /**
   * Poll until the booking needs the caller or is final (`confirmed | failed | expired | canceled`,
   * or `confirmation_pending`). `bookingNextStep(b)` says what to show: `payment.checkout_url`
   * (mode `checkout`) or `handoff.url` (modes `handoff` and `external`).
   */
  wait(bookingId: string, opts: BookingWaitOptions = {}): Promise<Booking> {
    const until = new Set<BookingStatus>(opts.until ?? BOOKING_STOP_DEFAULT);
    return this.vl._poll(() => this.get(bookingId, { signal: opts.signal }), (b) => until.has(b.status), opts, `booking ${bookingId}`);
  }
}

export class QuotesResource extends Resource {
  /**
   * `POST /v2/quotes` — VistaLink emails the hotel for a direct price on the stay, on behalf of a
   * guest it does not name. `Idempotency-Key` is required by the API and generated here when omitted.
   * Answers with the Quote (202), or the open quote for the same hotel and stay (200, no new email).
   * $0.25 per quote the hotel answers with a price; test keys get a simulated hotel (`sandbox_outcome`).
   */
  create(body: S["QuoteRequest"], opts?: IdempotentRequestOptions): Promise<Quote> {
    return this.vl._unwrap(
      this.vl.raw.POST("/v2/quotes", { body, params: this.vl._idemParams(opts), signal: opts?.signal, headers: opts?.headers }),
    );
  }

  get(quoteId: string, opts?: RequestOptions): Promise<Quote> {
    return this.vl._unwrap(this.vl.raw.GET("/v2/quotes/{quote_id}", { params: { path: { quote_id: quoteId } }, ...opts }));
  }

  /** Stops further emails to the hotel. Free; a quote cancelled after a priced offer keeps its charge. */
  cancel(quoteId: string, opts?: RequestOptions): Promise<Quote> {
    return this.vl._unwrap(
      this.vl.raw.POST("/v2/quotes/{quote_id}/cancel", { params: { path: { quote_id: quoteId } }, ...opts }),
    );
  }

  /**
   * Accept one offer: the hotel gets ONE introduction email with the guest copied, and confirms the
   * booking with them directly. It can't be taken back. Free. Sends an `Idempotency-Key` (generated
   * when omitted), so a retry never introduces the guest twice.
   */
  accept(quoteId: string, offerId: string, body: S["QuoteAcceptRequest"], opts?: IdempotentRequestOptions): Promise<Quote> {
    return this.vl._unwrap(
      this.vl.raw.POST("/v2/quotes/{quote_id}/offers/{offer_id}/accept", {
        body,
        params: { path: { quote_id: quoteId, offer_id: offerId }, ...this.vl._idemParams(opts) },
        signal: opts?.signal,
        headers: opts?.headers,
      }),
    );
  }

  /** Poll until the quote has an offer or closes (`QUOTE_STOP_DEFAULT`). Hotels usually reply within hours. */
  wait(quoteId: string, opts: QuoteWaitOptions = {}): Promise<Quote> {
    const until = new Set<QuoteStatus>(opts.until ?? QUOTE_STOP_DEFAULT);
    return this.vl._poll(() => this.get(quoteId, { signal: opts.signal }), (q) => until.has(q.status), opts, `quote ${quoteId}`);
  }
}

export class JobsResource extends Resource {
  get(jobId: string, opts?: RequestOptions): Promise<Job> {
    return this.vl._unwrap(this.vl.raw.GET("/v2/jobs/{job_id}", { params: { path: { job_id: jobId } }, ...opts }));
  }

  list(query?: JobListQuery, opts?: RequestOptions): Promise<S["JobList"]> {
    return this.vl._unwrap(this.vl.raw.GET("/v2/jobs", { params: { query }, ...opts }));
  }

  /** Every job across pages. */
  listAll(query: Omit<JobListQuery, "cursor"> = {}, opts?: RequestOptions & { maxPages?: number }): AsyncGenerator<Job> {
    return paginateItems((cursor) => this.list({ ...query, cursor }, opts), (p) => p.jobs, opts);
  }

  cancel(jobId: string, opts?: RequestOptions): Promise<Job> {
    return this.vl._unwrap(this.vl.raw.POST("/v2/jobs/{job_id}/cancel", { params: { path: { job_id: jobId } }, ...opts }));
  }

  /**
   * `GET /v2/jobs/{id}/result` — the raw NDJSON of a finished `rates.batch` job (free).
   * `parseNdjson()` splits it into rows.
   */
  async result(jobId: string, opts?: RequestOptions): Promise<string> {
    return this.vl._unwrap(
      this.vl.raw.GET("/v2/jobs/{job_id}/result", {
        params: { path: { job_id: jobId } },
        parseAs: "text",
        ...opts,
        headers: { Accept: "application/x-ndjson, application/json", ...opts?.headers },
      }) as Promise<FetchResult<string>>,
    );
  }

  /**
   * Stream the raw NDJSON bytes from `GET /v2/jobs/{id}/result`. The caller owns
   * the stream and should consume it or cancel it when finished early.
   */
  resultStream(jobId: string, opts?: RequestOptions): Promise<ReadableStream<Uint8Array>> {
    const url = `${this.vl.baseUrl}/v2/jobs/${encodeURIComponent(jobId)}/result`;
    return this.fetchResultStream(url, opts, false);
  }

  /**
   * The NDJSON result of a succeeded job: from `result_url` when it is a signed
   * link elsewhere (fetched without the API key), otherwise from
   * `GET /v2/jobs/{id}/result` (also when `result_url` is null).
   */
  async download(job: Pick<Job, "job_id" | "result_url">, opts?: RequestOptions): Promise<string> {
    const url = job.result_url;
    if (!url || new URL(url, this.vl.baseUrl).origin === new URL(this.vl.baseUrl).origin) {
      return this.result(job.job_id, opts);
    }
    const res = await this.vl._fetch(new Request(url, { signal: opts?.signal, headers: opts?.headers }));
    if (!res.ok) {
      throw new VistaLinkError({ code: "upstream_error", message: `Downloading result_url failed (HTTP ${res.status})`, status: res.status });
    }
    return res.text();
  }

  /**
   * Stream a finished job's raw NDJSON bytes. Same-origin results use the
   * authenticated API route; signed external URLs are fetched anonymously.
   * No API or caller headers are sent to a signed URL, including across its
   * redirects. The caller owns the returned stream.
   */
  downloadStream(job: Pick<Job, "job_id" | "result_url">, opts?: RequestOptions): Promise<ReadableStream<Uint8Array>> {
    const url = job.result_url;
    if (!url || new URL(url, this.vl.baseUrl).origin === new URL(this.vl.baseUrl).origin) {
      return this.resultStream(job.job_id, opts);
    }
    return this.fetchResultStream(new URL(url, this.vl.baseUrl).toString(), opts, true);
  }

  private async fetchResultStream(
    url: string,
    opts: RequestOptions | undefined,
    anonymous: boolean,
  ): Promise<ReadableStream<Uint8Array>> {
    const headers = anonymous
      ? new Headers({ Accept: "application/x-ndjson, application/json" })
      : this.vl._headersForResult(opts?.headers);
    const response = await this.vl._fetch(new Request(url, {
      method: "GET",
      signal: opts?.signal,
      headers,
      credentials: "omit",
      // Authenticated API requests must never forward credentials to a redirect.
      // Signed URLs are already anonymous, so following a storage redirect is safe.
      redirect: anonymous ? "follow" : "error",
    }));
    if (!response.ok) {
      if (anonymous) {
        await response.body?.cancel().catch(() => {});
        throw new VistaLinkError({
          code: "upstream_error",
          message: `Downloading result_url failed (HTTP ${response.status})`,
          status: response.status,
        });
      }
      const text = response.body
        ? await readBodyPrefix(abortableBody(response.body, opts?.signal))
        : "";
      let body: unknown = text;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        // Keep the response text for the standard error mapper.
      }
      throw VistaLinkError.fromResponse(response.status, body, response.headers);
    }
    if (!response.body) {
      throw new VistaLinkError({
        code: "invalid_response",
        message: `Empty response body (HTTP ${response.status})`,
        status: response.status,
        requestId: response.headers.get("x-request-id"),
      });
    }
    return abortableBody(response.body, opts?.signal);
  }

  /** `wait` then `download`: the NDJSON of a `rates.batch` job once it succeeds. */
  async waitForResult(jobId: string, opts: WaitOptions = {}): Promise<{ job: Job; ndjson: string }> {
    const job = await this.wait(jobId, { ...opts, throwOnFailure: true });
    return { job, ndjson: await this.download(job, { signal: opts.signal }) };
  }

  /** Poll `GET /v2/jobs/{id}` until `succeeded | failed | canceled`. */
  async wait(jobId: string, opts: WaitOptions = {}): Promise<Job> {
    const job = await this.vl._poll(() => this.get(jobId, { signal: opts.signal }), (j) => JOB_TERMINAL.has(j.status), opts, `job ${jobId}`);
    if (opts.throwOnFailure !== false && job.status !== "succeeded") {
      throw new VistaLinkError({
        code: job.status === "canceled" ? "job_canceled" : "job_failed",
        message: job.error?.message ?? `Job ${jobId} ${job.status}`,
        status: 0,
        requestId: job.request_id ?? null,
        details: { job_id: job.job_id, kind: job.kind, error: job.error ?? null },
      });
    }
    return job;
  }
}

export class WebhooksResource extends Resource {
  create(body: S["WebhookCreateRequest"], opts?: RequestOptions): Promise<S["WebhookCreated"]> {
    return this.vl._unwrap(this.vl.raw.POST("/v2/webhooks", { body, ...opts }));
  }

  list(opts?: RequestOptions): Promise<S["WebhookList"]> {
    return this.vl._unwrap(this.vl.raw.GET("/v2/webhooks", { ...opts }));
  }

  /** `DELETE /v2/webhooks/{id}` — 204, no body. */
  async delete(webhookId: string, opts?: RequestOptions): Promise<void> {
    await this.vl._unwrap(this.vl.raw.DELETE("/v2/webhooks/{webhook_id}", { params: { path: { webhook_id: webhookId } }, ...opts }));
  }

  deliveries(webhookId: string, query?: DeliveryListQuery, opts?: RequestOptions): Promise<S["WebhookDeliveryList"]> {
    return this.vl._unwrap(
      this.vl.raw.GET("/v2/webhooks/{webhook_id}/deliveries", { params: { path: { webhook_id: webhookId }, query }, ...opts }),
    );
  }

  /** Verify `X-VistaLink-Signature` over the raw body (5-minute tolerance) and return the parsed event. */
  verify<T = Record<string, unknown>>(
    secret: string,
    headers: HeadersLike,
    rawBody: string | Uint8Array | ArrayBuffer,
    opts?: VerifyOptions,
  ): Promise<WebhookEvent<T>> {
    return verifyWebhook<T>(secret, headers, rawBody, opts);
  }
}

export class ChatResource extends Resource {
  send(body: S["ChatRequest"], opts?: RequestOptions): Promise<S["ChatResponse"]> {
    return this.vl._unwrap(this.vl.raw.POST("/v2/chat", { body, ...opts }));
  }
}

export class CatalogResource extends Resource {
  amenities(opts?: RequestOptions): Promise<S["AmenityList"]> {
    return this.vl._unwrap(this.vl.raw.GET("/v2/amenities", { ...opts }));
  }

  engines(opts?: RequestOptions): Promise<S["EngineList"]> {
    return this.vl._unwrap(this.vl.raw.GET("/v2/engines", { ...opts }));
  }

  health(opts?: RequestOptions): Promise<S["Health"]> {
    return this.vl._unwrap(this.vl.raw.GET("/v2/health", { ...opts }));
  }

  /** `GET /v2/openapi.json` — this API's OpenAPI 3.1 document (public). */
  openapi(opts?: RequestOptions): Promise<Record<string, unknown>> {
    return this.vl._unwrap(this.vl.raw.GET("/v2/openapi.json", { ...opts }) as Promise<FetchResult<Record<string, unknown>>>);
  }
}

/** Package shopping preview endpoints. Use only with a server that has enabled access for the key. */
export class PackagesResource extends Resource {
  /** `GET /v2/packages/availability` — released airport pairs. */
  availability(opts?: RequestOptions): Promise<S["PackageAvailability"]> {
    return this.vl._unwrap(
      this.vl.raw.GET("/v2/packages/availability", { ...opts }) as Promise<FetchResult<S["PackageAvailability"]>>,
    );
  }

  /** `GET /v2/packages/providers` — provider input rules and this key's access. */
  providers(opts?: RequestOptions): Promise<S["Catalogue"]> {
    return this.vl._unwrap(
      this.vl.raw.GET("/v2/packages/providers", { ...opts }) as Promise<FetchResult<S["Catalogue"]>>,
    );
  }

  /** Look up exact supplier hotel IDs without shopping. Requires provider-specific access. */
  resolve(provider: S["PackageSourceResolveRequest"]["provider"], sourceHotelIds: string[], opts?: RequestOptions): Promise<S["PackageSourceResolveResponse"]> {
    return this.vl._unwrap(
      this.vl.raw.POST("/v2/packages/resolve", {
        ...opts, body: { provider, source_hotel_ids: sourceHotelIds },
      }) as Promise<FetchResult<S["PackageSourceResolveResponse"]>>,
    );
  }

  /** `POST /v2/packages/coverage` — check one to 100 canonical hotel UUIDs without pricing. */
  async coverage(hotelIds: string[], opts?: RequestOptions): Promise<S["CoverageResponse"]> {
    const response = await this.vl._unwrap(
      this.vl.raw.POST("/v2/packages/coverage", { body: { hotel_ids: hotelIds }, ...opts }) as Promise<FetchResult<S["CoverageResponse"]>>,
    );
    return validatePackageCoverageResponse(response);
  }

  /**
   * Resolve a supplier inventory for one provider, then check VistaLink coverage.
   * Supplier lookup uses the provider's source-resolution quota. The helper does
   * not quote packages and keeps local references out of both requests.
   */
  async reconcileSources(
    provider: S["PackageSourceResolveRequest"]["provider"],
    rows: readonly PackageSourceInventoryRow[],
    opts?: RequestOptions,
  ): Promise<PackageSourceInventoryResult[]> {
    if (!["easyjet", "onthebeach", "tui_uk"].includes(provider)) {
      throw new TypeError("packages.reconcileSources requires a supported provider");
    }
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 50_000) {
      throw new RangeError("packages.reconcileSources requires between 1 and 50,000 rows");
    }

    const references: string[] = [];
    const sourceHotelIdsByRow: string[] = [];
    const sourceIndexByRow: number[] = [];
    const uniqueSourceHotelIds: string[] = [];
    const sourceIndexById = new Map<string, number>();

    // Validate and snapshot every row before sending the quota-consuming lookup.
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex] as PackageSourceInventoryRow | null | undefined;
      if (!row || typeof row !== "object") {
        throw new TypeError(`packages.reconcileSources row ${rowIndex} must be an object`);
      }
      const reference = row.reference;
      const sourceHotelId = row.source_hotel_id;
      if (typeof reference !== "string" || reference.trim().length === 0) {
        throw new TypeError(`packages.reconcileSources row ${rowIndex} requires a nonempty reference`);
      }
      if (typeof sourceHotelId !== "string" || !isValidPackageSourceHotelId(provider, sourceHotelId)) {
        throw new TypeError(`packages.reconcileSources row ${rowIndex} has an invalid ${provider} source hotel ID`);
      }

      references.push(reference);
      sourceHotelIdsByRow.push(sourceHotelId);
      let sourceIndex = sourceIndexById.get(sourceHotelId);
      if (sourceIndex === undefined) {
        sourceIndex = uniqueSourceHotelIds.length;
        sourceIndexById.set(sourceHotelId, sourceIndex);
        uniqueSourceHotelIds.push(sourceHotelId);
      }
      sourceIndexByRow.push(sourceIndex);
    }

    const resolutionBySource: Array<{
      status: S["PackageSourceResolveResult"]["status"];
      hotelId: string | null;
      requestId: string;
    } | null> = Array.from({ length: uniqueSourceHotelIds.length }, () => null);
    const sourceByCanonicalHotelId = new Map<string, string>();

    for (let start = 0; start < uniqueSourceHotelIds.length; start += 100) {
      const chunk = uniqueSourceHotelIds.slice(start, start + 100);
      const response: unknown = await this.resolve(provider, chunk, opts);
      if (!isRecord(response)) {
        throw invalidReconcileResponse("Package source resolution returned an invalid response");
      }
      if (response.billing !== null) {
        throw invalidReconcileResponse("Package source resolution returned non-null billing");
      }
      const requestId = requireRequestId(response.request_id, "package source resolution");
      if (!Array.isArray(response.results)) {
        throw invalidReconcileResponse("Package source resolution results must be an array");
      }

      const resultsByInput = new Map<number, {
        status: S["PackageSourceResolveResult"]["status"];
        hotelId: string | null;
      }>();
      for (const result of response.results as unknown[]) {
        if (!isRecord(result) || !Number.isInteger(result.input)) {
          throw invalidReconcileResponse("Package source resolution returned a result with an invalid input index");
        }
        const input = result.input as number;
        if (input < 0 || input >= chunk.length) {
          throw invalidReconcileResponse("Package source resolution returned an unexpected input index");
        }
        if (resultsByInput.has(input)) {
          throw invalidReconcileResponse("Package source resolution returned a duplicate input index");
        }
        if (typeof result.status !== "string" || !["mapped", "unmapped", "ambiguous"].includes(result.status)) {
          throw invalidReconcileResponse("Package source resolution returned an invalid status");
        }

        let hotelId: string | null = null;
        if (result.status === "mapped") {
          if (
            typeof result.hotel_id !== "string"
            || !isCanonicalUuid(result.hotel_id)
            || result.hotel_id.toLowerCase() === NIL_UUID
          ) {
            throw invalidReconcileResponse("A mapped source result returned a malformed hotel UUID");
          }
          hotelId = result.hotel_id.toLowerCase();
        } else if (result.hotel_id !== null) {
          throw invalidReconcileResponse("An unmapped or ambiguous source result must include a null hotel ID");
        }
        resultsByInput.set(input, {
          status: result.status as S["PackageSourceResolveResult"]["status"],
          hotelId,
        });
      }
      if (resultsByInput.size !== chunk.length) {
        throw invalidReconcileResponse("Package source resolution omitted one or more input results");
      }

      for (let input = 0; input < chunk.length; input += 1) {
        const result = resultsByInput.get(input);
        if (!result) {
          throw invalidReconcileResponse("Package source resolution omitted one or more input results");
        }
        const sourceHotelId = chunk[input];
        if (result.hotelId !== null) {
          const priorSourceHotelId = sourceByCanonicalHotelId.get(result.hotelId);
          if (priorSourceHotelId !== undefined && priorSourceHotelId !== sourceHotelId) {
            throw invalidReconcileResponse("Different source hotel IDs resolved to the same canonical hotel UUID");
          }
          sourceByCanonicalHotelId.set(result.hotelId, sourceHotelId);
        }
        resolutionBySource[start + input] = { ...result, requestId };
      }
    }

    const uniqueHotelIds = Array.from(sourceByCanonicalHotelId.keys());

    const coverageByHotelId = new Map<string, { coverage: S["HotelCoverage"]; requestId: string }>();
    for (let start = 0; start < uniqueHotelIds.length; start += 100) {
      const chunk = uniqueHotelIds.slice(start, start + 100);
      const response = await this.coverage(chunk, opts);
      const expected = new Set(chunk);
      const resultsByHotelId = new Map<string, S["HotelCoverage"]>();
      for (const result of response.results) {
        if (typeof result.hotel_id !== "string" || !isCanonicalUuid(result.hotel_id)) {
          throw invalidReconcileResponse("Package coverage returned a malformed hotel UUID");
        }
        const hotelId = result.hotel_id.toLowerCase();
        if (!expected.has(hotelId)) {
          throw invalidReconcileResponse("Package coverage returned an unexpected hotel UUID");
        }
        if (resultsByHotelId.has(hotelId)) {
          throw invalidReconcileResponse("Package coverage returned a duplicate hotel UUID");
        }
        const providerCoverage = result.providers?.[provider];
        if (!providerCoverage || providerCoverage.status !== "mapped") {
          throw invalidReconcileResponse("Package coverage did not confirm the resolved provider mapping");
        }
        resultsByHotelId.set(hotelId, result);
      }
      if (resultsByHotelId.size !== chunk.length) {
        throw invalidReconcileResponse("Package coverage omitted one or more hotel results");
      }
      for (const hotelId of chunk) {
        const coverage = resultsByHotelId.get(hotelId);
        if (!coverage) {
          throw invalidReconcileResponse("Package coverage omitted one or more hotel results");
        }
        coverageByHotelId.set(hotelId, { coverage, requestId: response.request_id });
      }
    }

    return references.map((reference, rowIndex) => {
      const resolved = resolutionBySource[sourceIndexByRow[rowIndex]];
      if (!resolved) {
        throw invalidReconcileResponse("Package source resolution omitted one or more input results");
      }
      const coverageEntry = resolved.hotelId === null ? undefined : coverageByHotelId.get(resolved.hotelId);
      return {
        reference,
        source_hotel_id: sourceHotelIdsByRow[rowIndex],
        provider,
        status: resolved.status,
        hotel_id: resolved.hotelId,
        coverage: coverageEntry ? copyHotelCoverage(coverageEntry.coverage) : null,
        resolve_request_id: resolved.requestId,
        coverage_request_id: coverageEntry?.requestId ?? null,
      };
    });
  }

  /**
   * Resolve caller references to canonical hotel IDs, then check provider coverage.
   * References stay local. Direct UUID rows skip resolution, and coverage is free.
   */
  async reconcile(rows: readonly PackageReconcileRow[], opts?: RequestOptions): Promise<PackageReconcileResult[]> {
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 50_000) {
      throw new RangeError("packages.reconcile requires between 1 and 50,000 rows");
    }

    const references: string[] = [];
    const identifierRows: Array<{ rowIndex: number; identifier: S["HotelIdentifier"] }> = [];
    const hotelIdByRow: Array<string | null> = Array.from({ length: rows.length }, () => null);
    const resolutionByRow: Array<S["ResolveResult"] | null> = Array.from({ length: rows.length }, () => null);
    const resolveRequestIdByRow: Array<string | null> = Array.from({ length: rows.length }, () => null);

    // Snapshot references and identifier objects before the first await. Both the
    // resolve response and later coverage requests can be reordered independently.
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex] as PackageReconcileRow | null | undefined;
      if (!row || typeof row !== "object") {
        throw new TypeError(`packages.reconcile row ${rowIndex} must be an object`);
      }
      if (typeof row.reference !== "string" || row.reference.trim().length === 0) {
        throw new TypeError(`packages.reconcile row ${rowIndex} requires a nonempty reference`);
      }
      references.push(row.reference);

      const hasIdentifier = row.identifier !== undefined;
      const hasHotelId = row.hotel_id !== undefined;
      if (hasIdentifier === hasHotelId) {
        throw new TypeError(`packages.reconcile row ${rowIndex} must contain exactly one of identifier or hotel_id`);
      }
      if (hasIdentifier) {
        const identifier = row.identifier;
        if (!identifier || typeof identifier !== "object" || Array.isArray(identifier)) {
          throw new TypeError(`packages.reconcile row ${rowIndex} identifier must be an object`);
        }
        identifierRows.push({ rowIndex, identifier: { ...identifier } });
      } else {
        const hotelId = row.hotel_id;
        if (typeof hotelId !== "string" || !isCanonicalUuid(hotelId)) {
          throw new TypeError(`packages.reconcile row ${rowIndex} hotel_id must be a canonical UUID`);
        }
        hotelIdByRow[rowIndex] = hotelId.toLowerCase();
      }
    }

    if (identifierRows.length > 0) {
      const resolved = await this.vl.hotels.resolve(
        { identifiers: identifierRows.map(({ identifier }) => identifier) },
        opts,
      );
      if (!isRecord(resolved)) {
        throw invalidReconcileResponse("Hotel resolution returned an invalid response");
      }
      if (resolved.billing !== undefined && resolved.billing !== null) {
        throw invalidReconcileResponse("Hotel resolution returned non-null billing");
      }
      const resolveRequestId = requireRequestId(resolved.request_id, "hotel resolution");
      if (!Array.isArray(resolved.results)) {
        throw invalidReconcileResponse("Hotel resolution results must be an array");
      }

      const resultsByInput = new Map<number, S["ResolveResult"]>();
      for (const result of resolved.results as unknown[]) {
        if (!isRecord(result) || !Number.isInteger(result.input)) {
          throw invalidReconcileResponse("Hotel resolution returned a result with an invalid input index");
        }
        const input = result.input as number;
        if (input < 0 || input >= identifierRows.length) {
          throw invalidReconcileResponse("Hotel resolution returned an unexpected input index");
        }
        if (resultsByInput.has(input)) {
          throw invalidReconcileResponse("Hotel resolution returned a duplicate input index");
        }
        if (
          typeof result.status !== "string"
          || !["resolved", "known_unindexed", "unresolved", "unsupported"].includes(result.status)
        ) {
          throw invalidReconcileResponse("Hotel resolution returned an invalid status");
        }
        if (result.status === "resolved") {
          if (
            typeof result.match !== "string"
            || !["exact", "verified", "probable"].includes(result.match)
          ) {
            throw invalidReconcileResponse("Hotel resolution returned an invalid match state");
          }
          if (typeof result.hotel_id !== "string" || !isCanonicalUuid(result.hotel_id)) {
            throw invalidReconcileResponse("A resolved hotel result returned a malformed hotel UUID");
          }
        } else if (
          (result.match !== undefined && result.match !== null)
          || (result.hotel_id !== undefined && result.hotel_id !== null)
        ) {
          throw invalidReconcileResponse("Unresolved hotel result included match or hotel ID data");
        }
        resultsByInput.set(input, result as unknown as S["ResolveResult"]);
      }
      if (resultsByInput.size !== identifierRows.length) {
        throw invalidReconcileResponse("Hotel resolution omitted one or more input results");
      }

      for (let input = 0; input < identifierRows.length; input += 1) {
        const { rowIndex } = identifierRows[input];
        const resolution = resultsByInput.get(input);
        if (!resolution) {
          throw invalidReconcileResponse("Hotel resolution omitted one or more input results");
        }
        resolutionByRow[rowIndex] = resolution;
        resolveRequestIdByRow[rowIndex] = resolveRequestId;
        if (resolution.status !== "resolved" || (resolution.match !== "exact" && resolution.match !== "verified")) {
          continue;
        }
        if (typeof resolution.hotel_id !== "string" || !isCanonicalUuid(resolution.hotel_id)) {
          throw invalidReconcileResponse("An exact or verified resolution returned a malformed hotel UUID");
        }
        hotelIdByRow[rowIndex] = resolution.hotel_id.toLowerCase();
      }
    }

    // Keep chunk membership in caller row order across both direct and resolved IDs.
    const uniqueHotelIds: string[] = [];
    const seenHotelIds = new Set<string>();
    for (const hotelId of hotelIdByRow) {
      if (hotelId !== null && !seenHotelIds.has(hotelId)) {
        seenHotelIds.add(hotelId);
        uniqueHotelIds.push(hotelId);
      }
    }

    const coverageByHotelId = new Map<string, { coverage: S["HotelCoverage"]; requestId: string }>();
    for (let start = 0; start < uniqueHotelIds.length; start += 100) {
      const chunk = uniqueHotelIds.slice(start, start + 100);
      const response = await this.coverage(chunk, opts);
      const requestId = response.request_id;

      const expected = new Set(chunk);
      const resultsByHotelId = new Map<string, S["HotelCoverage"]>();
      for (const result of response.results) {
        if (typeof result.hotel_id !== "string" || !isCanonicalUuid(result.hotel_id)) {
          throw invalidReconcileResponse("Package coverage returned a malformed hotel UUID");
        }
        const hotelId = result.hotel_id.toLowerCase();
        if (!expected.has(hotelId)) {
          throw invalidReconcileResponse("Package coverage returned an unexpected hotel UUID");
        }
        if (resultsByHotelId.has(hotelId)) {
          throw invalidReconcileResponse("Package coverage returned a duplicate hotel UUID");
        }
        resultsByHotelId.set(hotelId, result);
      }
      if (resultsByHotelId.size !== chunk.length) {
        throw invalidReconcileResponse("Package coverage omitted one or more hotel results");
      }
      for (const hotelId of chunk) {
        const coverage = resultsByHotelId.get(hotelId);
        if (!coverage) {
          throw invalidReconcileResponse("Package coverage omitted one or more hotel results");
        }
        coverageByHotelId.set(hotelId, { coverage, requestId });
      }
    }

    return references.map((reference, rowIndex) => {
      const hotelId = hotelIdByRow[rowIndex];
      const coverageEntry = hotelId === null ? undefined : coverageByHotelId.get(hotelId);
      return {
        reference,
        resolution: resolutionByRow[rowIndex],
        coverage: coverageEntry ? copyHotelCoverage(coverageEntry.coverage) : null,
        resolve_request_id: resolveRequestIdByRow[rowIndex],
        coverage_request_id: coverageEntry?.requestId ?? null,
      };
    });
  }

  /** `POST /v2/packages/validate` — validates eligibility without contacting a supplier. */
  validate(body: S["Trip"], opts?: RequestOptions): Promise<S["Validation"]> {
    return this.vl._unwrap(
      this.vl.raw.POST("/v2/packages/validate", { body, ...opts }) as Promise<FetchResult<S["Validation"]>>,
    );
  }

  /**
   * `POST /v2/packages/quotes` — observes flight-and-hotel package offers. The required
   * `Idempotency-Key` is generated when omitted. Supply and persist `idempotencyKey` when a
   * retry must survive a process restart. Results are observations and cannot be booked.
   */
  quotes(body: S["Trip"], opts?: IdempotentRequestOptions): Promise<S["QuoteResponse"]> {
    return this.vl._unwrap(
      this.vl.raw.POST("/v2/packages/quotes", {
        body,
        params: this.vl._idemParams(opts),
        signal: opts?.signal,
        headers: opts?.headers,
      }),
    );
  }

  /**
   * Return the next On the Beach page only for a matching, incomplete hotel search.
   * This is a synchronous response check and never sends a request.
   */
  nextPage(trip: S["Trip"], quote: S["QuoteResponse"]): number | null {
    if (!isRecord(trip) || !isRecord(quote)) return null;
    if (trip.provider !== "onthebeach" || trip.max_hotels !== 1 || trip.hotel_ids != null) return null;

    const hasHotelId = trip.hotel_id !== undefined && trip.hotel_id !== null;
    const hasSourceHotelId = trip.source_hotel_id !== undefined && trip.source_hotel_id !== null;
    if (hasHotelId === hasSourceHotelId) return null;
    const hotelReference = hasHotelId ? trip.hotel_id : trip.source_hotel_id;
    if (typeof hotelReference !== "string" || hotelReference.trim().length === 0) return null;

    const clientReference = trip.client_reference ?? null;
    if (
      (clientReference !== null && (typeof clientReference !== "string" || clientReference.trim().length === 0))
      || quote.client_reference !== clientReference
    ) return null;

    const requestedPage = trip.page === undefined ? 1 : trip.page;
    if (typeof requestedPage !== "number" || !Number.isSafeInteger(requestedPage) || requestedPage < 1 || requestedPage > 1000) return null;
    if (
      quote.status !== "unknown"
      || quote.reason !== "hotel_search_incomplete"
      || quote.complete !== false
      || quote.truncated !== false
      || quote.billing !== null
      || quote.retry_after_s !== null
      || (quote.hotel_results !== undefined && quote.hotel_results !== null)
      || !Array.isArray(quote.offers)
      || quote.offers.length !== 0
      || !isRecord(quote.coverage)
    ) return null;

    const pages = quote.coverage.pages;
    const pagesRemaining = quote.coverage.pages_remaining;
    if (
      !Array.isArray(pages)
      || pages.length < 1
      || pages.length > 4
      || typeof pagesRemaining !== "number"
      || !Number.isSafeInteger(pagesRemaining)
      || pagesRemaining <= 0
    ) return null;
    for (let index = 0; index < pages.length; index++) {
      const page = pages[index];
      if (typeof page !== "number" || !Number.isSafeInteger(page) || page !== requestedPage + index) return null;
    }

    const nextPage = requestedPage + pages.length;
    return Number.isSafeInteger(nextPage) && nextPage <= 1000 ? nextPage : null;
  }
}
