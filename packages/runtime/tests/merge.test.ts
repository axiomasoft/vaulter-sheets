import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import test from 'node:test';
import {canonicalize, planWorkbookMerge, type MergePlanInput} from '../src/portable.ts';

interface VectorExpected {
    decision: string;
    reason?: string;
    candidate?: {
        format?: string;
        cells?: Record<string, unknown>;
        styles?: Record<string, unknown>;
        results?: Record<string, unknown>;
        rows?: string[];
        names?: Record<string, string>;
        touched?: string[];
    };
    conflicts: Array<{code: string; location: string}>;
    losses: string[];
    review?: string[];
    dependencies?: string[];
    receiptRevision?: string;
}

interface MergeVector extends MergePlanInput {
    id: string;
    expected: VectorExpected;
}

const vectorsPath = process.env.MG04_VECTORS
    ?? resolve(process.cwd(), '../vaulter/plan/office-next/examples/contracts/MG04.json');

const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8')) as MergeVector[];

test('MG04 vectors file contains all 46 scenarios', () => {
    assert.equal(vectors.length, 46);
});

for (const vector of vectors) {
    test(`MG04 vector ${vector.id}`, () => {
        const beforeBase = canonicalize(vector.base);
        const beforeLocal = canonicalize(vector.local ?? {});
        const beforeRemote = canonicalize(vector.remote ?? {});

        const actual = planWorkbookMerge({
            id: vector.id,
            base: vector.base,
            local: vector.local,
            remote: vector.remote,
        });

        // Invariant: B, L, R must remain immutable after plan.
        assert.equal(canonicalize(vector.base), beforeBase, `${vector.id}: base mutated`);
        assert.equal(canonicalize(vector.local ?? {}), beforeLocal, `${vector.id}: local mutated`);
        assert.equal(canonicalize(vector.remote ?? {}), beforeRemote, `${vector.id}: remote mutated`);

        // Determinism: repeated execution returns identical canonical output.
        const replay = planWorkbookMerge({
            id: vector.id,
            base: vector.base,
            local: vector.local,
            remote: vector.remote,
        });
        assert.equal(canonicalize(replay), canonicalize(actual), `${vector.id}: non-deterministic`);

        const expected = vector.expected;
        assert.equal(actual.decision, expected.decision, `${vector.id}: decision mismatch`);
        assert.deepEqual(actual.conflicts, expected.conflicts, `${vector.id}: conflicts mismatch`);
        assert.deepEqual(actual.losses, expected.losses, `${vector.id}: losses mismatch`);

        if (expected.reason !== undefined) {
            assert.equal(actual.reason, expected.reason, `${vector.id}: reason mismatch`);
        }
        if (expected.review !== undefined) {
            assert.deepEqual(actual.review, expected.review, `${vector.id}: review mismatch`);
        }
        if (expected.dependencies !== undefined) {
            assert.deepEqual(actual.dependencies, expected.dependencies, `${vector.id}: dependencies mismatch`);
        }
        if (expected.receiptRevision !== undefined) {
            assert.equal(actual.receiptRevision, expected.receiptRevision, `${vector.id}: receiptRevision mismatch`);
        }

        if (expected.candidate !== undefined) {
            assert.ok(actual.candidate, `${vector.id}: expected candidate`);
            if (expected.candidate.format !== undefined) {
                assert.equal(actual.candidate.format, expected.candidate.format);
            }
            if (expected.candidate.cells !== undefined) {
                assert.deepEqual(actual.candidate.cells, expected.candidate.cells, `${vector.id}: candidate.cells mismatch`);
            }
            if (expected.candidate.styles !== undefined) {
                assert.deepEqual(actual.candidate.styles, expected.candidate.styles, `${vector.id}: candidate.styles mismatch`);
            }
            if (expected.candidate.results !== undefined) {
                for (const [addr, value] of Object.entries(expected.candidate.results)) {
                    assert.deepEqual(actual.candidate.results?.[addr], value, `${vector.id}: result ${addr} mismatch`);
                }
            }
            if (expected.candidate.rows !== undefined) {
                assert.deepEqual(actual.candidate.rows, expected.candidate.rows, `${vector.id}: candidate.rows mismatch`);
            }
            if (expected.candidate.names !== undefined) {
                assert.deepEqual(actual.candidate.names, expected.candidate.names, `${vector.id}: candidate.names mismatch`);
            }
            if (expected.candidate.touched !== undefined) {
                assert.deepEqual(actual.candidate.touched, expected.candidate.touched, `${vector.id}: candidate.touched mismatch`);
            }
        }
    });
}

test('MG04-01 joint total 390 is recalculated and never emitted as a literal command', () => {
    const vector = vectors.find(v => v.id === 'MG04-01-disjoint');
    assert.ok(vector);
    const actual = planWorkbookMerge(vector);
    assert.equal(actual.decision, 'merge');
    const commands = actual.candidate?.commands ?? [];
    assert.equal(commands.length, 1);
    assert.deepEqual(commands[0], {
        kind: 'set_number',
        sheet_id: 'E',
        row: 2,
        column: 2,
        expected: {number: 2},
        value: 3,
    });
    assert.ok(!commands.some(c => 'value' in c && c.value === 390));
    assert.deepEqual(actual.candidate?.results?.['E!D2'], {number: 390});
    assert.deepEqual(actual.candidate?.results?.['T!B2'], {number: 390});
});
