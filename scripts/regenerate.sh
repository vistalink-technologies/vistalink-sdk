#!/usr/bin/env bash
# Regenerate the TypeScript types, the CLI operation table and the Python
# models from the published spec, or an explicitly selected preview document.
# A selected document never replaces spec/openapi.v2.json or changes package versions.
#
#   scripts/regenerate.sh            # generate only
#   scripts/regenerate.sh --test     # generate, build, typecheck, test
#   scripts/regenerate.sh --spec PATH [--test]  # generate against an alternate document
#   scripts/regenerate.sh --sdk-preview [--test]      # use package + Expedia preview overlays
#   scripts/regenerate.sh --package-preview [--test]  # compatibility alias for --sdk-preview
#
# Needs: node 20+ with corepack/pnpm, python 3.10+ and uv (or a ready
# packages/python/.venv with the dev extra).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

SPEC="spec/openapi.v2.json"
CUSTOM_SPEC=0
PREVIEW_SPEC_TMP=""
if [ "${1:-}" = "--sdk-preview" ] || [ "${1:-}" = "--package-preview" ]; then
  shift
  CUSTOM_SPEC=1
  PREVIEW_SPEC_TMP="$(mktemp -t vistalink-sdk-preview)"
  cleanup_preview_spec() {
    python3 -c 'from pathlib import Path; import sys; Path(sys.argv[1]).unlink(missing_ok=True)' "$PREVIEW_SPEC_TMP"
  }
  trap cleanup_preview_spec EXIT
  python3 scripts/build-package-preview-spec.py --output "$PREVIEW_SPEC_TMP"
  SPEC="$PREVIEW_SPEC_TMP"
elif [ "${1:-}" = "--spec" ]; then
  [ -n "${2:-}" ] || { echo "--spec requires a path" >&2; exit 2; }
  SPEC="$2"
  shift 2
  CUSTOM_SPEC=1
fi
TEST_ARG="${1:-}"
if [ -n "$TEST_ARG" ] && [ "$TEST_ARG" != "--test" ]; then
  echo "unknown argument: $TEST_ARG" >&2
  exit 2
fi
SPEC="$(python3 -c 'from pathlib import Path; import sys; print(Path(sys.argv[1]).resolve())' "$SPEC")"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["openapi"].startswith("3.1"), d["openapi"]; print("spec", d["info"]["version"], len(d["paths"]), "paths")' "$SPEC"

if [ "$CUSTOM_SPEC" = 0 ]; then
  python3 scripts/sync_versions.py
else
  echo "using SDK preview spec; preserving package versions"
fi

pnpm install --frozen-lockfile >/dev/null
export VISTALINK_OPENAPI_SPEC="$SPEC"
pnpm --filter @vistalink/api run generate
pnpm --filter @vistalink/cli run generate

PYDIR=packages/python
if [ ! -x "$PYDIR/.venv/bin/python" ]; then
  uv venv -q -p 3.12 "$PYDIR/.venv"
  uv pip install -q -p "$PYDIR/.venv/bin/python" -e "$PYDIR[dev]"
fi
"$PYDIR/scripts/generate.sh"

if [ "$TEST_ARG" = "--test" ]; then
  pnpm --filter @vistalink/api run typecheck
  pnpm --filter @vistalink/api run test
  pnpm --filter @vistalink/api run build
  pnpm --filter @vistalink/cli run typecheck
  pnpm --filter @vistalink/cli run test
  pnpm --filter @vistalink/cli run build
  pnpm --filter vistalink run test
  (cd "$PYDIR" && .venv/bin/pytest -q)
fi
echo "regenerated from $SPEC"
