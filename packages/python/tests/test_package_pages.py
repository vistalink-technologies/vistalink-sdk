import httpx
import pytest
from pydantic import ValidationError

from vistalink import VistaLinkError, models

TRIP = dict(provider="onthebeach", origin="MAN", destination="FAO", departure_date="2027-06-11",
            nights=3, currency="GBP", rooms=[{"adults": 2, "children_ages": []}],
            source_hotel_id="000123", max_hotels=1, client_reference="test-hotel")
URL = "/v2/packages/quotes"


def incomplete(**changes):
    return dict(request_id="r", status="unknown", reason="hotel_search_incomplete",
                client_reference="test-hotel", coverage={"pages": [1, 2, 3, 4], "pages_remaining": 3},
                complete=False, cached=False, billing=None, retry_after_s=None, truncated=False,
                offers=[]) | changes


def test_suggest_without_dispatch_or_mutation(vl):
    route = vl.router.post(URL).respond(200, json=incomplete())
    quote = vl.packages.quotes(TRIP)
    assert vl.packages.next_page(TRIP, quote) == 5
    assert vl.packages.next_page(models.Trip(**TRIP), quote) == 5
    assert "page" not in TRIP and route.call_count == 1


def test_blank_reference_is_not_a_correlation_key(vl):
    quote = models.QuoteResponse(**incomplete(client_reference=" "))
    assert vl.packages.next_page(TRIP | {"client_reference": " "}, quote) is None


async def test_async_canonical_last_allowed_page(avl):
    trip = TRIP | dict(page=999, hotel_id="11111111-1111-4111-8111-111111111111")
    del trip["source_hotel_id"]
    route = avl.router.post(URL).respond(200, json=incomplete(coverage={"pages": [999], "pages_remaining": 1}))
    quote = await avl.packages.quotes(trip)
    assert avl.packages.next_page(trip, quote) == 1000
    assert route.call_count == 1


@pytest.mark.parametrize("changes", [
    dict(provider="easyjet"), dict(hotel_ids=[]), dict(source_hotel_id=" "),
    dict(source_hotel_id=None), dict(hotel_id="other"), dict(max_hotels=True),
    dict(max_hotels=2), dict(page=2), dict(page=True), dict(page=None), dict(client_reference="wrong"),
])
def test_trip_must_be_exact(vl, changes):
    assert vl.packages.next_page(TRIP | changes, models.QuoteResponse(**incomplete())) is None


@pytest.mark.parametrize("changes", [
    dict(status="offers"), dict(reason="upstream_refused"), dict(reason="provider_paused"),
    dict(reason="no_exact_offer_on_page"), dict(retry_after_s=1), dict(offers=[object()]),
    dict(billing=object()), dict(hotel_results=[]), dict(complete=True), dict(truncated=True),
    dict(coverage=None),
])
def test_stop_on_other_outcomes(vl, changes):
    quote = models.QuoteResponse(**incomplete()).model_copy(update=changes)
    assert vl.packages.next_page(TRIP, quote) is None


@pytest.mark.parametrize("start,pages,remaining", [
    (1, [], 1), (1, None, 2), (1, [1], None), (1, [1], 0), (1, [1], -1),
    (1, [1], 2**53), (1, [1, 3], 2), (1, [1, 1], 1), (1, [1, 2, 3, 4, 5], 1),
    (999, [999, 1000], 1), (1000, [1000], 1), (0, [0], 1),
])
def test_require_bounded_forward_progress(vl, start, pages, remaining):
    quote = models.QuoteResponse(**incomplete(coverage={"pages": pages, "pages_remaining": remaining}))
    assert vl.packages.next_page(TRIP | {"page": start}, quote) is None


@pytest.mark.parametrize("pages,remaining", [([True], 1), (["1"], 1), ([1], True), ([1], "2")])
def test_malformed_wire_numbers_rejected_before_coercion(vl, pages, remaining):
    route = vl.router.post(URL).respond(200, json=incomplete(coverage={"pages": pages, "pages_remaining": remaining}))
    with pytest.raises(ValidationError):
        vl.packages.quotes(TRIP)
    assert route.call_count == 1


@pytest.mark.parametrize("code", [403, 429, 503, None])
def test_onthebeach_single_attempt(vl, sleeps, code):
    route = vl.router.post(URL)
    if code is None:
        route.mock(side_effect=httpx.ReadTimeout("timeout"))
    else:
        route.respond(code, json={"error": {"code": "unavailable", "message": "stop"}})
    with pytest.raises(VistaLinkError):
        vl.packages.quotes(TRIP, idempotency_key="saved-attempt")
    assert route.call_count == 1 and not sleeps


def test_other_single_hotel_quotes_keep_saved_key_on_transient_error(vl):
    route = vl.router.post(URL).mock(side_effect=[
        httpx.Response(503, json={"error": {"code": "unavailable", "message": "temporary"}}),
        httpx.Response(200, json=incomplete(reason="no_exact_offer_on_page")),
    ])
    result = vl.packages.quotes(TRIP | {"provider": "easyjet"}, idempotency_key="saved-attempt")
    assert result.reason == "no_exact_offer_on_page"
    assert [c.request.headers["idempotency-key"] for c in route.calls] == ["saved-attempt"] * 2
