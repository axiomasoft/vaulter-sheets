import {FUniver} from '@univerjs/core/facade';
import {WorkbookRoomClient} from '../../../packages/realtime/src/client.ts';
import {mountWorkbook} from '../../../packages/vue/src/editor/mountWorkbook.ts';

const now = () => performance.now();
const check = (ok, reason) => { if (!ok) throw new Error(reason); };
const sheets = node => '/api/vaulter-sheets/v1/workbooks/' + node;
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const engines = [];
let created = 0;
let disposed = 0;

export function lifetime() {
    return {
        created, disposed, alive: engines.filter(ref => ref.deref()).length,
        canvases: document.querySelectorAll('canvas[id^="univer-sheet-main-canvas"]').length,
    };
}

// Independent of plugin-generated style ids. The runner compares every filled cell, including
// formula caches outside the viewport. An unchanged total alone would miss lost dependencies.
function validate(book, spec, price) {
    const {detail, summary} = book.native.sheets;
    const rows = detail.cellData;
    const stride = spec.sparse ? 4 : 1;
    const dependent = spec.cells * spec.percent / 100 - 2;
    const total = 20 + 3 * price;
    check(['Товар', 'Количество', 'Цена', 'Сумма'].every((value, i) => rows[0][i].v === value)
        && rows[1][0].v === 'Яблоки' && rows[1][1].v === 2 && rows[1][2].v === 10
        && rows[1][3].f === '=B2*C2' && rows[1][3].v === 20 && rows[2][0].v === 'Груши'
        && rows[2][1].v === 3 && summary.cellData[1][0].v === 'Итого', 'Base cells changed');
    const line = rows[2][3];
    const aggregate = summary.cellData[1][1];
    check(rows[2][2].v === price && line.f === '=B3*C3' && line.v === 3 * price, 'C3/D3 diverged');
    check(aggregate.f === '=SUM(Detail!D2:D3)' && aggregate.v === total, 'Summary diverged');
    for (const cell of [rows[1][3], line, aggregate]) {
        const style = typeof cell.s === 'string' ? book.native.styles[cell.s] : cell.s;
        check(style?.n?.pattern === '0.00', 'Number format lost');
    }
    const count = [detail, summary].reduce((n, sheet) => n + Object.values(sheet.cellData).reduce(
        (sum, row) => sum + Object.values(row).filter(cell => cell?.v != null || cell?.f).length, 0), 0);
    check(count === spec.cells, 'Filled cell count changed: ' + count);
    for (let i = 0; i < spec.cells - 14; i++) {
        const cell = rows[3 + Math.floor(i / 100) * stride]?.[(i % 100) * stride];
        check(i < dependent ? cell?.v === price + i && cell.f === '=C3+' + i
            : cell?.v === i && !cell.f, 'Cell mismatch at sample ' + i);
    }
    return total;
}

async function download(url) {
    const start = now();
    const response = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(60000)});
    check(response.ok, 'GET ' + url + ' returned ' + response.status);
    const headers = now();
    const buffer = await response.arrayBuffer();
    const received = now();
    const data = JSON.parse(new TextDecoder().decode(buffer)).data;
    const parsed = now();
    return {data, start, metrics: {
        responseBytes: buffer.byteLength, headersMs: headers - start, downloadMs: received - headers,
        parseMs: parsed - received, requestMs: parsed - start,
    }};
}

export async function open({node, spec, price, digest}) {
    const {data, start, metrics} = await download(sheets(node));
    const {workbook, marker} = data;
    check(marker.sha256 === digest, 'Cold open returned a different marker');
    const container = document.createElement('div');
    container.style.cssText = 'width:1080px;height:680px';
    document.body.append(container);
    let api, applied, mounted, firstPaint, summaryPaint;
    const original = FUniver.newAPI;
    const draw = CanvasRenderingContext2D.prototype.fillText;
    const line = (price * 3).toFixed(2);
    const total = (price * 3 + 20).toFixed(2);
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
        const result = draw.call(this, text, ...args);
        if (String(text) === line) firstPaint ??= now();
        if (String(text) === total) summaryPaint ??= now();
        return result;
    };
    FUniver.newAPI = function (instance) {
        created++;
        engines.push(new WeakRef(instance));
        const dispose = instance.dispose.bind(instance);
        instance.dispose = () => {
            const result = dispose();
            disposed++;
            return result;
        };
        api = original.call(this, instance);
        applied = api.getFormula().onCalculationResultApplied(30000).then(now);
        return api;
    };
    const before = now();
    try {
        mounted = mountWorkbook(container, workbook, () => true, () => {}, () => {});
        const started = now();
        FUniver.newAPI = original;
        check(api && applied, 'Univer facade was not observed');
        const calculated = await applied;
        const book = api.getActiveWorkbook();
        const waitPaint = async probe => {
            const until = now() + 20000;
            while (!probe() && now() < until) await frame();
            check(probe(), 'Formatted value never painted');
        };
        await waitPaint(() => firstPaint);
        check(book.getSheetByName('Detail').getRange('D3').getRawValue() === 3 * price, 'Rendered line differs');
        summaryPaint = undefined;
        book.setActiveSheet(book.getSheetByName('Summary'));
        await waitPaint(() => summaryPaint);
        check(book.getActiveSheet().getSheetName() === 'Summary'
            && book.getActiveSheet().getRange('B2').getRawValue() === 20 + 3 * price, 'Rendered total differs');
        book.setActiveSheet(book.getSheetByName('Detail'));
        await frame();
        check(book.getActiveSheet().getSheetName() === 'Detail', 'Cannot switch back to Detail');
        const heapSampleBytes = performance.memory.usedJSHeapSize;
        // The editor mounts a clone. Verify its saved state independently of the downloaded snapshot.
        validate(workbook, spec, price);
        const mountedTotal = validate({native: book.save()}, spec, price);
        return {...metrics, mountMs: started - before, calculationBarrierMs: calculated - started,
            firstRangeMs: firstPaint - before, openThroughPaintMs: firstPaint - start,
            heapSampleBytes, total: mountedTotal};
    } finally {
        FUniver.newAPI = original;
        CanvasRenderingContext2D.prototype.fillText = draw;
        mounted?.dispose();
        container.remove();
    }
}

export async function range({node, price}) {
    const {data, metrics} = await download(sheets(node) + '/ranges?sheet_id=summary&range=B2');
    check(data[0].cells.length === 1 && data[0].cells[0].value === 20 + 3 * price, 'Small range diverged');
    return {rangeMs: metrics.requestMs, rangeBytes: metrics.responseBytes};
}

let clients;
export async function connect({node, endpoint}) {
    clients = [1, 2].map(actor => {
        const peer = {};
        peer.client = new WorkbookRoomClient({
            async session() {
                const session = await fetch(sheets(node) + '/realtime/session', {
                    method: 'POST', headers: {'X-Fixture-Actor': String(actor)},
                });
                check(session.ok, 'Session refused');
                const {data} = await session.json();
                data.endpoint = new URL(new URL(data.endpoint).pathname, endpoint).href;
                return data;
            },
            onState(state) {
                if (peer.seq !== state.seq) peer.received = now();
                peer.seq = state.seq;
                peer.state = state;
            },
            onReceipt(receipt) {
                peer.ack = now();
                peer.receipt = receipt;
            },
            onConflict(_, code) { peer.failure = code; },
        });
        peer.client.connect();
        return peer;
    });
    const until = now() + 30000;
    while (!clients.every(peer => peer.state) && now() < until) await frame();
    const [a, b] = clients;
    check(a.state && b.state && a.seq === b.seq && a.state.marker.sha256 === b.state.marker.sha256,
        'Peers failed to open the same room');
}

export async function edit({spec, price, previous}) {
    const [writer, watcher] = clients;
    const expected = writer.seq + 1;
    const start = now();
    const id = writer.client.submit([{
        kind: 'set_number', sheet_id: 'detail', row: 3, column: 3, value: price, expected: {number: previous},
    }], 'rebase_cells');
    while (writer.receipt?.command_id !== id || watcher.seq !== expected || writer.seq !== expected) {
        check(!writer.failure, writer.failure);
        check(now() - start < 60000, 'Timed out waiting for ACK and both room states');
        await frame();
    }
    const {marker, seq, receipt_id} = writer.receipt;
    check(receipt_id && seq === expected && clients.every(peer => peer.state.marker.sha256 === marker.sha256),
        'Receipt or room marker mismatch');
    for (const peer of clients) validate(peer.state.workbook, spec, price);
    return {ackMs: writer.ack - start, deliveryMs: watcher.received - start, seq,
        digest: marker.sha256, total: 20 + 3 * price};
}

export function disconnect() {
    for (const peer of clients) peer.client.close();
    clients = undefined;
}
