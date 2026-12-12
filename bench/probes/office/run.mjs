import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {cpus, totalmem} from 'node:os';
import {fileURLToPath} from 'node:url';
import {chromium} from '@playwright/test';
import {createRealtimeServer} from '../../../packages/realtime/dist/server.js';
import {processFrame} from '../../../packages/runtime/dist/frame.js';
import {canonicalize, sha256Canonical} from '../../../packages/runtime/dist/protocol.js';
import {parseRuntimeLimits} from '../../../packages/runtime/dist/limits.js';
import {underContention} from './lock.mjs';

const env = process.env;
const dir = env.SHEETS_BENCH_DIR;
const url = env.SHEETS_BROWSER_URL;
assert.ok(env.APP_ENV === 'testing' && env.DB_DATABASE === 'sheets_realtime_test' && dir);
assert.match(env.SHEETS_BENCH_CONTAINER, /^[a-f0-9]{64}$/);
assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
const coldRuns = 3;
const warmRuns = 20;
const soakRuns = 20;
const limits = parseRuntimeLimits();
const launch = () => chromium.launch({
    ...(env.SHEETS_CHROMIUM_EXECUTABLE ? {executablePath: env.SHEETS_CHROMIUM_EXECUTABLE} : {channel: 'chromium'}),
    args: ['--enable-precise-memory-info'],
});
const version = (file, args) => execFileSync(file, args, {encoding: 'utf8'}).trim();
const report = {
    version: 1, started: new Date().toISOString(), status: 'running',
    revision: version('git', ['rev-parse', 'HEAD']), node: process.version,
    php: version('php', ['-r', 'echo PHP_VERSION;']),
    postgres: version('docker', ['exec', env.SHEETS_BENCH_CONTAINER, 'psql', '-XAt',
        '-U', env.DB_USERNAME, '-d', env.DB_DATABASE, '-c', 'SHOW server_version']),
    cpu: cpus()[0]?.model, cpus: cpus().length, memoryBytes: totalmem(),
    limits, coldRuns, warmRuns, soakRuns, cases: [],
};
const save = flag => writeFileSync(env.SHEETS_BENCH_REPORT, JSON.stringify(report, null, 2) + '\n', {flag});
save('wx');

function numbers(samples) {
    const metrics = {};
    for (const key of Object.keys(samples[0])) {
        if (typeof samples[0][key] !== 'number' || ['seq', 'total'].includes(key)) continue;
        const values = samples.map(sample => sample[key]).sort((a, b) => a - b);
        assert.ok(values.every(Number.isFinite), 'Incomplete metric: ' + key);
        const mid = Math.floor(values.length / 2);
        metrics[key] = {
            median: (values[mid] + values[Math.floor((values.length - 1) / 2)]) / 2,
            p95: values[Math.ceil(0.95 * values.length) - 1], peak: values.at(-1),
        };
    }
    return metrics;
}

const trace = name => {
    const path = dir + '/' + name + '.jsonl';
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
};
const call = (page, method, params) => page.evaluate(([key, args]) => window.officeProbe[key](args), [method, params]);
async function pageFor(browser) {
    const page = await browser.newPage({viewport: {width: 1200, height: 800}});
    await page.goto(url + '/realtime.html');
    const module = '/@fs/' + fileURLToPath(new URL('./browser.mjs', import.meta.url)).slice(1);
    await page.evaluate(async path => { window.officeProbe = await import(path); }, module);
    return page;
}

async function request(path, method = 'GET', body, headers = {}) {
    const result = await fetch(url + path, {
        method, headers: {'Content-Type': 'application/json', Accept: 'application/json', ...headers},
        body: JSON.stringify(body), signal: AbortSignal.timeout(60000),
    });
    assert.ok(result.ok, method + ' ' + path + ' returned ' + result.status);
    return {json: await result.json(), etag: result.headers.get('etag')};
}

async function rejectAboveLimit({workbook, marker}) {
    const request = JSON.parse(readFileSync('packages/runtime/tests/fixtures/apply-request.json', 'utf8'));
    const bytes = Buffer.byteLength(canonicalize(workbook));
    assert.equal(sha256Canonical(workbook), marker.sha256);
    const frame = Buffer.from(JSON.stringify({...request, workbook, base: marker}) + '\n');
    const start = performance.now();
    const response = await processFrame(frame, limits.messageBytes, bytes - 1);
    const refusalMs = performance.now() - start;
    assert.equal(response.error?.code, 'limit_exceeded');
    assert.match(response.error.message, /^workbook snapshot exceeds/);
    return {refusalMs, bytes, configuredSnapshotBytes: bytes - 1, error: response.error.code};
}

async function coldOpen(params) {
    const browser = await launch();
    try {
        report.chromium = browser.version();
        const page = await pageFor(browser);
        const values = await call(page, 'open', params);
        if (process.platform === 'linux') {
            const session = await browser.newBrowserCDPSession();
            const {processInfo} = await session.send('SystemInfo.getProcessInfo');
            const peaks = processInfo.filter(info => info.type === 'renderer').map(info => {
                const file = '/proc/' + info.id + '/status';
                return Number(readFileSync(file, 'utf8').match(/^VmHWM:\s+(\d+)/m)?.[1]) * 1024;
            });
            assert.ok(peaks.some(Number.isFinite), 'Renderer high-water mark unavailable');
            values.rendererPeakBytes = Math.max(...peaks.filter(Number.isFinite));
            await session.detach();
        }
        const life = await call(page, 'lifetime');
        assert.equal(life.created, 1);
        assert.equal(life.disposed, life.created);
        assert.equal(life.canvases, 0);
        return values;
    } finally {
        await browser.close();
    }
}

async function soak(page, params) {
    const cdp = await page.context().newCDPSession(page);
    const samples = [];
    for (let cycle = 1; cycle <= soakRuns; cycle++) {
        const open = await call(page, 'open', params);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await cdp.send('HeapProfiler.collectGarbage');
        const lifetime = await call(page, 'lifetime');
        const heap = await cdp.send('Runtime.getHeapUsage');
        assert.equal(lifetime.created, cycle);
        assert.equal(lifetime.disposed, cycle);
        assert.equal(lifetime.canvases, 0);
        samples.push({cycle, ...lifetime, heapBytes: heap.usedSize, total: open.total});
    }
    await cdp.detach();
    const last = samples.at(-1);
    assert.ok(last.alive <= 1 && last.alive <= samples[4].alive, 'Engines accumulated after forced GC');
    return samples;
}

async function benchmark(spec, endpoint) {
    const created = await request('/api/test/workbooks', 'POST', {
        bench_cells: spec.cells, bench_percent: spec.percent, bench_sparse: spec.sparse,
    });
    const node = String(created.json.id);
    const path = '/api/vaulter-sheets/v1/workbooks/' + node;
    const initial = await request(path);
    const rejection = await rejectAboveLimit(initial.json.data);
    report.profile = initial.json.data.workbook.profile;
    await request(path + '/realtime/profile', 'PUT', {mode: 'journal'}, {'If-Match': initial.etag});
    const result = {spec, rejection, cold: [], warm: []};
    report.cases.push(result);
    const browser = await launch();
    try {
        const page = await pageFor(browser);
        await call(page, 'connect', {node, endpoint});
        let price = 5;
        async function write() {
            const ownerStart = trace('owner').length;
            const runtimeStart = trace('runtime').length;
            const previous = price;
            price = price === 5 ? 7 : 5;
            const change = await call(page, 'edit', {spec, price, previous});
            // PHP CLI server is single-threaded. This barrier waits for the shutdown trace.
            await request('/api/test/ready');
            const owners = trace('owner').slice(ownerStart);
            const runtimes = trace('runtime').slice(runtimeStart);
            assert.equal(owners.length, 1, 'Expected one owner append');
            assert.equal(runtimes.length, 1, 'Expected one CLI calculation');
            const {transactionMs, receiptTransaction, status, ...owner} = owners[0];
            const {code, opened, disposed, ...runtime} = runtimes[0];
            assert.ok(status >= 200 && status < 300 && transactionMs.length >= 2);
            assert.ok(Number.isInteger(receiptTransaction) && transactionMs[receiptTransaction] > 0);
            assert.ok(code === 0 && opened > 0 && opened === disposed && runtime.calculations > 0);
            return {...change, ...owner, ...runtime, commitTransactionMs: transactionMs[receiptTransaction], transactionMs};
        }
        const first = await write();
        assert.equal(first.total, 41);
        result.contended = await underContention(node, write);
        assert.equal(result.contended.total, 35);
        const baseline = await write();
        assert.equal(baseline.total, 41);
        await call(page, 'range', {node, price});
        for (let sample = 0; sample < warmRuns; sample++) {
            const edit = await write();
            assert.equal(edit.seq, baseline.seq + sample + 1);
            result.warm.push({...edit, ...await call(page, 'range', {node, price})});
        }
        await call(page, 'disconnect');
        const final = result.warm.at(-1);
        const params = {node, spec, price, digest: final.digest};
        const restored = await request(path);
        assert.equal(sha256Canonical(restored.json.data.workbook), final.digest);
        for (let sample = 0; sample < coldRuns; sample++) {
            const cold = await coldOpen(params);
            assert.equal(cold.total, final.total);
            result.cold.push(cold);
        }
        if (spec.cells === 100000) result.lifetime = await soak(page, params);
        result.summary = {cold: numbers(result.cold), warm: numbers(result.warm), final};
        console.log(JSON.stringify({spec, ...result.summary, rejection}));
        save('w');
    } finally {
        await browser.close();
    }
}

const room = createRealtimeServer({
    ownerUrl: env.SHEETS_REALTIME_OWNER_URL,
    ownerToken: readFileSync(env.SHEETS_REALTIME_OWNER_TOKEN_FILE, 'utf8').trim(),
});
try {
    room.server.listen(0, '127.0.0.1');
    await once(room.server, 'listening');
    const endpoint = 'ws://127.0.0.1:' + room.server.address().port;
    for (const cells of [1000, 10000, 100000]) {
        for (const sparse of [false, true]) {
            for (const percent of [1, 10]) {
                await benchmark({cells, sparse, percent}, endpoint);
            }
        }
    }
    report.status = 'complete';
} catch (error) {
    report.status = 'failed';
    report.failure = error.message;
    throw error;
} finally {
    room.close();
    report.finished = new Date().toISOString();
    save('w');
}
