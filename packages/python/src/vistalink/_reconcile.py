"""Join free hotel resolution with account-specific package coverage."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping, Sequence, TypedDict
from uuid import UUID

from . import models as m
from ._base import dump


class _IdentifierRow(TypedDict):
    reference: str
    identifier: m.HotelIdentifier | Mapping[str, Any]


class _CanonicalRow(TypedDict):
    reference: str
    hotel_id: str


InventoryRow = _CanonicalRow | _IdentifierRow


@dataclass(frozen=True)
class ReconciledHotel:
    reference: str
    resolution: m.ResolveResult | None
    coverage: m.HotelCoverage | None
    resolve_request_id: str | None
    coverage_request_id: str | None


def inputs(rows: Sequence[InventoryRow]) -> tuple[list[tuple[str, str | None]], list[dict[str, Any]]]:
    if not 1 <= len(rows) <= 50_000:
        raise ValueError("Expected 1 to 50,000 inventory rows")
    references, identifiers = [], []
    for row in rows:
        reference = row.get("reference")
        if not isinstance(reference, str) or not reference.strip():
            raise ValueError("Expected a non-empty inventory reference")
        if ("hotel_id" in row) == ("identifier" in row):
            raise ValueError("Provide either an identifier or a canonical hotel ID")
        if "hotel_id" in row:
            references.append((reference, canonical(row["hotel_id"])))
        else:
            references.append((reference, None))
            identifier = row["identifier"]
            if not isinstance(identifier, (Mapping, m.HotelIdentifier)):
                raise ValueError("Expected a hotel identifier")
            identifiers.append(dump(identifier))
    return references, identifiers


def canonical(value: str | None) -> str:
    if not isinstance(value, str) or str(UUID(value)) != value.lower():
        raise ValueError("Invalid canonical hotel ID")
    return value.lower()


class Reconciliation:
    def __init__(self, references: list[tuple[str, str | None]], response: m.ResolveResponse | None):
        expected = sum(key is None for _, key in references)
        results = response.results if response else []
        if response and (not response.request_id.strip() or response.billing is not None):
            raise ValueError("Invalid resolution receipt")
        ordered = {r.input: r for r in results}
        if len(results) != expected or ordered.keys() != set(range(expected)):
            raise ValueError("Resolution results must cover each input exactly once")
        self.request_id = response.request_id if response else None
        self.rows = []
        self.covered: dict[str, tuple[m.HotelCoverage, str]] = {}
        distinct: dict[str, None] = {}
        index = 0
        for reference, key in references:
            result = None
            if key is None:
                result = ordered[index]
                index += 1
                if result.status == "resolved":
                    if result.match is None:
                        raise ValueError("Missing hotel match quality")
                    resolved_id = canonical(result.hotel_id)
                    if result.match in ("exact", "verified"):
                        key = resolved_id
                elif result.match is not None or result.hotel_id is not None:
                    raise ValueError("Unexpected identity on an unresolved row")
            if key:
                distinct[key] = None
            self.rows.append((reference, result, key))
        self.ids = list(distinct)

    def add(self, batch: list[str], response: m.CoverageResponse) -> None:
        if not response.request_id.strip() or response.billing is not None:
            raise ValueError("Invalid coverage receipt")
        by_id = {canonical(r.hotel_id): r for r in response.results}
        if len(response.results) != len(batch) or by_id.keys() != set(batch):
            raise ValueError("Coverage must contain each requested hotel exactly once")
        for key, row in by_id.items():
            self.covered[key] = row, response.request_id

    def results(self) -> list[ReconciledHotel]:
        output = []
        for reference, resolution, key in self.rows:
            coverage, request_id = self.covered[key] if key else (None, None)
            output.append(ReconciledHotel(
                reference, resolution, coverage.model_copy(deep=True) if coverage else None,
                self.request_id if resolution else None, request_id,
            ))
        return output
