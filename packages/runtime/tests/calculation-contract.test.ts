import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {parseRuntimeLimits} from '../src/limits.ts';
import {WIRE_PROFILE} from '../src/profile.ts';
import {sha256Canonical} from '../src/protocol.ts';
import {createRuntimeHttpServer} from '../src/server.ts';

function load(path: string) {
    return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
}

test('CLI and HTTP calculate the same workbook and reject every mismatched typed batch', async () => {
    const input = load('./fixtures/apply-request.json');
    const fixture = load('./fixtures/calculation-contract.json');
    const example = load('../../../examples/workbook.json');
    assert.deepEqual(input.workbook.profile, WIRE_PROFILE);
    assert.equal(input.base.sha256, sha256Canonical(input.workbook));
    assert.equal(input.commands[0].value, example.steps[1].value);
    assert.equal(input.commands[0].expected.number, example.steps[1].target.expectedNumber);
    assert.equal(fixture.expected.detail, example.steps[1].expect['Detail!D3']);
    assert.equal(fixture.expected.summary, example.steps[1].expect['Summary!B2']);
    const {summary, detail} = input.workbook.native.sheets;
    summary.cellData[1][1].v = fixture.stale_summary;
    detail.cellData[4] = fixture.row5;
    input.workbook.tables = [fixture.table];
    input.base.sha256 = sha256Canonical(input.workbook);
    assert.equal(input.base.sha256, fixture.base_sha256);

    const handle = createRuntimeHttpServer({
        token: 'test-token', limits: parseRuntimeLimits(),
        poolConfig: {maxWorkers: 1, maxQueue: 4, recycleEvery: 50, timeoutMs: 20_000, gzipMinBytes: 16_384},
    });
    await new Promise<void>(resolve => handle.server.listen(0, '127.0.0.1', resolve));
    try {
        await handle.readyPromise;
        const {port} = handle.server.address() as AddressInfo;
        const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
        const exchange = async (request: unknown) => {
            const body = JSON.stringify(request) + '\n';
            const child = spawnSync(process.execPath, [cli], {input: body, encoding: 'utf8', timeout: 20_000});
            assert.equal(child.status, 0, child.stderr);
            const response = await fetch(`http://127.0.0.1:${port}/v1/operations`, {
                method: 'POST', headers: {Authorization: 'Bearer test-token', 'Content-Type': 'application/json'}, body,
            });
            assert.equal(response.status, 200);
            const result = JSON.parse(child.stdout);
            assert.deepEqual(await response.json(), result);
            return result;
        };

        const read = {...input, operation: 'read', commands: undefined,
            selector: {ranges: [{sheet_id: 'summary', range: 'B2'}, {sheet_id: 'detail', range: 'A5:F5'}]}};
        const before = await exchange(read);
        assert.equal(before.ok, true);
        assert.deepEqual(before.calculation, {state: 'ready', source_sha256: fixture.base_sha256});
        assert.equal(before.data.ranges[0].cells[0].value, example.steps[0].expect['Summary!B2']);
        for (const range of before.data.ranges) {
            for (const cell of range.cells) assert.equal(cell.calculated_position, input.base.position);
        }
        const typed = before.data.ranges[1].cells;
        assert.deepEqual(typed.map((cell: {value: unknown}) => cell.value), fixture.calculated);
        assert.equal(typed[2].formula, fixture.typed_edit.expected[0][2].formula);
        for (const [index, wrong] of fixture.mismatches.entries()) {
            const edit = structuredClone(fixture.typed_edit);
            edit.expected[0][index] = wrong;
            const failed = await exchange({...input, commands: [...input.commands, edit]});
            assert.equal(failed.ok, false);
            assert.equal(failed.error.code, 'precondition_failed');
            assert.equal('workbook' in failed || 'candidate_sha256' in failed, false);
        }
        const accepted = await exchange({...input, commands: [...input.commands, fixture.typed_edit]});
        assert.equal(accepted.ok, true);
        const formatted = await exchange({...input, commands: [fixture.format_edit, ...input.commands]});
        assert.equal(formatted.ok, true);
        assert.equal(formatted.candidate_sha256, fixture.formatted_sha256);
        assert.equal(sha256Canonical(formatted.workbook), fixture.formatted_sha256);
        const result = await exchange(input);
        assert.equal(result.ok, true);
        assert.equal(result.base_sha256, fixture.base_sha256);
        assert.equal(result.candidate_sha256, fixture.candidate_sha256);
        assert.equal(sha256Canonical(result.workbook), fixture.candidate_sha256);
        assert.deepEqual(result.calculation, {state: 'ready', source_sha256: fixture.candidate_sha256});
        assert.deepEqual(result.workbook.profile, WIRE_PROFILE);
        const native = result.workbook.native;
        const amount = native.sheets.detail.cellData[2][3];
        const total = native.sheets.summary.cellData[1][1];
        assert.equal(amount.v, fixture.expected.detail);
        assert.equal(total.v, fixture.expected.summary);
        assert.equal(amount.f, example.sheets[0].cells.D3.formula);
        assert.equal(total.f, example.sheets[1].cells.B2.formula);
        for (const cell of [amount, total]) {
            assert.equal(native.styles[cell.s].n.pattern, fixture.expected.format);
        }
    } finally {
        await handle.close();
    }
});
