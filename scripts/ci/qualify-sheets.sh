#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

FIXTURES_ONLY=0
if [[ "${1:-}" == "--fixtures-only" ]]; then
    FIXTURES_ONLY=1
fi

echo "==> SH10 qualification: verifying exchange fixtures, manifest, and provenance"
node -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(process.cwd(), "tests/fixtures/exchange");
const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
const provenance = JSON.parse(fs.readFileSync(path.join(dir, "provenance.json"), "utf8"));

const walk = (root) => {
  const out = [];
  for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(xlsx|csv)$/.test(entry.name)) out.push(path.relative(dir, full).replaceAll("\\", "/"));
  }
  return out.sort();
};

const actual = walk(dir);
const mNames = manifest.fixtures.map((f) => f.name).sort();
const pNames = provenance.files.map((f) => f.name).sort();

if (JSON.stringify(actual) !== JSON.stringify(mNames)) {
  console.error("manifest.json mismatch with disk fixtures:", {actual, mNames});
  process.exit(1);
}
if (JSON.stringify(actual) !== JSON.stringify(pNames)) {
  console.error("provenance.json mismatch with disk fixtures:", {actual, pNames});
  process.exit(1);
}

const byProv = new Map(provenance.files.map((f) => [f.name, f]));
for (const f of manifest.fixtures) {
  const p = byProv.get(f.name);
  const sha = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f.name))).digest("hex");
  if (sha !== f.sha256 || sha !== p.sha256) {
    console.error("SHA-256 mismatch for", f.name, {sha, manifest: f.sha256, provenance: p.sha256});
    process.exit(1);
  }
}

console.log(`Verified ${actual.length} exchange fixtures against manifest.json and provenance.json.`);
'

if [[ "${FIXTURES_ONLY}" == "1" ]]; then
    exit 0
fi

echo "==> SH10 qualification: full suite"
npm run typecheck --workspaces --if-present
npm test -w @vaulter/sheets-runtime
npm test -w @vaulter/sheets-realtime
npm test -w @vaulter/sheets-vue
npm test -w @vaulter/sheets-tiptap
bash scripts/ci/workbook-contract.sh
bash scripts/ci/exchange.sh
bash scripts/ci/package-consumers.sh
bash scripts/ci/realtime.sh
bash scripts/ci/reference.sh
bash scripts/ci/office-sheets.sh
