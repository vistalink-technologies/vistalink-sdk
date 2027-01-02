"""Generated from _client.py by scripts/make_async.py; do not edit by hand."""
from __future__ import annotations

import asyncio
import time
from typing import Any, AsyncIterator, Awaitable, Callable, Iterable, Mapping, Sequence

import httpx

from . import _base as b
from . import _reconcile
from . import models as m
from . import webhooks as _webhooks
from ._errors import VistaLinkError
from ._retry import RETRY_STATUSES, RetryConfig, backoff_delay, parse_retry_after, should_retry_response


class AsyncVistaLink:
    """Asynchronous VistaLink API v2 client (same surface as :class:`VistaLink`, awaitable).

    >>> async with AsyncVistaLink(api_key=os.environ["VISTALINK_API_KEY"]) as vl:
    ...     (await vl.search.run({"query": "rooftop near the Pantheon"})).hotels
    """

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str = b.DEFAULT_BASE_URL,
        max_retries: int = 3,
        timeout: float | None = None,
        headers: Mapping[str, str] | None = None,
        http_client: httpx.AsyncClient | None = None,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.openapi_url = f"{self.base_url}/v2/openapi.json"
        self._retry = RetryConfig(max_retries=max_retries)
        self._sleep = sleep
        self._explicit_timeout = timeout
        self._owns_client = http_client is None
        self._http = http_client or httpx.AsyncClient(timeout=60.0 if timeout is None else timeout)
        self._headers = b.default_headers(api_key, headers)
        self.hotels = Hotels(self)
        self.search = Search(self)
        self.rates = Rates(self)
        self.rooms = Rooms(self)
        self.bookings = Bookings(self)
        self.quotes = Quotes(self)
        self.jobs = Jobs(self)
        self.webhooks = Webhooks(self)
        self.chat = Chat(self)
        self.catalog = Catalog(self)
        self.packages = Packages(self)

    async def aclose(self) -> None:
        if self._owns_client:
            await self._http.aclose()

    async def __aenter__(self) -> "AsyncVistaLink":
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()

    async def _send(self, spec: b.Spec) -> Any:
        headers = {**self._headers, **b.request_headers(spec)}
        if spec.anonymous:
            headers.pop("Authorization", None)
        url = spec.path if spec.anonymous else self.base_url + spec.path
        timeout = self._explicit_timeout
        if timeout is None and self._owns_client and spec.method == "POST" and spec.path == "/v2/packages/quotes":
            timeout = 150.0
        request_options = {"timeout": timeout} if timeout is not None else {}
        attempts = self._retry.max_retries + 1 if spec.auto_retry else 1
        for attempt in range(attempts):
            last = attempt >= attempts - 1
            try:
                response = await self._http.request(spec.method, url, json=spec.json, params=spec.params, headers=headers, **request_options)
            except httpx.TimeoutException as exc:
                if spec.repeatable and not last:
                    await self._sleep(backoff_delay(attempt, self._retry, None))
                    continue
                raise VistaLinkError("timeout", f"Request timed out: {exc}") from exc
            except httpx.TransportError as exc:
                if spec.repeatable and not last:
                    await self._sleep(backoff_delay(attempt, self._retry, None))
                    continue
                raise VistaLinkError("network_error", f"Network error: {exc}") from exc
            if should_retry_response(response.status_code, response.content) and not last:
                await self._sleep(backoff_delay(attempt, self._retry, parse_retry_after(response.headers.get("retry-after"))))
                continue
            return b.parse_response(spec, response)
        raise AssertionError("unreachable")

    async def _stream(self, spec: b.Spec) -> AsyncIterator[bytes]:
        """Stream response bytes, retrying only before any bytes have escaped."""
        url = spec.path if spec.anonymous else self.base_url + spec.path
        if spec.anonymous:
            url = str(httpx.URL(url).copy_with(username="", password=""))
        headers = dict(spec.headers) if spec.anonymous else {**self._headers, **spec.headers}
        for attempt in range(self._retry.max_retries + 1):
            last = attempt >= self._retry.max_retries
            response: httpx.Response | None = None
            try:
                if spec.anonymous:
                    # A manually built request avoids the SDK and httpx client's default
                    # headers/cookies. Redirects are followed manually so the client's
                    # cookie jar cannot add credentials to a signed storage URL.
                    request = httpx.Request(spec.method, url, headers=headers)
                    response = await self._http.send(request, stream=True, follow_redirects=False, auth=httpx.Auth())
                    redirects = 0
                    while response.status_code in (301, 302, 303, 307, 308):
                        location = response.headers.get("location")
                        if not location:
                            break
                        if redirects >= 20:
                            status = response.status_code
                            await response.aclose()
                            response = None
                            raise VistaLinkError("upstream_error", "Downloading result_url exceeded the redirect limit",
                                                 status=status)
                        next_url = response.url.join(location).copy_with(username="", password="")
                        await response.aclose()
                        request = httpx.Request(spec.method, str(next_url), headers=headers)
                        response = await self._http.send(request, stream=True, follow_redirects=False, auth=httpx.Auth())
                        redirects += 1
                else:
                    request = self._http.build_request(spec.method, url, headers=headers)
                    response = await self._http.send(request, stream=True, follow_redirects=False)
                if response.status_code in RETRY_STATUSES and not last:
                    await response.aread()
                    if should_retry_response(response.status_code, response.content):
                        delay = backoff_delay(attempt, self._retry, parse_retry_after(response.headers.get("retry-after")))
                        await response.aclose()
                        response = None
                        await self._sleep(delay)
                        continue
                if not response.is_success:
                    if spec.anonymous:
                        raise VistaLinkError(
                            "upstream_error",
                            f"Downloading result_url failed (HTTP {response.status_code})",
                            status=response.status_code,
                        )
                    await response.aread()
                    b.parse_response(spec, response)
                    raise AssertionError("error response unexpectedly parsed")

                emitted = False
                try:
                    async for chunk in response.aiter_bytes():
                        if chunk:
                            emitted = True
                            yield chunk
                    return
                except httpx.TimeoutException as exc:
                    if not emitted and not last:
                        delay = backoff_delay(attempt, self._retry, None)
                        await response.aclose()
                        response = None
                        await self._sleep(delay)
                        continue
                    raise VistaLinkError("timeout", f"Request timed out: {exc}") from exc
                except httpx.TransportError as exc:
                    if not emitted and not last:
                        delay = backoff_delay(attempt, self._retry, None)
                        await response.aclose()
                        response = None
                        await self._sleep(delay)
                        continue
                    raise VistaLinkError("network_error", f"Network error: {exc}") from exc
            except httpx.TimeoutException as exc:
                if last:
                    raise VistaLinkError("timeout", f"Request timed out: {exc}") from exc
                await self._sleep(backoff_delay(attempt, self._retry, None))
            except httpx.TransportError as exc:
                if last:
                    raise VistaLinkError("network_error", f"Network error: {exc}") from exc
                await self._sleep(backoff_delay(attempt, self._retry, None))
            finally:
                if response is not None:
                    await response.aclose()
        raise AssertionError("unreachable")

    async def _poll(self, get: Callable[[], Awaitable[Any]], done: Callable[[Any], bool], *, timeout: float, interval: float,
              max_interval: float, on_poll: Callable[[Any], None] | None, what: str) -> Any:
        deadline = time.monotonic() + timeout
        while True:
            value = await get()
            if on_poll:
                on_poll(value)
            if done(value):
                return value
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise VistaLinkError("timeout", f"Timed out after {timeout:g}s waiting for {what}")
            await self._sleep(min(interval, remaining))
            interval = min(max_interval, interval * 1.5)


class _Resource:
    def __init__(self, client: AsyncVistaLink) -> None:
        self._c = client


class Hotels(_Resource):
    async def resolve(self, body: b.Body) -> m.ResolveResponse:
        """``POST /v2/hotels/resolve`` (free)."""
        return await self._c._send(b.resolve(body))

    async def get(self, hotel_id: str, **query: Any) -> m.HotelDetailResponse:
        """``GET /v2/hotels/{hotel_id}``; keyword args are query params (``sections``, ``check_in``, ``search_id`` …)."""
        return await self._c._send(b.hotel(hotel_id, query))


class Search(_Resource):
    async def run(self, body: b.Body) -> m.SearchResponse:
        return await self._c._send(b.search(body))

    async def answer(self, search_id: str, answers: Iterable[Mapping[str, Any]]) -> m.SearchResponse:
        return await self.run({"search_id": search_id, "answers": list(answers)})

    async def pages(self, body: b.Body, *, max_pages: int | None = None) -> AsyncIterator[m.SearchResponse]:
        payload = b.dump(body)
        page = await self.run(payload)
        n = 1
        yield page
        while page.next_cursor and (max_pages is None or n < max_pages):
            page = await self.run({**payload, "search_id": page.search_id or payload.get("search_id"), "cursor": page.next_cursor})
            n += 1
            yield page


class Packages(_Resource):
    """Package shopping preview. Access is controlled by the API key and server."""

    async def availability(self) -> m.PackageAvailability:
        """List released airport pairs without requesting prices."""
        return await self._c._send(b.package_availability())

    async def providers(self) -> m.Catalogue:
        """List provider input rules and this key's access."""
        return await self._c._send(b.package_providers())

    async def resolve(self, provider: str, source_hotel_ids: list[str]) -> m.PackageSourceResolveResponse:
        """Look up one to 100 exact supplier IDs without shopping. Requires provider access."""
        return await self._c._send(b.package_resolve(provider, source_hotel_ids))

    async def coverage(self, hotel_ids: list[str]) -> m.CoverageResponse:
        """Check reviewed package mappings for one to 100 canonical hotel IDs."""
        return await self._c._send(b.package_coverage(hotel_ids))

    async def reconcile(self, rows: Sequence[_reconcile.InventoryRow]) -> list[_reconcile.ReconciledHotel]:
        """Resolve local inventory, then check exact and verified matches without quoting."""
        references, identifiers = _reconcile.inputs(rows)
        resolved = await self._c.hotels.resolve({"identifiers": identifiers}) if identifiers else None
        joined = _reconcile.Reconciliation(references, resolved)
        for start in range(0, len(joined.ids), 100):
            batch = joined.ids[start:start + 100]
            response = await self.coverage(batch)
            joined.add(batch, response)
        return joined.results()

    async def reconcile_sources(self, provider: str,
        rows: Sequence[_reconcile.PackageSourceInventoryRow],
    ) -> list[_reconcile.PackageSourceInventoryResult]:
        """Resolve supplier inventory against current coverage without requesting prices."""
        joined = _reconcile.SourceInventory(provider, rows)
        for start in range(0, len(joined.sources), 100):
            batch = joined.sources[start:start + 100]
            resolved = await self.resolve(provider, batch)
            joined.resolve(batch, resolved)
        ids = list(joined.owners)
        for start in range(0, len(ids), 100):
            batch = ids[start:start + 100]
            response = await self.coverage(batch)
            joined.cover(batch, response)
        return joined.results()

    async def validate(self, body: b.Body) -> m.Validation:
        """Validate eligibility and maximum charge without contacting a supplier."""
        return await self._c._send(b.package_validate(body))

    @staticmethod
    def next_page(trip: b.Body, quote: m.QuoteResponse) -> int | None:
        """Suggest the next On the Beach page for this exact request and response without I/O."""
        return b.package_next_page(trip, quote)

    async def quotes(self, body: b.Body, *, idempotency_key: str | None = None) -> m.QuoteResponse:
        """Observe package offers. Supply and persist a key to resume after a process restart."""
        return await self._c._send(b.package_quotes(body, idempotency_key))


class Rates(_Resource):
    async def get(self, body: b.Body, *, idempotency_key: str | None = None) -> m.RatesResponse | m.Job:
        """``POST /v2/rates`` as sent: cached → RatesResponse (200), live → Job (202)."""
        return await self._c._send(b.rates(body, idempotency_key))

    async def cached(self, body: b.Body) -> m.RatesResponse:
        r = await self.get({**b.dump(body), "freshness": "cached"})
        if isinstance(r, m.Job):
            raise VistaLinkError("invalid_response", "Expected cached rates, got a job", status=202)
        return r

    async def live(self, body: b.Body, *, idempotency_key: str | None = None) -> m.Job:
        r = await self.get({**b.dump(body), "freshness": "live"}, idempotency_key=idempotency_key)
        if not isinstance(r, m.Job):
            raise VistaLinkError("invalid_response", "Expected a job for live rates", status=200)
        return r

    async def batch(self, body: b.Body, *, idempotency_key: str | None = None) -> m.Job:
        return await self._c._send(b.rates_batch(body, idempotency_key))


class Rooms(_Resource):
    async def reconcile(self, body: b.Body, *, idempotency_key: str | None = None) -> m.ReconcileResult | m.Job:
        return await self._c._send(b.reconcile(body, idempotency_key))


class Bookings(_Resource):
    async def create(self, body: b.Body, *, idempotency_key: str | None = None) -> m.Booking:
        """``POST /v2/bookings``; an Idempotency-Key is generated when not given.

        ``payment.mode`` is ``checkout`` (hosted checkout link), ``handoff`` (hosted guest session)
        or ``external`` (the engine's own prefilled page). ``booking_next_step()`` says what to show.
        """
        return await self._c._send(b.booking_create(body, idempotency_key))

    async def get(self, booking_id: str) -> m.Booking:
        return await self._c._send(b.booking_get(booking_id))

    async def cancel(self, booking_id: str) -> m.Booking:
        """Moves the booking to ``canceled`` (409 ``conflict`` once the engine submit has run)."""
        return await self._c._send(b.booking_cancel(booking_id))

    async def wait(self, booking_id: str, *, until: Iterable[str] = b.BOOKING_STOP_DEFAULT, timeout: float = 600,
             interval: float = 2.0, max_interval: float = 15.0,
             on_poll: Callable[[m.Booking], None] | None = None) -> m.Booking:
        stop = set(until)
        return await self._c._poll(lambda: self.get(booking_id), lambda x: x.status in stop, timeout=timeout,
                             interval=interval, max_interval=max_interval, on_poll=on_poll, what=f"booking {booking_id}")


class Quotes(_Resource):
    async def create(self, body: b.Body, *, idempotency_key: str | None = None) -> m.Quote:
        """``POST /v2/quotes``: VistaLink emails the hotel for a direct price, on behalf of a guest it
        does not name. An Idempotency-Key is generated when not given. Returns the open quote for the
        same hotel and stay instead of sending a second email. $0.25 per quote the hotel answers with
        a price; test keys get a simulated hotel (``sandbox_outcome``)."""
        return await self._c._send(b.quote_create(body, idempotency_key))

    async def get(self, quote_id: str) -> m.Quote:
        return await self._c._send(b.quote_get(quote_id))

    async def cancel(self, quote_id: str) -> m.Quote:
        """Stops further emails to the hotel. Free; cancelled after a priced offer keeps the charge."""
        return await self._c._send(b.quote_cancel(quote_id))

    async def accept(self, quote_id: str, offer_id: str, body: b.Body, *, idempotency_key: str | None = None) -> m.Quote:
        """Send the hotel ONE introduction email with the guest copied; it can't be taken back. Free.
        An Idempotency-Key is generated when not given, so a retry never introduces the guest twice."""
        return await self._c._send(b.quote_accept(quote_id, offer_id, body, idempotency_key))

    async def wait(self, quote_id: str, *, until: Iterable[str] = b.QUOTE_STOP_DEFAULT, timeout: float = 600,
             interval: float = 2.0, max_interval: float = 60.0,
             on_poll: Callable[[m.Quote], None] | None = None) -> m.Quote:
        """Poll until the quote has an offer or closes. Hotels usually reply within hours: raise
        ``timeout`` (or subscribe to ``quote.updated``) for live keys."""
        stop = set(until)
        return await self._c._poll(lambda: self.get(quote_id), lambda x: x.status in stop, timeout=timeout,
                             interval=interval, max_interval=max_interval, on_poll=on_poll, what=f"quote {quote_id}")


class Jobs(_Resource):
    async def get(self, job_id: str) -> m.Job:
        return await self._c._send(b.job_get(job_id))

    async def list(self, **query: Any) -> m.JobList:
        return await self._c._send(b.job_list(query))

    async def list_all(self, **query: Any) -> AsyncIterator[m.Job]:
        cursor = None
        while True:
            page = await self.list(**query, cursor=cursor)
            for job in page.jobs:
                yield job
            if not page.next_cursor:
                return
            cursor = page.next_cursor

    async def cancel(self, job_id: str) -> m.Job:
        return await self._c._send(b.job_cancel(job_id))

    async def result(self, job_id: str) -> str:
        """``GET /v2/jobs/{id}/result``: the raw NDJSON of a finished ``rates.batch`` job (free)."""
        return await self._c._send(b.job_result(job_id))

    async def result_stream(self, job_id: str) -> AsyncIterator[bytes]:
        """Stream the raw NDJSON bytes; close the iterator to stop downloading early."""
        stream = self._c._stream(b.job_result(job_id))
        try:
            async for chunk in stream:
                yield chunk
        finally:
            await stream.aclose()

    async def download(self, job: m.Job) -> str:
        """The NDJSON result: from a signed ``result_url`` (no API key sent), else ``GET /v2/jobs/{id}/result``."""
        return await self._c._send(b.job_download(job, self._c.base_url))

    async def download_stream(self, job: m.Job) -> AsyncIterator[bytes]:
        """Stream a job result as bytes; close the iterator to stop downloading early."""
        stream = self._c._stream(b.job_download(job, self._c.base_url))
        try:
            async for chunk in stream:
                yield chunk
        finally:
            await stream.aclose()

    async def wait_for_result(self, job_id: str, *, timeout: float = 600, interval: float = 2.0,
                        max_interval: float = 15.0, on_poll: Callable[[m.Job], None] | None = None) -> tuple[m.Job, str]:
        """``wait`` then ``download``: ``(job, ndjson)``. ``parse_ndjson()`` splits the lines."""
        job = await self.wait(job_id, timeout=timeout, interval=interval, max_interval=max_interval, on_poll=on_poll)
        return job, await self.download(job)

    async def wait(self, job_id: str, *, timeout: float = 600, interval: float = 2.0, max_interval: float = 15.0,
             on_poll: Callable[[m.Job], None] | None = None, raise_on_failure: bool = True) -> m.Job:
        """Poll until ``succeeded | failed | canceled``."""
        job = await self._c._poll(lambda: self.get(job_id), lambda j: j.status in b.JOB_TERMINAL, timeout=timeout,
                            interval=interval, max_interval=max_interval, on_poll=on_poll, what=f"job {job_id}")
        if raise_on_failure and job.status != "succeeded":
            raise b.job_failure(job)
        return job


class Webhooks(_Resource):
    async def create(self, body: b.Body) -> m.WebhookCreated:
        return await self._c._send(b.webhook_create(body))

    async def list(self) -> m.WebhookList:
        return await self._c._send(b.webhook_list())

    async def delete(self, webhook_id: str) -> None:
        """``DELETE /v2/webhooks/{id}`` (204, no body)."""
        await self._c._send(b.webhook_delete(webhook_id))

    async def deliveries(self, webhook_id: str, **query: Any) -> m.WebhookDeliveryList:
        return await self._c._send(b.webhook_deliveries(webhook_id, query))

    @staticmethod
    def verify(secret: str, headers: Mapping[str, Any] | str, raw_body: bytes | str, *,
               tolerance: int = _webhooks.DEFAULT_TOLERANCE_SECONDS, now: int | None = None) -> dict[str, Any]:
        return _webhooks.verify(secret, headers, raw_body, tolerance=tolerance, now=now)


class Chat(_Resource):
    async def send(self, body: b.Body) -> m.ChatResponse:
        return await self._c._send(b.chat(body))


class Catalog(_Resource):
    async def amenities(self) -> m.AmenityList:
        return await self._c._send(b.amenities())

    async def engines(self) -> m.EngineList:
        return await self._c._send(b.engines())

    async def health(self) -> m.Health:
        return await self._c._send(b.health())

    async def openapi(self) -> dict[str, Any]:
        """``GET /v2/openapi.json`` (public)."""
        return await self._c._send(b.openapi())
