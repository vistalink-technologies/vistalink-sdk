import json

import httpx
import pytest

from conftest import booking, job
from vistalink import VistaLinkError, models


async def test_async_auth_retry_and_idempotency(avl, sleeps):
    route = avl.router.post("/v2/rates/batch")
    route.side_effect = [httpx.Response(429, headers={"Retry-After": "1"}, json={"error": {"code": "rate_limited", "message": "x"}}),
                         httpx.Response(202, json=job("queued", kind="rates.batch"))]
    j = await avl.rates.batch({"hotels": ["h1"], "stays": [{"check_in": "2026-11-14", "check_out": "2026-11-16"}]})
    assert isinstance(j, models.Job) and j.kind == "rates.batch"
    assert sleeps == [1.0]
    reqs = [c.request for c in route.calls]
    assert reqs[0].headers["authorization"] == "Bearer vl_test_abc"
    assert reqs[0].headers["idempotency-key"] == reqs[1].headers["idempotency-key"]


async def test_async_packages_preview_routes_and_required_idempotency(avl):
    providers = avl.router.get("/v2/packages/providers").respond(200, json={
        "request_id": "r1", "billing": None, "providers": []})
    trip = {
        "provider": "easyjet", "origin": "LTN", "destination": "BCN", "departure_date": "2027-10-12",
        "nights": 7, "rooms": [{"adults": 2, "children_ages": []}], "currency": "GBP", "max_hotels": 1,
        "hotel_id": "11111111-1111-4111-8111-111111111111",
    }
    assert (await avl.packages.providers()).request_id == "r1"

    validation = avl.router.post("/v2/packages/validate").respond(200, json={
        "request_id": "r2", "billing": None, "query": trip, "access": "available",
        "availability_checked": False, "maximum_charge": None})
    assert (await avl.packages.validate(trip)).availability_checked is False

    quotes = avl.router.post("/v2/packages/quotes").respond(200, json={
        "request_id": "r3", "billing": None, "truncated": False, "client_reference": None,
        "status": "unknown", "offers": [], "complete": False, "cached": None,
        "coverage": None, "reason": "provider_unavailable", "retry_after_s": None})
    response = await avl.packages.quotes(trip, idempotency_key="saved-search-1")
    assert isinstance(response, models.QuoteResponse)
    assert response.status == "unknown"
    assert providers.calls.last.request.method == "GET"
    assert json.loads(validation.calls.last.request.content) == trip
    assert json.loads(quotes.calls.last.request.content) == trip
    assert quotes.calls.last.request.headers["idempotency-key"] == "saved-search-1"


async def test_async_package_coverage_posts_canonical_hotel_ids(avl):
    hotel_ids = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
    ]
    route = avl.router.post("/v2/packages/coverage").respond(200, json={
        "request_id": "req_coverage", "billing": None,
        "results": [{
            "hotel_id": hotel_ids[0],
            "providers": {"easyjet": {"status": "mapped"}, "onthebeach": {"status": "unmapped"}},
        }],
    })

    response = await avl.packages.coverage(hotel_ids)

    assert isinstance(response, models.CoverageResponse)
    assert response.results[0].providers["easyjet"].status == "mapped"
    assert response.results[0].providers["onthebeach"].status == "unmapped"
    assert route.calls.last.request.method == "POST"
    assert json.loads(route.calls.last.request.content) == {"hotel_ids": hotel_ids}


async def test_async_package_batch_quote_does_not_automatically_retry(avl, sleeps):
    hotel_ids = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
    ]
    trip = {
        "provider": "tui_uk", "origin": "LGW", "destination": "TFS", "departure_date": "2027-10-12",
        "nights": 7, "rooms": [{"adults": 2, "children_ages": []}], "currency": "GBP",
        "max_hotels": len(hotel_ids), "hotel_ids": hotel_ids,
    }
    route = avl.router.post("/v2/packages/quotes").respond(503, json={
        "error": {"code": "unavailable", "message": "retry"},
    })

    with pytest.raises(VistaLinkError):
        await avl.packages.quotes(trip, idempotency_key="saved-batch-async-1")

    assert route.call_count == 1
    assert sleeps == []


async def test_async_free_live_daily_cap_returns_immediately_with_quota_details(avl, sleeps):
    route = avl.router.post("/v2/rates")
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
        await avl.rates.live({"hotels": ["h1"], "stay": {"check_in": "2026-11-14", "check_out": "2026-11-16"}})
    assert ei.value.code == "rate_limited"
    assert ei.value.status == 429
    assert ei.value.request_id == "req_cap"
    assert ei.value.details == details
    assert ei.value.retry_after == 43200.0
    assert route.call_count == 1
    assert sleeps == []


async def test_async_wait_and_errors(avl):
    route = avl.router.get("/v2/jobs/job_1")
    route.side_effect = [httpx.Response(200, json=job("running")), httpx.Response(200, json=job("succeeded"))]
    assert (await avl.jobs.wait("job_1", interval=0)).status == "succeeded"

    avl.router.get("/v2/bookings/bk_9").respond(404, json={"error": {"code": "not_found", "message": "no", "request_id": "req_4"}})
    with pytest.raises(VistaLinkError) as ei:
        await avl.bookings.get("bk_9")
    assert (ei.value.code, ei.value.status, ei.value.request_id) == ("not_found", 404, "req_4")


async def test_async_pagination_and_booking_wait(avl):
    route = avl.router.get("/v2/jobs")
    route.side_effect = [httpx.Response(200, json={"request_id": "r", "jobs": [job("succeeded", job_id="a")], "next_cursor": "n"}),
                         httpx.Response(200, json={"request_id": "r", "jobs": [job("succeeded", job_id="b")]})]
    assert [j.job_id async for j in avl.jobs.list_all()] == ["a", "b"]

    b = avl.router.get("/v2/bookings/bk_1")
    b.side_effect = [httpx.Response(200, json=booking("processing")), httpx.Response(200, json=booking("confirmed"))]
    assert (await avl.bookings.wait("bk_1", interval=0)).status == "confirmed"


async def test_async_download_and_delete(avl):
    avl.router.get("/v2/jobs/job_1").respond(200, json=job("succeeded", kind="rates.batch", result_url=None))
    avl.router.get("/v2/jobs/job_1/result").respond(200, text='{"hotel_id":"h1"}\n')
    j, text = await avl.jobs.wait_for_result("job_1", interval=0)
    assert j.kind == "rates.batch" and text == '{"hotel_id":"h1"}\n'
    avl.router.delete("/v2/webhooks/wh_1").respond(204)
    assert await avl.webhooks.delete("wh_1") is None


async def test_async_quotes_wait_stops_when_closed(avl):
    from conftest import quote
    route = avl.router.get("/v2/quotes/qte_1")
    route.side_effect = [httpx.Response(200, json=quote("waiting")), httpx.Response(200, json=quote("no_response"))]
    assert (await avl.quotes.wait("qte_1", interval=0)).status == "no_response"
