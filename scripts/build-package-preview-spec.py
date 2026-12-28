#!/usr/bin/env python3
"""Merge the checked-in package preview overlay without changing the live spec."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def build_preview(base_path: Path, overlay_path: Path) -> dict:
    base = json.loads(base_path.read_text())
    overlay = json.loads(overlay_path.read_text())
    if not base.get("openapi", "").startswith("3.1"):
        raise ValueError(f"base spec is not OpenAPI 3.1: {base_path}")
    if not overlay.get("paths") or not overlay.get("components", {}).get("schemas"):
        raise ValueError(f"package overlay is empty: {overlay_path}")

    preview = json.loads(json.dumps(base))
    preview.setdefault("info", {}).update(overlay.get("info", {}))
    existing_tags = {tag["name"] for tag in preview.get("tags", [])}
    for tag in overlay.get("tags", []):
        if tag["name"] not in existing_tags:
            preview.setdefault("tags", []).append(tag)
    preview.setdefault("paths", {}).update(overlay["paths"])
    preview.setdefault("components", {}).setdefault("schemas", {}).update(overlay["components"]["schemas"])
    return preview


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, default=ROOT / "spec/openapi.v2.json")
    parser.add_argument("--overlay", type=Path, default=ROOT / "spec/previews/package-shopping.overlay.json")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    document = build_preview(args.base, args.overlay)
    args.output.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n")
    print(f"package preview spec {document['info']['version']}: {args.output}")


if __name__ == "__main__":
    main()
