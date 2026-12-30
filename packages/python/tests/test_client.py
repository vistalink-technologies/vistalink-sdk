import json

import httpx
import pytest

from conftest import booking, job
import respx
from vistalink import VistaLink, VistaLinkError, booking_next_step, models, parse_ndjson
from vistalink import models as m


def body(call):
    return json.loads(call.request.content) if call.request.content else None


def test_auth_header_and_typed_response(vl):
    route = vl.router.post("/v2/hotels/resolve").respond(200, json={
        "request_id": "req_1", "billing": None,
        "results": [{"input": 0, "status": "resolved", "hotel_id": "h1", "match": "exact", "basis": "booking_slug"}]})
    r = vl.hotels.resolve({"identifiers": [{"booking_url": "https://www.booking.com/hotel/it/umilta-36.html"}]})
    assert isinstance(r, models.ResolveResponse)
    assert r.results[0].hotel_id == "h1"
    req = route.calls.last.request
    assert req.headers["authorization"] == "Bearer vl_test_abc"
    assert req.headers["x-vistalink-client"].startswith("vistalink-python/")


def test_packages_distinguish_public_and_key_batch_access(vl):
    route = {"provider": "tui_uk", "routes": ["LGW-TFS"]}
    vl.router.get("/v2/packages/availability").respond(200, json={
        "request_id": "r1", "billing": None,
        "providers": [dict(route, batch_enabled=True), {"provider": "easyjet", "routes": ["LTN-BCN"]}],
    })
    vl.router.get("/v2/packages/providers").respond(200, json={
        "request_id": "r2", "billing": None,
        "providers": [dict(route, access="validation_only", batch_enabled=False, origins=["LGW"],
                           destinations=["TFS"], market="GB", currency="GBP", rooms=1, adults=2,
                           children=0, unit_price=None, page_size=None, max_hotels=30,
                           nights_by_destination={"TFS": [7]})],
    })
    public = vl.packages.availability().providers
    assert [entry.batch_enabled for entry in public] == [True, False]
    assert vl.packages.providers().providers[0].batch_enabled is False


def test_packages_preview_routes_and_required_idempotency(vl):
    hotel_id = "11111111-1111-4111-8111-111111111111"
    providers = vl.router.get("/v2/packages/providers").respond(200, json={
        "request_id": "r1", "billing": None, "providers": []})
    trip = {
        "provider": "easyjet", "origin": "LTN", "destination": "BCN", "departure_date": "2027-10-12",
        "nights": 7, "rooms": [{"adults": 2, "children_ages": []}], "currency": "GBP", "max_hotels": 1,
        "hotel_id": hotel_id,
    }
    assert vl.packages.providers().request_id == "r1"

    validation = vl.router.post("/v2/packages/validate").respond(200, json={
        "request_id": "r2", "billing": None, "query": trip, "access": "available",
        "availability_checked": False, "maximum_charge": None})
    assert vl.packages.validate(trip).availability_checked is False

    quotes = vl.router.post("/v2/packages/quotes").respond(200, json={
        "request_id": "r3", "billing": None, "truncated": False, "client_reference": None,
        "status": "unknown", "offers": [], "complete": False, "cached": None,
        "coverage": None, "reason": "provider_unavailable", "retry_after_s": None})
    response = vl.packages.quotes(trip, idempotency_key="saved-search-1")
    assert isinstance(response, models.QuoteResponse)
    assert response.status == "unknown"
    assert providers.calls.last.request.method == "GET"
    assert body(validation.calls.last) == trip
    assert body(quotes.calls.last) == trip
    assert quotes.calls.last.request.headers["idempotency-key"] == "saved-search-1"


def test_packages_coverage_posts_canonical_hotel_ids_and_parses_provider_statuses(vl):
    hotel_ids = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
    ]
    route = vl.router.post("/v2/packages/coverage").respond(200, json={
        "request_id": "req_coverage", "billing": None,
        "results": [
            {"hotel_id": hotel_ids[0], "providers": {"easyjet": {"status": "mapped"}, "tui_uk": {"status": "ambiguous"}}},
            {"hotel_id": hotel_ids[1], "providers": {"easyjet": {"status": "unmapped"}}},
        ],
    })

    response = vl.packages.coverage(hotel_ids)

    assert isinstance(response, models.CoverageResponse)
    assert response.billing is None
    assert response.results[0].providers["easyjet"].status == "mapped"
    assert response.results[0].providers["tui_uk"].status == "ambiguous"
    assert response.results[1].providers["easyjet"].status == "unmapped"
    assert body(route.calls.last) == {"hotel_ids": hotel_ids}


def test_package_quote_response_keeps_canonical_hotel_id(vl):
    hotel_id = "11111111-1111-4111-8111-111111111111"
    route = vl.router.post("/v2/packages/quotes").respond(200, json={
        "request_id": "req_package", "billing": None, "truncated": False,
        "client_reference": None, "status": "offers", "complete": False,
        "cached": None, "coverage": None, "reason": None, "retry_after_s": None,
        "offers": [{
            "provider": "easyjet", "offer_id": "off_t1234", "observed_at": "2027-10-01T10:00:00Z",
            "origin": "LTN", "destination": "BCN", "departure_date": "2027-10-12", "check_in": None,
            "return_date": "2027-10-19", "nights": 7,
            "rooms": [{"adults": 2, "children_ages": []}], "source_hotel_id": "hotel-1",
            "hotel_id": hotel_id, "hotel_name": "Example Hotel", "source_room_code": None,
            "room_name": None, "board": None,
            "flights": [
                {"direction": "outbound", "origin": "LTN", "destination": "BCN", "departure": "2027-10-12T07:00:00+01:00", "arrival": "2027-10-12T10:00:00+02:00", "flight_number": "EZ123"},
                {"direction": "inbound", "origin": "BCN", "destination": "LTN", "departure": "2027-10-19T13:00:00+02:00", "arrival": "2027-10-19T14:00:00+01:00", "flight_number": "EZ124"},
            ],
            "total": "500.00", "currency": "GBP", "price_basis": "party_package",
            "tax_basis": "included", "refundable": None, "comparison_gaps": [], "price_review": None,
        }],
    })

    response = vl.packages.quotes({
        "provider": "easyjet", "origin": "LTN", "destination": "BCN", "departure_date": "2027-10-12",
        "nights": 7, "rooms": [{"adults": 2, "children_ages": []}], "currency": "GBP",
        "max_hotels": 1, "hotel_id": hotel_id,
    }, idempotency_key="saved-package-1")

    assert response.offers[0].hotel_id == hotel_id
    assert body(route.calls.last)["hotel_id"] == hotel_id
    assert "source_hotel_id" not in body(route.calls.last)
    assert body(route.calls.last)["max_hotels"] == 1


@pytest.mark.parametrize("provider,origin,source_ids", [
    ("easyjet", "LTN", ["/hotel-one", "/hotel-two"]),
    ("tui_uk", "LGW", ["111111", "222222"]),
])
def test_package_batch_validates_then_preserves_unknown_result_order(vl, provider, origin, source_ids):
    hotel_ids = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
    ]
    trip = {
        "provider": provider, "origin": origin, "destination": "TFS", "departure_date": "2027-10-12",
        "nights": 7, "rooms": [{"adults": 2, "children_ages": []}], "currency": "GBP",
        "max_hotels": len(hotel_ids), "hotel_ids": hotel_ids,
    }
    validation = vl.router.post("/v2/packages/validate").respond(200, json={
        "request_id": "r_validate", "billing": None, "query": trip,
        "access": "available", "availability_checked": False,
        "maximum_charge": {"sku": "rates.ota.live", "units": len(hotel_ids), "amount": "0.0034", "currency": "USD"},
    })
    quote_route = vl.router.post("/v2/packages/quotes").respond(200, json={
        "request_id": "r_quote", "billing": None, "truncated": False, "client_reference": None,
        "status": "unknown", "offers": [],
        "hotel_results": [
            {"hotel_id": hotel_id, "source_hotel_id": source_id, "status": "unknown",
             "offer_count": 0, "reason": "no_exact_offer_on_page"}
            for hotel_id, source_id in zip(hotel_ids, source_ids, strict=True)
        ],
        "complete": False, "cached": False, "coverage": None,
        "reason": "no_exact_offer_on_page", "retry_after_s": None,
    })

    check = vl.packages.validate(trip)
    assert check.access == "available"
    assert check.maximum_charge.units == len(hotel_ids)
    response = vl.packages.quotes(trip, idempotency_key=f"batch-{provider}")

    assert response.billing is None
    assert response.reason == "no_exact_offer_on_page"
    assert [row.hotel_id for row in response.hotel_results] == hotel_ids
    assert all(row.status == "unknown" and row.offer_count == 0 for row in response.hotel_results)
    assert body(validation.calls.last) == trip
    assert body(quote_route.calls.last) == trip
    assert quote_route.calls.last.request.headers["idempotency-key"] == f"batch-{provider}"


def test_package_batch_quote_does_not_automatically_retry(vl, sleeps):
    hotel_ids = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
    ]
    trip = {
        "provider": "easyjet", "origin": "LTN", "destination": "TFS", "departure_date": "2027-10-12",
        "nights": 7, "rooms": [{"adults": 2, "children_ages": []}], "currency": "GBP",
        "max_hotels": len(hotel_ids), "hotel_ids": hotel_ids,
    }
    route = vl.router.post("/v2/packages/quotes").respond(503, json={
        "error": {"code": "unavailable", "message": "retry"},
    })

    with pytest.raises(VistaLinkError):
        vl.packages.quotes(trip, idempotency_key="saved-batch-1")

    assert route.call_count == 1
    assert sleeps == []


def test_expedia_live_request_and_job_result_deserialization(vl):
    hotel_id = "11111111-1111-4111-8111-111111111111"
    room_id = "22222222-2222-4222-8222-222222222222"
    request = models.RatesRequest(
        hotels=[hotel_id],
        channel="expedia",
        freshness="live",
        currency="EUR",
        stay={
            "check_in": "2027-04-20",
            "check_out": "2027-04-22",
            "rooms": [{"adults": 2, "children_ages": []}],
        },
    )
    rates_result = {
        "request_id": "req_expedia",
        "billing": None,
        "results": [{
            "hotel_id": hotel_id,
            "input": 0,
            "status": "observed",
            "channel": "expedia",
            "engine": None,
            "rooms": [{
                "room_id": room_id,
                "name": "Superior Room",
                "listing_key": "expedia_room:000172",
                "offers": [{
                    "offer_id": "off_t3c8e1a9b4f2d7e6a5c0b",
                    "channel": "expedia",
                    "listing_key": "expedia_room:000172",
                    "total": "486.00",
                    "currency": "EUR",
                    "rate_plan_code": "FLEXBB",
                    "payment": None,
                    "board": None,
                    "tax_total": None,
                    "fee_total": None,
                }],
            }],
        }],
    }
    rates = vl.router.post("/v2/rates").respond(
        202,
        json={
            "job_id": "job_expedia1",
            "kind": "rates.live",
            "status": "queued",
            "created_at": "2027-03-01T10:00:00Z",
            "updated_at": "2027-03-01T10:00:00Z",
        },
    )
    completed = vl.router.get("/v2/jobs/job_expedia1").respond(
        200,
        json=job("succeeded", result=rates_result),
    )

    started = vl.rates.live(request, idempotency_key="expedia-preview-1")
    assert isinstance(started, models.Job)
    assert started.job_id == "job_expedia1"
    sent = body(rates.calls.last)
    assert sent == {
        "hotels": [hotel_id],
        "channel": "expedia",
        "freshness": "live",
        "currency": "EUR",
        "stay": {
            "check_in": "2027-04-20",
            "check_out": "2027-04-22",
            "rooms": [{"adults": 2, "children_ages": []}],
        },
    }
    assert rates.calls.last.request.headers["idempotency-key"] == "expedia-preview-1"

    final_job = vl.jobs.get(started.job_id)
    assert isinstance(final_job, models.Job)
    decoded = models.RatesResponse.model_validate(final_job.result)
    offer = decoded.results[0].rooms[0].offers[0]
    assert decoded.results[0].channel == "expedia"
    assert offer.channel == "expedia"
    assert offer.offer_id == "off_t3c8e1a9b4f2d7e6a5c0b"
    assert offer.listing_key == "expedia_room:000172"
    assert offer.rate_plan_code == "FLEXBB"
    assert offer.total == "486.00"
    assert offer.payment is None and offer.board is None
    assert offer.tax_total is None and offer.fee_total is None


def test_models_are_accepted_as_bodies(vl):
    route = vl.router.post("/v2/search").respond(200, json={"request_id": "r", "search_id": "s", "status": "completed", "hotels": []})
    vl.search.run(models.SearchRequest(query="rome", limit=5))
    assert body(route.calls.last) == {"query": "rome", "limit": 5}  # only fields the caller set


def test_query_params(vl):
    route = vl.router.get("/v2/hotels/h1").respond(200, json={"request_id": "r", "hotel_id": "h1"})
    vl.hotels.get("h1", sections=["core", "rooms"], check_in="2026-11-14", search_id="srch_1", currency=None)
    params = route.calls.last.request.url.params
    assert params["sections"] == "core,rooms"
    assert params["search_id"] == "srch_1"
    assert "currency" not in params


def test_retry_429_honours_retry_after(vl, sleeps):
    route = vl.router.get("/v2/amenities")
    route.side_effect = [
        httpx.Response(429, headers={"Retry-After": "2"}, json={"error": {"code": "rate_limited", "message": "slow"}}),
        httpx.Response(200, json={"request_id": "r2", "amenities": []}),
    ]
    assert vl.catalog.amenities().request_id == "r2"
    assert route.call_count == 2
    assert sleeps == [2.0]


def test_free_live_daily_cap_returns_immediately_with_quota_details(vl, sleeps):
    route = vl.router.post("/v2/rates")
    details = {
        "reason": "free_live_daily_cap",
        "cap": 30,
        "used": 30,
        "remaining": 0,
        "resets_at": 1_798_761_600,
        "retryable": True,
    }
    route.respond(
        429,
        headers={"Retry-After": "43200"},
        json={"error": {"code": "rate_limited", "message": "Free live rates daily cap reached", "request_id": "req_cap", "details": details}},
    )
    with pytest.raises(VistaLinkError) as ei:
        vl.rates.live({"hotels": ["h1"], "stay": {"check_in": "2026-11-14", "check_out": "2026-11-16"}})
    assert ei.value.code == "rate_limited"
    assert ei.value.status == 429
    assert ei.value.request_id == "req_cap"
    assert ei.value.details == details
    assert ei.value.retry_after == 43200.0
    assert route.call_count == 1
    assert sleeps == []


def test_retry_503_backoff_then_error(vl, sleeps):
    route = vl.router.post("/v2/search").respond(503, json={"error": {"code": "unavailable", "message": "down", "request_id": "req_x"}})
    with pytest.raises(VistaLinkError) as ei:
        vl.search.run({"query": "x"})
    assert route.call_count == 4  # 1 + 3 retries
    assert ei.value.code == "unavailable" and ei.value.request_id == "req_x" and ei.value.status == 503
    assert len(sleeps) == 3 and 0.25 <= sleeps[0] <= 0.5 and 0.5 <= sleeps[1] <= 1.0


def test_no_retry_on_other_errors(vl):
    route = vl.router.get("/v2/engines").respond(502, json={"error": {"code": "upstream_error", "message": "x"}})
    with pytest.raises(VistaLinkError):
        vl.catalog.engines()
    assert route.call_count == 1


def test_network_errors_retry_only_when_repeatable(vl):
    get = vl.router.get("/v2/jobs")
    get.side_effect = [httpx.ConnectError("boom"), httpx.Response(200, json={"request_id": "r", "jobs": []})]
    vl.jobs.list()
    assert get.call_count == 2

    post = vl.router.post("/v2/search")
    post.side_effect = httpx.ConnectError("boom")
    with pytest.raises(VistaLinkError) as ei:
        vl.search.run({"query": "x"})
    assert ei.value.code == "network_error"
    assert post.call_count == 1


def test_idempotency_key_generated_and_reused(vl):
    route = vl.router.post("/v2/bookings")
    route.side_effect = [httpx.Response(503, json={"error": {"code": "unavailable", "message": "x"}}),
                         httpx.Response(202, json=booking("queued"))]
    b = vl.bookings.create({"hotel_id": "h1", "offer_id": "off_1", "stay": {"check_in": "2026-11-14", "check_out": "2026-11-16"},
                            "guests": [{"room": 0, "lead": {"first_name": "Ada", "last_name": "Rossi", "email": "ada@example.com", "phone": "+390600000000"}}],
                            "payment": {"mode": "checkout"}})
    assert b.booking_id == "bk_1"
    k1 = route.calls[0].request.headers["idempotency-key"]
    assert len(k1) == 36
    assert route.calls[1].request.headers["idempotency-key"] == k1


def test_idempotency_rules(vl):
    rates = vl.router.post("/v2/rates")
    rates.side_effect = [httpx.Response(202, json=job("queued")), httpx.Response(200, json={"request_id": "r", "results": []})]
    stay = {"check_in": "2026-11-14", "check_out": "2026-11-16"}
    j = vl.rates.live({"hotels": ["h1"], "stay": stay}, idempotency_key="mine")
    assert isinstance(j, models.Job)
    r = vl.rates.cached({"hotels": ["h1"], "stay": stay})
    assert isinstance(r, models.RatesResponse)
    assert rates.calls[0].request.headers["idempotency-key"] == "mine"
    assert body(rates.calls[0])["freshness"] == "live"
    assert "idempotency-key" not in rates.calls[1].request.headers

    rec = vl.router.post("/v2/rooms/reconcile").respond(202, json=job("queued", kind="rooms.reconcile"))
    vl.rooms.reconcile({"hotel_id": "h1", "sources": [{"kind": "booking_url", "url": "https://www.booking.com/hotel/it/x.html"}]})
    assert "idempotency-key" in rec.calls.last.request.headers


def test_error_mapping(vl):
    vl.router.post("/v2/rates").respond(403, json={"error": {"code": "forbidden", "message": "third-party channel",
                                                             "request_id": "req_9", "details": {"reason": "enterprise_only"}}})
    with pytest.raises(VistaLinkError) as ei:
        vl.rates.cached({"hotels": ["h1"], "stay": {"check_in": "2026-11-14", "check_out": "2026-11-15"}, "channel": "third_party"})
    e = ei.value
    assert (e.code, e.status, e.request_id, e.details, e.message) == ("forbidden", 403, "req_9", {"reason": "enterprise_only"}, "third-party channel")


def test_error_fallbacks(vl):
    vl.router.get("/v2/engines").respond(402, text="nope", headers={"X-Request-Id": "req_h"})
    with pytest.raises(VistaLinkError) as ei:
        vl.catalog.engines()
    assert (ei.value.code, ei.value.request_id) == ("insufficient_credit", "req_h")

    vl.router.post("/v2/search").respond(422, json={"detail": [{"loc": ["body", "limit"], "msg": "too big", "type": "x"}]})
    with pytest.raises(VistaLinkError) as ei:
        vl.search.run({"limit": 999})
    assert ei.value.code == "bad_request" and ei.value.details["fields"][0]["loc"] == ["body", "limit"]


def test_jobs_wait(vl, sleeps):
    route = vl.router.get("/v2/jobs/job_1")
    route.side_effect = [httpx.Response(200, json=job("queued")), httpx.Response(200, json=job("running")),
                         httpx.Response(200, json=job("succeeded", result={"results": []}))]
    seen = []
    j = vl.jobs.wait("job_1", interval=0.1, on_poll=lambda x: seen.append(x.status))
    assert j.status == "succeeded" and j.result == {"results": []}
    assert seen == ["queued", "running", "succeeded"]
    assert sleeps == [0.1, pytest.approx(0.15)]


def test_jobs_wait_failure_and_timeout(vl):
    vl.router.get("/v2/jobs/job_1").respond(200, json=job("failed", error={"code": "upstream_error", "message": "engine timeout"}))
    with pytest.raises(VistaLinkError) as ei:
        vl.jobs.wait("job_1")
    assert ei.value.code == "job_failed" and ei.value.message == "engine timeout"
    assert vl.jobs.wait("job_1", raise_on_failure=False).status == "failed"

    vl.router.get("/v2/jobs/job_2").respond(200, json=job("running", job_id="job_2"))
    with pytest.raises(VistaLinkError) as ei:
        vl.jobs.wait("job_2", timeout=0)
    assert ei.value.code == "timeout"


def test_bookings_wait_stops_at_requires_payment(vl):
    route = vl.router.get("/v2/bookings/bk_1")
    route.side_effect = [
        httpx.Response(200, json=booking("queued")),
        httpx.Response(200, json=booking("requires_payment", payment={
            "mode": "checkout", "status": "pending", "checkout_url": "https://checkout.stripe.com/c/pay/cs_1", "payee": "property"})),
    ]
    b = vl.bookings.wait("bk_1", interval=0)
    assert b.status == "requires_payment" and "checkout.stripe.com" in b.payment.checkout_url


def test_pagination(vl):
    route = vl.router.get("/v2/jobs")
    route.side_effect = [
        httpx.Response(200, json={"request_id": "r1", "jobs": [job("succeeded", job_id="a")], "next_cursor": "c2"}),
        httpx.Response(200, json={"request_id": "r2", "jobs": [job("failed", job_id="b")], "next_cursor": None}),
    ]
    assert [j.job_id for j in vl.jobs.list_all(kind="rates.live")] == ["a", "b"]
    assert "cursor" not in route.calls[0].request.url.params
    assert route.calls[1].request.url.params["cursor"] == "c2"
    assert route.calls[1].request.url.params["kind"] == "rates.live"


def test_webhook_create_201(vl):
    vl.router.post("/v2/webhooks").respond(201, json={"request_id": "r", "webhook_id": "wh_1", "url": "https://x.example/h",
                                                      "events": ["booking.updated"], "created_at": "2026-10-07T12:00:00Z", "secret": "whsec_1"})
    assert vl.webhooks.create({"url": "https://x.example/h", "events": ["booking.updated"]}).secret == "whsec_1"


def test_delete_answered_204_returns_none(vl):
    vl.router.delete("/v2/webhooks/wh_1").respond(204)
    assert vl.webhooks.delete("wh_1") is None


NDJSON = '{"hotel_id":"h1","status":"observed"}\n{"hotel_id":"h2","status":"unavailable"}\n'


def test_job_download_uses_result_endpoint_when_result_url_is_null(vl):
    route = vl.router.get("/v2/jobs/job_1/result").respond(200, text=NDJSON, headers={"content-type": "application/x-ndjson"})
    j = m.Job.model_validate(job("succeeded", kind="rates.batch", result_url=None))
    text = vl.jobs.download(j)
    assert text == NDJSON
    assert route.calls[0].request.headers["authorization"] == "Bearer vl_test_abc"
    assert parse_ndjson(text) == [{"hotel_id": "h1", "status": "observed"}, {"hotel_id": "h2", "status": "unavailable"}]


def test_job_download_signed_url_without_key():
    with respx.mock(assert_all_called=False) as router:
        route = router.get("https://files.test/r.ndjson").respond(200, text=NDJSON)
        with VistaLink("vl_test_abc", base_url="https://api.test", sleep=lambda s: None) as c:
            j = m.Job.model_validate(job("succeeded", kind="rates.batch", result_url="https://files.test/r.ndjson?sig=abc"))
            assert c.jobs.download(j) == NDJSON
        req = route.calls[0].request
        assert "authorization" not in req.headers
        assert req.url.params["sig"] == "abc"


def test_wait_for_result(vl):
    route = vl.router.get("/v2/jobs/job_1")
    route.side_effect = [
        httpx.Response(200, json=job("running", kind="rates.batch")),
        httpx.Response(200, json=job("succeeded", kind="rates.batch", result_url=f"https://api.test/v2/jobs/job_1/result")),
    ]
    vl.router.get("/v2/jobs/job_1/result").respond(200, text=NDJSON)
    j, text = vl.jobs.wait_for_result("job_1", interval=0)
    assert j.status == "succeeded" and text == NDJSON


def test_booking_next_step_modes_and_final_states():
    def bk(status, **extra):
        return m.Booking.model_validate(booking(status, **extra))

    s = booking_next_step(bk("requires_payment", payment={"mode": "checkout", "status": "pending",
                                                           "checkout_url": "https://checkout.stripe.com/c/pay/cs_1"}))
    assert (s.action, s.url) == ("checkout", "https://checkout.stripe.com/c/pay/cs_1")
    s = booking_next_step(bk("requires_user_action", payment={"mode": "handoff", "status": "pending"},
                             handoff={"url": "https://bookings.vistalink.com/s/abc"}))
    assert (s.action, s.url) == ("handoff", "https://bookings.vistalink.com/s/abc")
    s = booking_next_step(bk("requires_user_action", payment={"mode": "external", "status": "pending"},
                             handoff={"url": "https://engine.test/prefilled"}))
    assert (s.action, s.url) == ("external", "https://engine.test/prefilled")
    assert booking_next_step(bk("processing")).action == "wait"
    for st in ("confirmed", "failed", "expired", "canceled"):
        assert booking_next_step(bk(st)).action == "done"
    failed = bk("failed", failure={"reason": "payment_unavailable"})
    assert failed.failure.reason == "payment_unavailable"


def test_bookings_wait_stops_at_canceled(vl):
    route = vl.router.get("/v2/bookings/bk_1")
    route.side_effect = [httpx.Response(200, json=booking("queued")), httpx.Response(200, json=booking("canceled"))]
    assert vl.bookings.wait("bk_1", interval=0).status == "canceled"


def test_booking_create_sends_payment_mode_and_key(vl):
    route = vl.router.post("/v2/bookings").respond(202, json=booking("queued"))
    vl.bookings.create({"hotel_id": "h1", "offer_id": "off_1", "stay": {"check_in": "2026-11-14", "check_out": "2026-11-16"},
                        "guests": [{"room": 0, "lead": {"first_name": "Ada", "last_name": "Rossi", "email": "ada@example.com", "phone": "+390600000000"}}],
                        "payment": {"mode": "external"}})
    req = route.calls[0].request
    assert req.headers["idempotency-key"]
    assert json.loads(req.content)["payment"] == {"mode": "external"}


def test_catalog_openapi_is_public(vl):
    vl.router.get("/v2/openapi.json").respond(200, json={"openapi": "3.1.0"})
    assert vl.catalog.openapi() == {"openapi": "3.1.0"}


def test_quote_create_sends_key_and_accept_posts_the_guest(vl):
    from conftest import quote
    create = vl.router.post("/v2/quotes").respond(202, json=quote("contacting"))
    q = vl.quotes.create({"hotel_id": "h1", "stay": {"check_in": "2026-11-27", "check_out": "2026-11-30",
                                                      "rooms": [{"adults": 2, "children_ages": []}]}})
    assert q.quote_id == "qte_1" and create.calls[0].request.headers["idempotency-key"]
    acc = vl.router.post("/v2/quotes/qte_1/offers/qof_1/accept").respond(
        200, json=quote("accepted", accepted_offer_id="qof_1"))
    q = vl.quotes.accept("qte_1", "qof_1", {"guest": {"first_name": "Ada", "last_name": "Rossi", "email": "ada@example.com"}},
                         idempotency_key="acc-1")
    req = acc.calls[0].request
    assert q.status == "accepted" and req.headers["idempotency-key"] == "acc-1"
    assert json.loads(req.content) == {"guest": {"first_name": "Ada", "last_name": "Rossi", "email": "ada@example.com"}}


def test_quotes_get_cancel_and_wait(vl):
    from conftest import quote
    route = vl.router.get("/v2/quotes/qte_1")
    route.side_effect = [httpx.Response(200, json=quote("waiting")),
                         httpx.Response(200, json=quote("offer_received", offers=[{
                             "offer_id": "qof_1", "source": "email", "total": "240.00", "currency": "EUR",
                             "evidence": "240 EUR total", "confidence": 0.98, "needs_review": False}]))]
    q = vl.quotes.wait("qte_1", interval=0)
    assert q.status == "offer_received" and q.offers[0].total == "240.00"
    vl.router.post("/v2/quotes/qte_1/cancel").respond(200, json=quote("cancelled"))
    assert vl.quotes.cancel("qte_1").status == "cancelled"
