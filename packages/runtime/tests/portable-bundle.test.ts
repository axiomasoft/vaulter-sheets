import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const runtimeRoot = resolve(testDir, '..');

const FORBIDDEN_SPECIFIERS = /^node:|^(fs|path|crypto|module|child_process|worker_threads|os|stream|buffer)$/;
const FORBIDDEN_GLOBALS = [
    /(?<!\.)\bprocess\b(?!\s*:)/,
    /\bBuffer\b/,
    /\brequire\s*\(/,
    /\bsetImmediate\b/,
];

function collectStaticImports(entryFile: string): Map<string, string> {
    const visited = new Map<string, string>();
    const queue = [entryFile];
    while (queue.length > 0) {
        const file = queue.shift()!;
        if (visited.has(file)) continue;
        const source = readFileSync(file, 'utf8');
        visited.set(file, source);
        const importRe = /(?:import|export)\s+(?!type\s)(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
        for (const match of source.matchAll(importRe)) {
            const spec = match[1];
            assert.equal(
                FORBIDDEN_SPECIFIERS.test(spec),
                false,
                `forbidden Node import "${spec}" found in ${file}`,
            );
            if (spec.startsWith('.')) {
                const target = resolve(dirname(file), spec);
                if (!visited.has(target)) queue.push(target);
            }
        }
    }
    return visited;
}

test('portable entry point import graph has zero Node built-ins or globals', () => {
    const entry = resolve(runtimeRoot, 'src/portable.ts');
    const files = collectStaticImports(entry);
    assert.ok(files.size >= 6, `expected portable graph to include submodules, got ${files.size}`);
    for (const [file, source] of files) {
        // Strip comments before checking globals.
        const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        for (const pattern of FORBIDDEN_GLOBALS) {
            assert.equal(
                pattern.test(code),
                false,
                `forbidden Node global ${pattern} found in ${file}`,
            );
        }
    }
});

test('runtime package.json exports ./portable', () => {
    const pkg = JSON.parse(readFileSync(resolve(runtimeRoot, 'package.json'), 'utf8')) as {
        exports?: Record<string, string>;
    };
    assert.equal(pkg.exports?.['./portable'], './dist/portable.js');
});
