#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VECTORS="${MG04_VECTORS:-${ROOT_DIR}/../vaulter/plan/office-next/examples/contracts/MG04.json}"

echo "[MG04] Running portable merge planner vectors: ${VECTORS}"
MG04_VECTORS="${VECTORS}" node --test "${ROOT_DIR}/packages/runtime/tests/merge.test.ts"

echo "[MG04] Checking PHP syntax for merge owner files"
php -l "${ROOT_DIR}/packages/sheets/src/Merge/WorkbookMergePlan.php"
php -l "${ROOT_DIR}/packages/sheets/src/Merge/WorkbookMergeOwner.php"
php -l "${ROOT_DIR}/packages/sheets/tests/Feature/WorkbookMergeTest.php"

if [[ -f "${ROOT_DIR}/scripts/ci/workbook-contract.sh" && "${MG04_RUN_PG:-0}" == "1" ]]; then
    echo "[MG04] Running isolated PostgreSQL workbook checks without Collaboration"
    bash "${ROOT_DIR}/scripts/ci/workbook-contract.sh"
fi
