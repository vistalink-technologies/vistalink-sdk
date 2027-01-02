import json
from uuid import UUID

import httpx
import pytest

from vistalink import VistaLinkError, models


def uid(n):
    return str(UUID(int=n + 10))


def entry(i):
    return {"reference": f"local-{i}", "identifier": {"booking_hotel_id": str(i + 1)}}


def hit(i):
    return {"input": i, "status": "resolved", "hotel_id": uid(i), "match": "exact"}


def covered(i):
    return {"hotel_id": uid(i), "providers": {"tui_uk": {"status": "mapped"}}}


def receipt(results, request_id="resolve"):
    return {"request_id": request_id, "billing": None, "results": results}


def test_reconcile_orders_by_input_and_id_and_keeps_references_private(vl):
    rows = [entry(i) for i in range(7)]
    rows[1]["identifier"] = models.HotelIdentifier(website_url="https://example.com/")
    rows[2]["reference"] = rows[0]["reference"]
    resolve = vl.router.post("/v2/hotels/resolve").respond(200, json=receipt([
        {"input": 3, "status": "unresolved", "reason": "no_match"},
        dict(hit(1), match="verified"),
        dict(hit(2), hotel_id=uid(0).upper()),
        dict(hit(4), match="probable"),
        {"input": 5, "status": "unsupported"},
        {"input": 6, "status": "known_unindexed"},
        hit(0),
    ]))
    coverage = vl.router.post("/v2/packages/coverage").respond(200, json=receipt([
        {"hotel_id": uid(1).upper(), "providers": {"easyjet": {"status": "ambiguous"}}},
        covered(0),
    ], "coverage"))
    results = vl.packages.reconcile(rows)
    body = json.loads(resolve.calls.last.request.content)
    assert body["identifiers"][1] == {"website_url": "https://example.com/"}
    assert "local-" not in json.dumps(body)
    assert json.loads(coverage.calls.last.request.content) == {"hotel_ids": [uid(0), uid(1)]}
    assert [r.reference for r in results] == [row["reference"] for row in rows]
    assert [r.resolution.input for r in results] == list(range(7))
    assert results[1].coverage.providers["easyjet"].status == "ambiguous"
    assert results[0].coverage == results[2].coverage
    assert results[0].coverage is not results[2].coverage
    assert all(r.resolve_request_id == "resolve" for r in results)
    assert all(r.coverage_request_id == "coverage" for r in results[:3])
    assert all(r.coverage is r.coverage_request_id is None for r in results[3:])


async def test_async_deduplicates_before_chunking(avl):
    rows = [entry(i) for i in range(102)]
    hits = [hit(i) for i in range(101)] + [dict(hit(101), hotel_id=uid(0))]
    avl.router.post("/v2/hotels/resolve").respond(200, json=receipt(hits))
    route = avl.router.post("/v2/packages/coverage").mock(side_effect=[
        httpx.Response(200, json=receipt([covered(i) for i in reversed(range(100))], "first")),
        httpx.Response(200, json=receipt([covered(100)], "second")),
    ])
    result = await avl.packages.reconcile(rows)
    assert [len(json.loads(c.request.content)["hotel_ids"]) for c in route.calls] == [100, 1]
    assert result[100].coverage_request_id == "second"
    assert result[101].coverage_request_id == "first"
    assert result[101].coverage.hotel_id == uid(0)


def test_no_eligible_hotel_never_requests_coverage(vl):
    vl.router.post("/v2/hotels/resolve").respond(200, json=receipt([dict(hit(0), match="probable")]))
    assert vl.packages.reconcile([entry(0)])[0].coverage is None
    assert vl.router.calls.call_count == 1


@pytest.mark.parametrize("response", [
    receipt([hit(0), hit(0)]), receipt([hit(0)]), receipt([hit(-1), hit(1)]),
    receipt([hit(0), hit(2)]), receipt([hit(0), dict(hit(1), hotel_id="bad")]),
    receipt([hit(0), dict(hit(1), match=None)]),
    receipt([hit(0), dict(hit(1), match="probable", hotel_id=None)]),
    receipt([hit(0), dict(hit(1), status="unresolved", match=None)]),
    receipt([hit(0), hit(1)], " "), receipt([hit(0), dict(hit(1), hotel_id=None)]),
])
def test_bad_resolution_stops_before_coverage(vl, response):
    vl.router.post("/v2/hotels/resolve").respond(200, json=response)
    with pytest.raises(ValueError):
        vl.packages.reconcile([entry(0), entry(1)])
    assert vl.router.calls.call_count == 1


@pytest.mark.parametrize("response", [
    receipt([covered(0)]), receipt([covered(0), covered(0)]),
    receipt([covered(0), covered(2)]), receipt([covered(0), covered(1)], ""),
    receipt([covered(0), dict(covered(1), providers={"tui_uk": {"status": "unknown"}})]),
    dict(receipt([covered(0), covered(1)]), billing={"amount": 1}),
])
def test_bad_coverage_never_returns_a_partial_join(vl, response):
    vl.router.post("/v2/hotels/resolve").respond(200, json=receipt([hit(0), hit(1)]))
    vl.router.post("/v2/packages/coverage").respond(200, json=response)
    with pytest.raises(ValueError):
        vl.packages.reconcile([entry(0), entry(1)])


def test_denial_is_not_unmapped(vl):
    vl.router.post("/v2/hotels/resolve").respond(200, json=receipt([hit(0)]))
    vl.router.post("/v2/packages/coverage").respond(403, json={"error": {"code": "forbidden"}})
    with pytest.raises(VistaLinkError) as exc:
        vl.packages.reconcile([entry(0)])
    assert exc.value.status == 403


@pytest.mark.parametrize("rows", [[], [entry(0)] * 50001, [dict(entry(0), reference=" ")]])
def test_invalid_inventory_rejected_locally(vl, rows):
    with pytest.raises(ValueError):
        vl.packages.reconcile(rows)
    assert vl.router.calls.call_count == 0


def test_canonical_rows_need_no_resolve_access(vl):
    route = vl.router.post("/v2/packages/coverage").respond(200, json=receipt([covered(0)], "coverage"))
    results = vl.packages.reconcile([{"reference": "own", "hotel_id": uid(0).upper()}])
    assert results[0].resolution is results[0].resolve_request_id is None
    assert results[0].coverage.hotel_id == uid(0)
    assert json.loads(route.calls.last.request.content) == {"hotel_ids": [uid(0)]}
    assert vl.router.calls.call_count == 1


def test_coverage_keeps_optional_batch_group_without_inferencing_readiness(vl):
    vl.router.post("/v2/packages/coverage").respond(200, json=receipt([
        {"hotel_id": uid(0), "providers": {"easyjet": {"status": "mapped", "batch_group": 7}}},
        {"hotel_id": uid(1), "providers": {"easyjet": {"status": "mapped", "batch_group": None}}},
        {"hotel_id": uid(2), "providers": {"easyjet": {"status": "mapped"}}},
    ], "coverage"))

    result = vl.packages.coverage([uid(0), uid(1), uid(2)])

    easyjet = [row.providers["easyjet"] for row in result.results]
    assert easyjet[0].batch_group == 7
    assert easyjet[1].batch_group is None
    assert easyjet[2].batch_group is None
    assert easyjet[0].live_ready is None


@pytest.mark.parametrize("value", [True, False, "7", 1.0, 0, 101, -1])
def test_coverage_rejects_non_strict_or_out_of_range_batch_group(vl, value):
    vl.router.post("/v2/packages/coverage").respond(200, json=receipt([
        {"hotel_id": uid(0), "providers": {"easyjet": {"status": "mapped", "batch_group": value}}},
    ], "coverage"))

    with pytest.raises(ValueError, match="batch_group"):
        vl.packages.coverage([uid(0)])


async def test_async_coverage_rejects_boolean_batch_group(avl):
    avl.router.post("/v2/packages/coverage").respond(200, json=receipt([
        {"hotel_id": uid(0), "providers": {"easyjet": {"status": "mapped", "batch_group": True}}},
    ], "coverage"))

    with pytest.raises(ValueError, match="batch_group"):
        await avl.packages.coverage([uid(0)])


async def test_mixed_inventory_preserves_resolver_input_indexes(avl):
    resolve = avl.router.post("/v2/hotels/resolve").respond(200, json=receipt([hit(1), hit(0)]))
    coverage = avl.router.post("/v2/packages/coverage").respond(200, json=receipt([covered(0), covered(1)]))
    out = await avl.packages.reconcile([
        {"reference": "first", "hotel_id": uid(1)}, entry(0), entry(1),
    ])
    assert [r.resolution.input if r.resolution else None for r in out] == [None, 0, 1]
    assert [r.coverage.hotel_id for r in out] == [uid(1), uid(0), uid(1)]
    assert [r.resolve_request_id for r in out] == [None, "resolve", "resolve"]
    assert json.loads(resolve.calls.last.request.content) == {"identifiers": [entry(0)["identifier"], entry(1)["identifier"]]}
    assert json.loads(coverage.calls.last.request.content) == {"hotel_ids": [uid(1), uid(0)]}


@pytest.mark.parametrize("row", [
    {"reference": "local"}, {"reference": "local", "hotel_id": "invalid"},
    dict(entry(1), hotel_id=uid(1)), {"reference": "local", "hotel_id": None},
])
def test_bad_row_cannot_trigger_earlier_lookups(vl, row):
    with pytest.raises(ValueError):
        vl.packages.reconcile([entry(0), row])
    assert vl.router.calls.call_count == 0


def test_package_supplier_ids_are_exact(vl):
    ids = ["001234", "005678", "001234"]
    route = vl.router.post("/v2/packages/resolve").respond(200, json=receipt([
        {"input": 0, "status": "mapped", "hotel_id": uid(0)},
        {"input": 1, "status": "ambiguous", "hotel_id": None},
        {"input": 2, "status": "mapped", "hotel_id": uid(0)},
    ]))
    response = vl.packages.resolve("tui_uk", ids)
    assert route.call_count == 1
    assert json.loads(route.calls[0].request.content) == {"provider": "tui_uk", "source_hotel_ids": ids}
    assert response.billing is None
    assert [row.input for row in response.results] == [0, 1, 2]
    assert response.results[1].hotel_id is None
    assert str(response.results[2].hotel_id) == uid(0)


async def test_async_supplier_id_lookup(avl):
    ids = ["/spain/example/example-hotel"]
    route = avl.router.post("/v2/packages/resolve").respond(200, json=receipt([
        {"input": 0, "status": "unmapped", "hotel_id": None},
    ]))
    response = await avl.packages.resolve("easyjet", ids)
    assert route.call_count == 1
    assert json.loads(route.calls[0].request.content) == {"provider": "easyjet", "source_hotel_ids": ids}
    assert response.results[0].hotel_id is None


@pytest.mark.parametrize("status", [429, 503])
def test_lookup_does_not_replay(vl, sleeps, status):
    route = vl.router.post("/v2/packages/resolve").respond(status, json={"error": {"code": "unavailable"}})
    with pytest.raises(VistaLinkError):
        vl.packages.resolve("tui_uk", ["001234"])
    assert route.call_count == 1
    assert sleeps == []


async def test_async_lookup_does_not_replay(avl, sleeps):
    route = avl.router.post("/v2/packages/resolve").respond(503, json={"error": {"code": "unavailable"}})
    with pytest.raises(VistaLinkError):
        await avl.packages.resolve("tui_uk", ["001234"])
    assert route.call_count == 1
    assert sleeps == []


def test_paused_mapping_keeps_identity_and_does_not_quote(vl):
    value = covered(0)
    value["providers"]["tui_uk"]["live_ready"] = False
    value["providers"]["easyjet"] = {"status": "unmapped"}
    vl.router.post("/v2/packages/coverage").respond(200, json=receipt([value], "check"))
    rows = vl.packages.reconcile([
        {"reference": ref, "hotel_id": uid(0)} for ref in ["one", "two"]
    ])
    assert vl.router.calls.call_count == 1
    assert [r.reference for r in rows] == ["one", "two"]
    for row in rows:
        assert row.coverage.providers["tui_uk"].status == "mapped"
        assert row.coverage.providers["tui_uk"].live_ready is False
        assert row.coverage.providers["easyjet"].live_ready is None
        assert row.coverage_request_id == "check"
