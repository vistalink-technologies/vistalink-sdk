"""Request building shared by the sync and async clients."""
from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Literal, Mapping, TypeVar
from urllib.parse import urljoin, urlsplit

import httpx
from pydantic import BaseModel

from . import models as m
from ._errors import VistaLinkError

__version__ = "2.13.4"
DEFAULT_BASE_URL = "https://api.vistalink.com"
JOB_TERMINAL = frozenset({"succeeded", "failed", "canceled"})
#: Booking states that never change again.
BOOKING_FINAL = frozenset({"confirmed", "failed", "expired", "canceled"})
#: Quote states that never change again.
QUOTE_FINAL = frozenset({"accepted", "completed", "no_response", "declined", "cancelled", "failed"})
#: Where ``quotes.wait`` stops by default: the first offer, or the quote closing without one.
QUOTE_STOP_DEFAULT = ("offer_received", "accepted", "completed", "no_response", "declined", "cancelled", "failed")
BOOKING_STOP_DEFAULT = (
    "requires_payment",
    "requires_user_action",
    "confirmed",
    "confirmation_pending",
    "failed",
    "expired",
    "canceled",
)
#: ``payment.mode`` on ``POST /v2/bookings``. The guest always pays the property.
PAYMENT_MODES = ("checkout", "handoff", "external")


@dataclass(frozen=True)
class BookingNextStep:
    """What the caller does next with a booking.

    - ``checkout``: ``requires_payment`` → send the guest to ``payment.checkout_url``.
    - ``handoff``: ``requires_user_action`` → the hosted guest session at ``handoff.url``.
    - ``external``: ``requires_user_action`` → the engine's own prefilled page at ``handoff.url``.
    - ``wait``: ``queued | processing | confirmation_pending``; poll or listen for ``booking.updated``.
    - ``done``: ``confirmed | failed | expired | canceled`` (see ``failure.reason``).
    """

    action: Literal["checkout", "handoff", "external", "wait", "done"]
    url: str | None = None
    expires_at: Any = None


def booking_next_step(booking: m.Booking) -> BookingNextStep:
    pay = booking.payment
    if booking.status == "requires_payment" and pay and pay.checkout_url:
        return BookingNextStep("checkout", pay.checkout_url, pay.expires_at)
    if booking.status == "requires_user_action" and booking.handoff and booking.handoff.url:
        action = "external" if pay and pay.mode == "external" else "handoff"
        return BookingNextStep(action, booking.handoff.url, booking.handoff.expires_at)
    return BookingNextStep("done" if booking.status in BOOKING_FINAL else "wait")


def parse_ndjson(text: str) -> list[dict[str, Any]]:
    """Split an NDJSON document (a ``rates.batch`` result) into rows."""
    return [json.loads(line) for line in text.splitlines() if line.strip()]

T = TypeVar("T", bound=BaseModel)
Body = BaseModel | Mapping[str, Any]


def dump(body: Body | None) -> Any:
    if body is None:
        return None
    if isinstance(body, BaseModel):
        return body.model_dump(mode="json", by_alias=True, exclude_unset=True)
    return dict(body)


def clean_query(query: Mapping[str, Any] | None) -> dict[str, Any] | None:
    if not query:
        return None
    out: dict[str, Any] = {}
    for k, v in query.items():
        if v is None:
            continue
        if isinstance(v, (list, tuple)):
            v = ",".join(str(x) for x in v)
        elif isinstance(v, bool):
            v = "true" if v else "false"
        out[k] = v
    return out


@dataclass
class Spec:
    """One API call: how to send it and how to parse each 2xx status."""

    method: str
    path: str
    parse: Mapping[int, Callable[[Any], Any]]
    json: Any = None
    params: dict[str, Any] | None = None
    idempotency_key: str | None = None
    headers: dict[str, str] = field(default_factory=dict)
    #: Return the body as text (NDJSON) instead of parsing JSON.
    raw: bool = False
    #: ``path`` is an absolute URL fetched without the API key (signed result links).
    anonymous: bool = False
    #: Whether the client may retry this call automatically.
    auto_retry: bool = True

    @property
    def repeatable(self) -> bool:
        return self.method in ("GET", "DELETE") or self.idempotency_key is not None


def model(cls: type[T]) -> Callable[[Any], T]:
    return cls.model_validate


def new_idempotency_key() -> str:
    return str(uuid.uuid4())


def is_job(value: Any) -> bool:
    return isinstance(value, m.Job)


def parse_response(spec: Spec, response: httpx.Response) -> Any:
    try:
        body = response.json() if response.content else None
    except ValueError:
        body = response.text
    if not response.is_success:
        if spec.anonymous:
            raise VistaLinkError("upstream_error", f"Downloading result_url failed (HTTP {response.status_code})",
                                 status=response.status_code)
        raise VistaLinkError.from_response(response.status_code, body, response.headers)
    if spec.raw:
        return response.text
    if response.status_code == 204:
        return None  # no body (e.g. a DELETE answered 204)
    parser = spec.parse.get(response.status_code)
    if parser is None:
        parser = next(iter(spec.parse.values()))
    if body is None:
        raise VistaLinkError("invalid_response", f"Empty response body (HTTP {response.status_code})",
                             status=response.status_code, request_id=response.headers.get("x-request-id"))
    return parser(body)


def job_failure(job: m.Job) -> VistaLinkError:
    err = job.error
    return VistaLinkError(
        "job_canceled" if job.status == "canceled" else "job_failed",
        (err.message if err else None) or f"Job {job.job_id} {job.status}",
        request_id=job.request_id,
        details={"job_id": job.job_id, "kind": job.kind, "error": err.model_dump() if err else None},
    )


# ---------------------------------------------------------------------------
# Specs, one per operation
# ---------------------------------------------------------------------------

def _idem(key: str | None) -> str:
    return key or new_idempotency_key()


def resolve(body: Body) -> Spec:
    return Spec("POST", "/v2/hotels/resolve", {200: model(m.ResolveResponse)}, json=dump(body))


def hotel(hotel_id: str, query: Mapping[str, Any] | None) -> Spec:
    return Spec("GET", f"/v2/hotels/{hotel_id}", {200: model(m.HotelDetailResponse)}, params=clean_query(query))


def search(body: Body) -> Spec:
    return Spec("POST", "/v2/search", {200: model(m.SearchResponse)}, json=dump(body))


def package_availability() -> Spec:
    return Spec("GET", "/v2/packages/availability", {200: model(m.PackageAvailability)})


def package_providers() -> Spec:
    return Spec("GET", "/v2/packages/providers", {200: model(m.Catalogue)})


def _package_source_response(body: Any) -> m.PackageSourceResolveResponse:
    # A coerced boolean or string input index could join a different hotel.
    return m.PackageSourceResolveResponse.model_validate(body, strict=True)


def package_resolve(provider: str, source_hotel_ids: list[str]) -> Spec:
    return Spec("POST", "/v2/packages/resolve", {200: _package_source_response},
                json={"provider": provider, "source_hotel_ids": source_hotel_ids}, auto_retry=False)


def _package_coverage_response(body: Any) -> m.CoverageResponse:
    # OpenAPI does not carry Pydantic's StrictInt semantics for batch_group.
    # Coverage responses are JSON-native, so strict validation preserves the
    # field's integer contract without edits to generated models.
    return m.CoverageResponse.model_validate(body, strict=True)


def package_coverage(hotel_ids: list[str]) -> Spec:
    return Spec("POST", "/v2/packages/coverage", {200: _package_coverage_response},
                json={"hotel_ids": hotel_ids})


def package_validate(body: Body) -> Spec:
    return Spec("POST", "/v2/packages/validate", {200: model(m.Validation)}, json=dump(body))


def _otb_quote(body: Any) -> m.QuoteResponse:
    # Preserve wire types before Pydantic can turn true or "1" into a page number.
    if isinstance(body, dict) and body.get("reason") == "hotel_search_incomplete":
        return m.QuoteResponse.model_validate(body, strict=True)
    return m.QuoteResponse.model_validate(body)


def package_quotes(body: Body, idempotency_key: str | None) -> Spec:
    payload = dump(body)
    beach = payload.get("provider") == "onthebeach"
    return Spec("POST", "/v2/packages/quotes", {200: _otb_quote if beach else model(m.QuoteResponse)},
                json=payload, idempotency_key=_idem(idempotency_key),
                auto_retry=not beach and payload.get("hotel_ids") is None)


def package_next_page(body: Body, quote: m.QuoteResponse) -> int | None:
    trip = dump(body)
    page = trip.get("page", 1)
    reference = trip.get("client_reference")
    ids = [trip.get(k) for k in ("hotel_id", "source_hotel_id") if trip.get(k) is not None]
    if (
        trip.get("provider") != "onthebeach"
        or type(trip.get("max_hotels")) is not int or trip["max_hotels"] != 1
        or trip.get("hotel_ids") is not None
        or len(ids) != 1 or not isinstance(ids[0], str) or not ids[0].strip()
        or type(page) is not int or not 1 <= page < 1000
        or (reference is not None and (not isinstance(reference, str) or not reference.strip()))
        or reference != quote.client_reference
        or quote.status != "unknown" or quote.reason != "hotel_search_incomplete"
        or quote.complete is not False or quote.truncated is not False
        or quote.billing is not None or quote.retry_after_s is not None
        or quote.hotel_results is not None or quote.offers != []
        or quote.coverage is None
    ):
        return None
    pages, remaining = quote.coverage.pages, quote.coverage.pages_remaining
    if (
        type(remaining) is not int or not 0 < remaining <= 2**53 - 1
        or not pages or len(pages) > 4
        or any(type(n) is not int or n != page + i for i, n in enumerate(pages))
        or pages[-1] >= 1000
    ):
        return None
    return pages[-1] + 1


def rates(body: Body, idempotency_key: str | None) -> Spec:
    payload = dump(body)
    live = payload.get("freshness") == "live"
    return Spec("POST", "/v2/rates", {200: model(m.RatesResponse), 202: model(m.Job)}, json=payload,
                idempotency_key=_idem(idempotency_key) if live else None)


def rates_batch(body: Body, idempotency_key: str | None) -> Spec:
    return Spec("POST", "/v2/rates/batch", {202: model(m.Job)}, json=dump(body), idempotency_key=_idem(idempotency_key))


def reconcile(body: Body, idempotency_key: str | None) -> Spec:
    return Spec("POST", "/v2/rooms/reconcile", {200: model(m.ReconcileResult), 202: model(m.Job)}, json=dump(body),
                idempotency_key=_idem(idempotency_key))


def booking_create(body: Body, idempotency_key: str | None) -> Spec:
    return Spec("POST", "/v2/bookings", {202: model(m.Booking), 200: model(m.Booking)}, json=dump(body),
                idempotency_key=_idem(idempotency_key))


def booking_get(booking_id: str) -> Spec:
    return Spec("GET", f"/v2/bookings/{booking_id}", {200: model(m.Booking)})


def booking_cancel(booking_id: str) -> Spec:
    return Spec("POST", f"/v2/bookings/{booking_id}/cancel", {200: model(m.Booking)})


def quote_create(body: Body, idempotency_key: str | None) -> Spec:
    return Spec("POST", "/v2/quotes", {202: model(m.Quote), 200: model(m.Quote)}, json=dump(body),
                idempotency_key=_idem(idempotency_key))


def quote_get(quote_id: str) -> Spec:
    return Spec("GET", f"/v2/quotes/{quote_id}", {200: model(m.Quote)})


def quote_cancel(quote_id: str) -> Spec:
    return Spec("POST", f"/v2/quotes/{quote_id}/cancel", {200: model(m.Quote)})


def quote_accept(quote_id: str, offer_id: str, body: Body, idempotency_key: str | None) -> Spec:
    return Spec("POST", f"/v2/quotes/{quote_id}/offers/{offer_id}/accept", {200: model(m.Quote)}, json=dump(body),
                idempotency_key=_idem(idempotency_key))


def job_get(job_id: str) -> Spec:
    return Spec("GET", f"/v2/jobs/{job_id}", {200: model(m.Job)})


def job_list(query: Mapping[str, Any] | None) -> Spec:
    return Spec("GET", "/v2/jobs", {200: model(m.JobList)}, params=clean_query(query))


def job_result(job_id: str) -> Spec:
    return Spec("GET", f"/v2/jobs/{job_id}/result", {}, raw=True,
                headers={"Accept": "application/x-ndjson, application/json"})


def job_download(job: m.Job, base_url: str) -> Spec:
    """``result_url`` when it is a signed link elsewhere, else ``GET /v2/jobs/{id}/result``."""
    url = job.result_url
    if not url:
        return job_result(job.job_id)
    resolved = urljoin(base_url.rstrip("/") + "/", url)
    if _origin(resolved) == _origin(base_url):
        return job_result(job.job_id)
    return Spec("GET", resolved, {}, raw=True, anonymous=True,
                headers={"Accept": "application/x-ndjson, application/json"})


def _origin(url: str) -> tuple[str, str | None, int | None]:
    parsed = urlsplit(url)
    scheme = parsed.scheme.lower()
    port = parsed.port
    if port is None:
        port = {"http": 80, "https": 443}.get(scheme)
    return scheme, parsed.hostname, port


def job_cancel(job_id: str) -> Spec:
    return Spec("POST", f"/v2/jobs/{job_id}/cancel", {200: model(m.Job)})


def webhook_create(body: Body) -> Spec:
    return Spec("POST", "/v2/webhooks", {201: model(m.WebhookCreated), 200: model(m.WebhookCreated)}, json=dump(body))


def webhook_list() -> Spec:
    return Spec("GET", "/v2/webhooks", {200: model(m.WebhookList)})


def webhook_delete(webhook_id: str) -> Spec:
    return Spec("DELETE", f"/v2/webhooks/{webhook_id}", {204: lambda _: None})


def webhook_deliveries(webhook_id: str, query: Mapping[str, Any] | None) -> Spec:
    return Spec("GET", f"/v2/webhooks/{webhook_id}/deliveries", {200: model(m.WebhookDeliveryList)},
                params=clean_query(query))


def chat(body: Body) -> Spec:
    return Spec("POST", "/v2/chat", {200: model(m.ChatResponse)}, json=dump(body))


def amenities() -> Spec:
    return Spec("GET", "/v2/amenities", {200: model(m.AmenityList)})


def engines() -> Spec:
    return Spec("GET", "/v2/engines", {200: model(m.EngineList)})


def health() -> Spec:
    return Spec("GET", "/v2/health", {200: model(m.Health)})


def openapi() -> Spec:
    return Spec("GET", "/v2/openapi.json", {200: dict})


def default_headers(api_key: str | None, extra: Mapping[str, str] | None) -> dict[str, str]:
    headers = {"Accept": "application/json", "User-Agent": f"vistalink-python/{__version__}",
               "X-VistaLink-Client": f"vistalink-python/{__version__}"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    headers.update(extra or {})
    return headers


def request_headers(spec: Spec) -> dict[str, str]:
    h = dict(spec.headers)
    if spec.idempotency_key:
        h["Idempotency-Key"] = spec.idempotency_key
    return h
