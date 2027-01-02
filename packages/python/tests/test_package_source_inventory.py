import json
from uuid import UUID

import httpx
import pytest

from vistalink import VistaLinkError


def row(key, reference="internal-only"):
    return {"source_hotel_id": key, "reference": reference}


def uid(i):
    return str(UUID(int=i + 1))


def hit(i, hotel=None):
    return {"input": i, "status": "mapped", "hotel_id": hotel or uid(i)}


def receipt(results, request_id="resolve-1"):
    return {"request_id": request_id, "billing": None, "results": results}


def covered(key):
    return {"hotel_id": key, "providers": {"tui_uk": {"status": "mapped", "live_ready": False}}}


def test_duplicates_statuses_and_local_references(vl):
    lookup = vl.router.post("/v2/packages/resolve").respond(200, json=receipt([
        {"input": 2, "status": "ambiguous", "hotel_id": None}, hit(0),
        {"input": 1, "status": "unmapped", "hotel_id": None},
    ]))
    coverage = vl.router.post("/v2/packages/coverage").respond(200, json=receipt([covered(uid(0))], "c-1"))
    result = vl.packages.reconcile_sources("tui_uk", [
        row("000011"), row("000012"), row("000013"), row("000011", "second"),
    ])
    assert json.loads(lookup.calls[0].request.content) == {
        "provider": "tui_uk", "source_hotel_ids": ["000011", "000012", "000013"],
    }
    assert json.loads(coverage.calls[0].request.content) == {"hotel_ids": [uid(0)]}
    assert [r.status for r in result] == ["mapped", "unmapped", "ambiguous", "mapped"]
    assert all(r.resolve_request_id == "resolve-1" and r.provider == "tui_uk" for r in result)
    assert result[0].source_hotel_id == "000011" and result[3].reference == "second"
    assert result[0].coverage_request_id == "c-1" and result[0].hotel_id == uid(0)
    assert all(r.coverage is r.coverage_request_id is r.hotel_id is None for r in result[1:3])
    result[0].coverage.providers.clear()
    assert result[3].coverage.providers["tui_uk"].live_ready is False
    assert len(vl.router.calls) == 2


async def test_async_batches_preserve_order_and_request_ids(avl):
    inputs = [row(f"{n:06}", str(n)) for n in range(101)]
    keys = [uid(i) for i in range(101)]
    avl.router.post("/v2/packages/resolve").mock(side_effect=[
        httpx.Response(200, json=receipt([hit(i) for i in reversed(range(100))])),
        httpx.Response(200, json=receipt([hit(0, keys[-1])], "resolve-2")),
    ])
    avl.router.post("/v2/packages/coverage").mock(side_effect=[
        httpx.Response(200, json=receipt([covered(k) for k in reversed(keys[:100])], "c-1")),
        httpx.Response(200, json=receipt([covered(keys[-1])], "c-2")),
    ])
    rows = await avl.packages.reconcile_sources("tui_uk", inputs)
    assert [r.hotel_id for r in rows] == keys
    assert [r.coverage.hotel_id for r in rows] == keys
    assert rows[-1].resolve_request_id == "resolve-2" and rows[-1].coverage_request_id == "c-2"
    assert len(avl.router.calls) == 4


@pytest.mark.parametrize("provider,key", [
    ("tui_uk", "123"), ("tui_uk", "１２３４５６"), ("tui_uk", 123456),
    ("onthebeach", "9" * 15), ("onthebeach", "-1"), ("other", "1"),
    *(("easyjet", value) for value in ("/", "a", "/a ", "/.", "/a/../b", "/a//b",
                                       "/a?b", "/a#b", "/a\\b", "/" + "x" * 500)),
])
def test_bad_keys_never_consume_source_quota(vl, provider, key):
    with pytest.raises(ValueError):
        vl.packages.reconcile_sources(provider, [row(key)])
    assert not vl.router.calls


@pytest.mark.parametrize("bad", [[], [row("000001")] * 50_001, [row("000001")] * 100 + [row("000002", " ")]])
def test_whole_input_is_prevalidated(vl, bad):
    with pytest.raises(ValueError):
        vl.packages.reconcile_sources("tui_uk", bad)
    assert not vl.router.calls


@pytest.mark.parametrize("results", [
    [hit(False)], [hit("0", uid(0))], [hit(1)], [], [hit(0), hit(0)],
    [hit(0, str(UUID(int=0)))], [hit(0, "invalid")], [dict(hit(0), hotel_id=None)], [dict(hit(0), status="ambiguous")],
])
def test_bad_lookup_cannot_lead_to_coverage(vl, results):
    vl.router.post("/v2/packages/resolve").respond(200, json=receipt(results))
    with pytest.raises(ValueError):
        vl.packages.reconcile_sources("easyjet", [row("/country/region/resort/hotel")])
    assert len(vl.router.calls) == 1


def test_conflicting_supplier_ids_rejected(vl):
    vl.router.post("/v2/packages/resolve").respond(200, json=receipt([hit(0), hit(1, uid(0))]))
    with pytest.raises(ValueError, match="Multiple supplier IDs"):
        vl.packages.reconcile_sources("onthebeach", [row("001"), row("002")])
    assert len(vl.router.calls) == 1


@pytest.mark.parametrize("results", [
    [], [covered(uid(1))], [dict(covered(uid(0)), providers={})],
    [dict(covered(uid(0)), providers={"tui_uk": {"status": "unmapped"}})],
    [dict(covered(uid(0)), providers={"tui_uk": {"status": "ambiguous"}})],
])
def test_coverage_must_confirm_source_provider(vl, results):
    vl.router.post("/v2/packages/resolve").respond(200, json=receipt([hit(0)]))
    vl.router.post("/v2/packages/coverage").respond(200, json=receipt(results))
    with pytest.raises(ValueError):
        vl.packages.reconcile_sources("tui_uk", [row("000011")])


def test_quota_error_does_not_retry_or_quote(vl):
    vl.router.post("/v2/packages/resolve").respond(429, json={"error": {"code": "rate_limited"}})
    with pytest.raises(VistaLinkError):
        vl.packages.reconcile_sources("tui_uk", [row("000011")])
    assert len(vl.router.calls) == 1


@pytest.mark.parametrize("bad_receipt", [
    {"request_id": " "}, {"billing": {"units": 1}}, {"request_id": None},
])
def test_bad_receipt_never_produces_a_mapping(vl, bad_receipt):
    vl.router.post("/v2/packages/resolve").respond(200, json={**receipt([hit(0)]), **bad_receipt})
    with pytest.raises(ValueError):
        vl.packages.reconcile_sources("onthebeach", [row("00001")])
    assert len(vl.router.calls) == 1


def test_unresolved_only_skips_coverage(vl):
    vl.router.post("/v2/packages/resolve").respond(200, json=receipt([
        {"input": 0, "status": "unmapped", "hotel_id": None},
    ]))
    rows = vl.packages.reconcile_sources("easyjet", [row("/country/region/resort/hotel")] * 2)
    assert [r.status for r in rows] == ["unmapped", "unmapped"]
    assert len(vl.router.calls) == 1


def test_owner_conflict_across_batches_stops_before_coverage(vl):
    vl.router.post("/v2/packages/resolve").mock(side_effect=[
        httpx.Response(200, json=receipt([hit(i) for i in range(100)])),
        httpx.Response(200, json=receipt([hit(0)], "resolve-2")),
    ])
    with pytest.raises(ValueError, match="Multiple supplier IDs"):
        vl.packages.reconcile_sources("tui_uk", [row(f"{n:06}") for n in range(101)])
    assert len(vl.router.calls) == 2
