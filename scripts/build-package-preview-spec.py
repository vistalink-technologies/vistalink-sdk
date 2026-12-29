#!/usr/bin/env python3
"""Merge checked-in SDK preview overlays without changing the live spec."""
from __future__ import annotations

import argparse
import copy
import json
from pathlib import Path
from typing import Iterable

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OVERLAYS = (
    ROOT / "spec/previews/package-shopping.overlay.json",
    ROOT / "spec/previews/expedia-rates.overlay.json",
)


def merge(target: dict, patch: dict) -> dict:
    """Recursively merge object fields, replacing scalar and array values."""
    for key, value in patch.items():
        if isinstance(target.get(key), dict) and isinstance(value, dict):
            merge(target[key], value)
        else:
            target[key] = copy.deepcopy(value)
    return target


def build_preview(base_path: Path, overlay_paths: Iterable[Path] | Path | None = None) -> dict:
    base = json.loads(base_path.read_text())
    if not base.get("openapi", "").startswith("3.1"):
        raise ValueError(f"base spec is not OpenAPI 3.1: {base_path}")
    preview = json.loads(json.dumps(base))
    if overlay_paths is None:
        paths = DEFAULT_OVERLAYS
    elif isinstance(overlay_paths, Path):
        paths = (overlay_paths,)
    else:
        paths = tuple(overlay_paths)

    if not paths:
        raise ValueError("at least one SDK preview overlay is required")
    for overlay_path in paths:
        overlay = json.loads(overlay_path.read_text())
        if not overlay.get("paths") and not overlay.get("components", {}).get("schemas"):
            raise ValueError(f"SDK preview overlay is empty: {overlay_path}")

        preview.setdefault("info", {}).update(overlay.get("info", {}))
        existing_tags = {tag["name"] for tag in preview.get("tags", [])}
        for tag in overlay.get("tags", []):
            if tag["name"] not in existing_tags:
                preview.setdefault("tags", []).append(copy.deepcopy(tag))
                existing_tags.add(tag["name"])
        merge(preview.setdefault("paths", {}), overlay.get("paths", {}))
        merge(preview.setdefault("components", {}).setdefault("schemas", {}),
              overlay.get("components", {}).get("schemas", {}))
    return preview


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, default=ROOT / "spec/openapi.v2.json")
    parser.add_argument(
        "--overlay", type=Path, action="append",
        help="overlay to include (repeatable; defaults to package-shopping and Expedia rates)",
    )
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    document = build_preview(args.base, args.overlay)
    args.output.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n")
    print(f"SDK preview spec {document['info']['version']}: {args.output}")


if __name__ == "__main__":
    main()
