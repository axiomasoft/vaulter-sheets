#!/usr/bin/env bash
set -euo pipefail

# Build two standalone private archives (PHP zip + npm tgz) and verify them in a clean
# temporary consumer installed on top of vaulter:
#   - PHP: Composer versions, activation, snapshot commands and rich text (--php-only)
#   - Vue: import VaulterSpreadsheet from packed @vaulter/sheets-vue tarball

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VAULTER_DIR="$(cd "${VAULTER_DIR:-${ROOT_DIR}/../vaulter}" && pwd)"
PACKMAN_DIR="${PACKMAN_DIR:-$(cd "${ROOT_DIR}/../packman" && pwd)}"
ARCHIVE_DIR="${ARCHIVE_DIR:-${ROOT_DIR}/build/archives}"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/vaulter-sheets-consumer.XXXXXX")"

cleanup() {
    rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

mkdir -p "${ARCHIVE_DIR}"
ARCHIVE_DIR="$(cd "${ARCHIVE_DIR}" && pwd)"

echo "==> Verifying PHP archives in clean consumers"
(cd "${ROOT_DIR}" && npm run build --workspace @vaulter/sheets-runtime)
python3 "${ROOT_DIR}/scripts/ci/php-consumers.py" "${VAULTER_DIR}" "${PACKMAN_DIR}" "${ARCHIVE_DIR}"
if [[ "${1:-}" == "--php-only" ]]; then
    exit 0
fi

echo "==> Building and packing npm archive (@vaulter/sheets-vue)"
if [[ ! -d "${VAULTER_DIR}/node_modules" ]]; then
    (cd "${VAULTER_DIR}" && npm ci --no-audit --no-fund)
fi
(cd "${VAULTER_DIR}/packages/vue" && npm run build)

# Recreate the lockfile's sibling layout with the Vaulter checkout built above.
SHEETS_BUILD="${WORK_DIR}/sheets"
mkdir -p "${SHEETS_BUILD}"
ln -s "${VAULTER_DIR}" "${WORK_DIR}/vaulter"
tar -C "${ROOT_DIR}" --exclude=packages/vue/node_modules --exclude=packages/vue/dist --exclude=packages/realtime/node_modules --exclude=packages/runtime/node_modules \
    -cf - package.json package-lock.json patches scripts/patch-univer.mjs packages/vue packages/runtime/package.json packages/runtime/dist packages/runtime/tsconfig.json packages/realtime/package.json packages/realtime/dist packages/realtime/tsconfig.json packages/tiptap/package.json | tar -C "${SHEETS_BUILD}" -xf -
(cd "${SHEETS_BUILD}" && npm ci --no-audit --no-fund)
if [[ ! "${SHEETS_BUILD}/node_modules/@vaulter/vue" -ef "${VAULTER_DIR}/packages/vue" ]]; then
    printf 'Expected @vaulter/vue to link to %s\n' "${VAULTER_DIR}/packages/vue" >&2
    exit 1
fi
(cd "${SHEETS_BUILD}/packages/vue" && npm run build)
NPM_TGZ_NAME="$(cd "${SHEETS_BUILD}/packages/vue" && npm pack --pack-destination "${ARCHIVE_DIR}" | tail -n 1)"
NPM_TGZ="${ARCHIVE_DIR}/${NPM_TGZ_NAME}"
echo "    Created ${NPM_TGZ}"

echo "==> Verifying npm archive in clean consumer"
VUE_CONSUMER="${WORK_DIR}/vue-consumer"
mkdir -p "${VUE_CONSUMER}"
VAULTER_VUE_TGZ_NAME="$(cd "${VAULTER_DIR}/packages/vue" && npm pack --pack-destination "${WORK_DIR}" | tail -n 1)"
cat > "${VUE_CONSUMER}/package.json" <<JSON
{
  "name": "test-vaulter-sheets-vue-consumer",
  "private": true,
  "type": "module",
  "dependencies": {
    "@vaulter/vue": "file:${WORK_DIR}/${VAULTER_VUE_TGZ_NAME}",
    "@vaulter/sheets-vue": "file:${NPM_TGZ}",
    "vue": "^3.5.42"
  },
  "devDependencies": {
    "@vue/test-utils": "^2.4.6",
    "happy-dom": "^20.10.6"
  }
}
JSON

(cd "${VUE_CONSUMER}" && npm install --no-audit --no-fund)
cat > "${VUE_CONSUMER}/verify.mjs" <<'MJS'
import { Window } from 'happy-dom';

const win = new Window();
globalThis.window = win;
globalThis.document = win.document;
globalThis.HTMLElement = win.HTMLElement;
globalThis.SVGElement = win.SVGElement;
globalThis.Element = win.Element;
globalThis.Node = win.Node;
globalThis.MutationObserver = win.MutationObserver;

const { defineComponent, h, ref } = await import('vue');
const { flushPromises, mount } = await import('@vue/test-utils');
const { VaulterPlugin, createVaulterClient, useViewerRegistry } = await import('@vaulter/vue');
const { VaulterSpreadsheet, SPREADSHEET_VIEWER_KEY } = await import('@vaulter/sheets-vue');

if (!VaulterSpreadsheet || SPREADSHEET_VIEWER_KEY !== 'vaulter/univer') {
  throw new Error('Failed to import VaulterSpreadsheet or SPREADSHEET_VIEWER_KEY from @vaulter/sheets-vue');
}

let loadCount = 0;
const client = createVaulterClient();
const workbookClient = {
  async open(id) {
    loadCount += 1;
    return {
      workbook: {format_version: 2, native: {id: 'wb1', name: `Budget v${loadCount}`}, profile: {}, tables: []},
      marker: {generation: 0, position: loadCount, sha256: 'a'.repeat(64)},
      etag: `"${id}.0.${loadCount}"`,
      commands: ['set_number'],
    };
  },
};

const sheetNode = {
  id: '20',
  drive_id: '1',
  parent_id: null,
  kind: 'document',
  name: 'Budget',
  mime: 'application/vnd.vaulter.document+json',
  extension: null,
  size_bytes: 0,
  version: 1,
  etag: '"20.0.1"',
  path: '/Budget',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  trashed_at: null,
  abilities: {
    view: true, download: true, comment: true, edit: true,
    create: true, move: true, copy: true, trash: true,
    restore: true, share: true, manage: true, delete: true,
  },
  presentation: {
    handler: null,
    document_type: 'vaulter/spreadsheet',
    type_available: true,
    viewer: { key: SPREADSHEET_VIEWER_KEY, props: {} },
    capabilities: {
      editable: true, previewable: true, downloadable: false,
      thumbnailable: false, collaborative: false,
    },
  },
};

let resolvedViewer = null;
const viewerRef = ref(null);

const Host = defineComponent({
  setup() {
    const registry = useViewerRegistry();
    resolvedViewer = registry.resolve(SPREADSHEET_VIEWER_KEY);
    return () => {
      if (!resolvedViewer) return null;
      return h(
        resolvedViewer,
        { node: sheetNode, workbookClient, ref: viewerRef },
        {
          default: ({ workbook }) => h('pre', { class: 'wb' }, JSON.stringify(workbook)),
        },
      );
    };
  },
});

const wrapper = mount(Host, {
  global: {
    plugins: [
      [VaulterPlugin, { client, viewers: { [SPREADSHEET_VIEWER_KEY]: VaulterSpreadsheet } }],
    ],
  },
});

await flushPromises();

if (resolvedViewer !== VaulterSpreadsheet) {
  throw new Error('VaulterPlugin viewer registry did not resolve SPREADSHEET_VIEWER_KEY to VaulterSpreadsheet');
}
if (loadCount !== 1 || !wrapper.get('.wb').text().includes('Budget v1')) {
  throw new Error(`Initial workbook load failed: loadCount=${loadCount}, text=${wrapper.html()}`);
}

await viewerRef.value.load();
await flushPromises();

if (loadCount !== 2 || !wrapper.get('.wb').text().includes('Budget v2')) {
  throw new Error(`Workbook reload failed: loadCount=${loadCount}, text=${wrapper.html()}`);
}

console.log('OK: @vaulter/sheets-vue tarball imported, resolved via VaulterPlugin, mounted default slot, and reloaded workbook');
MJS
(cd "${VUE_CONSUMER}" && node verify.mjs)

echo "==> All consumer archive checks PASSED."
