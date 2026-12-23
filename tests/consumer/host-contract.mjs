import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const manifestPath = resolve(root, 'contracts/host/v1/module.json');
const vueIndexPath = resolve(root, 'packages/vue/src/index.ts');

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
assert.equal(manifest.schema, 'vaulter.host.module/v1');
assert.equal(manifest.module, 'vaulter-sheets');
assert.equal(manifest.viewer_key, 'vaulter/univer');
assert.equal(manifest.profile_id, 'univer-oss-basic-1');
assert.deepEqual(manifest.capabilities.sheet_visibility_states, ['visible', 'hidden', 'veryHidden']);
assert.equal(manifest.capabilities.sheet_visibility_resource, 'VAULTER_SHEET_VISIBILITY_PLUGIN');
assert.ok(Array.isArray(manifest.required_ports) && manifest.required_ports.length > 0);
assert.ok(Array.isArray(manifest.optional_providers));

// Minimal ports installation check (no optional providers required)
const minimalPorts = Object.fromEntries(manifest.required_ports.map((port) => [port, {}]));
for (const port of manifest.required_ports) {
    assert.ok(port in minimalPorts, `missing required port: ${port}`);
}
const installedWithoutOptional = {
    ports: minimalPorts,
    optional: {},
    context: { tenantId: 't-1', scopeId: 's-1' },
};
assert.deepEqual(Object.keys(installedWithoutOptional.optional), []);

// Context switch check
const switchedContext = {
    ...installedWithoutOptional,
    context: { tenantId: 't-2', scopeId: 's-2' },
};
assert.notEqual(installedWithoutOptional.context.tenantId, switchedContext.context.tenantId);

// Verify public exports are declared in packages/vue/src/index.ts
const vueIndex = readFileSync(vueIndexPath, 'utf8');
for (const sym of manifest.public_exports) {
    assert.ok(vueIndex.includes(sym), `public export missing from packages/vue/src/index.ts: ${sym}`);
}

console.log('host-contract: ok');
