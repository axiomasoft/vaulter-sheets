import assert from 'node:assert/strict';
import test from 'node:test';
import {createHostWorkbooksClient} from '../src/api/hostWorkbooks.ts';
import {WorkbookApiError} from '../src/api/workbooks.ts';

test('hostWorkbooks allows open and submit for native WorkbookV2 without converter', async () => {
    let exchangeCalled = false;
    const client = createHostWorkbooksClient(
        {
            openWorkbook: async ({resourceId}) => ({
                workbook: {
                    format_version: 2,
                    profile: {id: 'univer-oss-basic-1', engine: '@univerjs/core@1.5.2', plugins: []},
                    native: {id: resourceId},
                    tables: [],
                },
                marker: {generation: 3, position: 0, sha256: 'a'.repeat(64)},
                etag: 'etag-3',
                commands: ['set_number'],
            }),
            submitCommand: async (_desc, intent, etag) => {
                assert.equal(intent.command_id, 'op-price-17');
                assert.equal(intent.expected_generation, 3);
                assert.equal(etag, 'etag-3');
                return {
                    state: 'committed',
                    command_id: intent.command_id,
                    receipt_id: 'rcpt-1',
                    marker: {generation: 3, position: 1, sha256: 'b'.repeat(64)},
                    etag: 'etag-4',
                };
            },
            commandStatus: async (_desc, commandId) => ({
                state: 'committed',
                command_id: commandId,
                receipt_id: 'rcpt-1',
                marker: {generation: 3, position: 1, sha256: 'b'.repeat(64)},
                etag: 'etag-4',
            }),
            registerExchange: async () => {
                exchangeCalled = true;
                throw new Error('should not be called');
            },
        },
        {
            workspaceId: 'ws-1',
            capabilities: {calculate: true, importXlsx: false, exportXlsx: false, importCsv: false, exportCsv: false},
        },
    );

    const opened = await client.open('node-1');
    assert.equal(opened.marker.generation, 3);
    assert.deepEqual(opened.exchange, {formats: [], import: [], export: []});

    const receipt = await client.submit(
        'node-1',
        {
            command_id: 'op-price-17',
            expected_generation: 3,
            policy: 'exact_base',
            commands: [{kind: 'set_number', sheet_id: 'budget', row: 2, column: 2, expected: {number: 200}, value: 250}],
        },
        opened.etag,
    );
    assert.equal(receipt.state, 'committed');

    await assert.rejects(
        () =>
            client.registerExchange!('node-1', {
                request_key: 'rk-1',
                kind: 'import',
                format: 'xlsx',
                source: {node_id: 'file-1'},
            }),
        (err: unknown) => err instanceof WorkbookApiError && err.status === 501 && err.code === 'capability_unavailable',
    );
    assert.equal(exchangeCalled, false);
});
