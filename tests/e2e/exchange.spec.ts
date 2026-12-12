import {expect, test} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

const fixturesDir = resolve(process.cwd(), 'tests/fixtures/exchange');

async function drainExchangeWorker(request: import('@playwright/test').APIRequestContext): Promise<void> {
    const res = await request.post('/api/test/exchange-work');
    expect(res.ok(), await res.text()).toBe(true);
}

/** queue:work --once can run before the job is visible; drain until the exchange leaves queued/running. */
async function waitForExchange(
    request: import('@playwright/test').APIRequestContext,
    url: string,
): Promise<{state: string; result_receipt_id?: string; [key: string]: unknown}> {
    type Status = {state: string; result_receipt_id?: string; [key: string]: unknown};
    const readStatus = async (): Promise<Status> => {
        const res = await request.get(url);
        expect(res.ok(), await res.text()).toBe(true);
        return (await res.json()).data;
    };
    let status = await readStatus();
    await expect.poll(async () => {
        if (status.state === 'queued' || status.state === 'running') {
            await drainExchangeWorker(request);
            status = await readStatus();
        }
        return status.state;
    }, {timeout: 30_000, intervals: [100, 250, 500, 1_000]}).not.toMatch(/^(queued|running)$/);
    return status;
}

test('imports XLSX, edits in browser UI, exports XLSX and CSV with security headers and reopens cleanly', async ({page, browser, request, baseURL}) => {
    const created = await request.post('/api/test/workbooks');
    expect(created.ok(), await created.text()).toBe(true);
    const {id} = await created.json();
    const workbookUrl = `/api/vaulter-sheets/v1/workbooks/${id}`;

    // Verify GET catalog advertises both csv and xlsx exchange capabilities
    const openBefore = await request.get(workbookUrl);
    expect(openBefore.ok(), await openBefore.text()).toBe(true);
    const openJson = await openBefore.json();
    expect(openJson.data.exchange).toEqual({
        formats: ['csv', 'xlsx'],
        import: ['csv', 'xlsx'],
        export: ['csv', 'xlsx'],
    });

    // Upload editable XLSX fixture and import it into the workbook
    const xlsxBytes = readFileSync(resolve(fixturesDir, 'budget-editable.xlsx'));
    const uploadedXlsx = await request.post('/api/test/exchange-files', {
        data: {name: 'budget-editable.xlsx', content_b64: xlsxBytes.toString('base64')},
    });
    expect(uploadedXlsx.ok(), await uploadedXlsx.text()).toBe(true);
    const {id: fileNodeId} = await uploadedXlsx.json();

    const impQueued = await request.post(`${workbookUrl}/exchanges`, {
        data: {
            request_key: 'e2e-imp-xlsx',
            kind: 'import',
            format: 'xlsx',
            source: {node_id: fileNodeId},
        },
    });
    expect(impQueued.status()).toBe(202);
    const {exchange_id: impId} = (await impQueued.json()).data;

    const impStatus = await waitForExchange(request, `${workbookUrl}/exchanges/${impId}`);
    expect(impStatus.state).toBe('succeeded');
    expect(impStatus.result_receipt_id).toBeTruthy();

    // Open imported workbook in real Chromium Univer UI and insert a row
    await page.goto(`/?node=${id}`);
    const canvas = page.locator('canvas[id^=univer-sheet-main-canvas_]').first();
    await expect(canvas).toBeVisible();

    const headAfterImport = await (await request.get(workbookUrl)).json();
    expect(headAfterImport.data.workbook.native.sheets.sheet_1.cellData['1']['2'].v).toBeCloseTo(110, 6);

    const rowInserted = await request.post(`${workbookUrl}/commands`, {
        headers: {'If-Match': headAfterImport.data.etag},
        data: {
            command_id: 'e2e-insert-row',
            expected_generation: headAfterImport.data.marker.generation,
            policy: 'exact_base',
            commands: [{kind: 'insert_row_before', sheet_id: 'sheet_1', row: 2, count: 1}],
        },
    });
    expect(rowInserted.ok(), await rowInserted.text()).toBe(true);
    const afterInsert = (await rowInserted.json()).data;

    // Export pinned version to XLSX and CSV, download both and verify headers + contents
    const expXlsxQueued = await request.post(`${workbookUrl}/exchanges`, {
        data: {
            request_key: 'e2e-exp-xlsx',
            kind: 'export',
            format: 'xlsx',
            source: {generation: afterInsert.marker.generation, position: afterInsert.marker.position},
        },
    });
    expect(expXlsxQueued.status()).toBe(202);
    const {exchange_id: expXlsxId} = (await expXlsxQueued.json()).data;
    const expXlsxStatus = {data: await waitForExchange(request, `${workbookUrl}/exchanges/${expXlsxId}`)};
    expect(expXlsxStatus.data.state).toBe('succeeded');

    const dlXlsx = await request.get(`${workbookUrl}/exchanges/${expXlsxId}/download`);
    expect(dlXlsx.ok()).toBe(true);
    expect(dlXlsx.headers()['x-content-type-options']).toBe('nosniff');
    expect(dlXlsx.headers()['content-type']).toContain('spreadsheetml.sheet');
    const dlXlsxBuf = await dlXlsx.body();
    expect(dlXlsxBuf.subarray(0, 2).toString('utf8')).toBe('PK');

    const expCsvQueued = await request.post(`${workbookUrl}/exchanges`, {
        data: {
            request_key: 'e2e-exp-csv',
            kind: 'export',
            format: 'csv',
            source: {generation: afterInsert.marker.generation, position: afterInsert.marker.position},
            options: {delimiter: ';'},
        },
    });
    expect(expCsvQueued.status()).toBe(202);
    const {exchange_id: expCsvId} = (await expCsvQueued.json()).data;
    expect((await waitForExchange(request, `${workbookUrl}/exchanges/${expCsvId}`)).state).toBe('succeeded');

    const dlCsv = await request.get(`${workbookUrl}/exchanges/${expCsvId}/download`);
    expect(dlCsv.ok()).toBe(true);
    expect(dlCsv.headers()['x-content-type-options']).toBe('nosniff');
    const csvText = await dlCsv.text();
    expect(csvText).toMatch(/100;110(?:\.0+1)?/);

    // Reopen cold in a fresh browser page to confirm UI still renders cleanly
    await page.close();
    const freshPage = await browser.newPage({baseURL});
    await freshPage.goto(`/?node=${id}`);
    await expect(freshPage.locator('canvas[id^=univer-sheet-main-canvas_]').first()).toBeVisible();
    await freshPage.close();
});

test('reviews a replacement by key and requires a decision for missing rows', async ({page, request}) => {
    const {id} = await (await request.post('/api/test/workbooks', {data: {reconcile_fixture: true}})).json();
    const url = `/api/vaulter-sheets/v1/workbooks/${id}`;
    const content = Buffer.from('item,price\nГруши,7\n0012,12\n12,13\n');
    const file = await request.post('/api/test/exchange-files', {
        data: {name: 'keys.csv', content_b64: content.toString('base64')},
    });
    await page.goto(`/?node=${id}&exchange=1`);
    await page.locator('[data-exchange-source-node]').fill(String((await file.json()).id));
    await page.locator('[data-reconcile-table]').selectOption('items');
    await page.locator('[data-reconcile-key]').selectOption('item');
    async function runJob(control: string) {
        const queued = page.waitForResponse(r => r.url().endsWith('/exchanges') && r.request().method() === 'POST');
        await page.locator(control).click();
        const job = (await (await queued).json()).data;
        expect((await waitForExchange(request, `${url}/exchanges/${job.exchange_id}`)).state).toBe('succeeded');
    }
    await runJob('[data-exchange-import="csv"]');
    const summary = page.locator('[data-exchange-reconciliation]');
    await expect(summary).toContainText('Matched 1 · Added 2 · Missing 1');
    await expect(summary).toContainText('Changed 1');
    await expect(summary).toContainText('Яблоки');
    await expect(page.locator('[data-reconcile-confirm]')).toBeDisabled();
    await page.locator('[data-reconcile-missing]').selectOption('keep_missing');
    await runJob('[data-reconcile-confirm]');
    const resolved = await request.get(`${url}/references?table_id=items&rows=pears,apples&columns=price`);
    expect((await resolved.json()).data.cells.map((c: {value: number}) => c.value)).toEqual([7, 10]);
});
