import {fork, type ChildProcess} from 'node:child_process';
import {timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {gzip as gzipCallback} from 'node:zlib';
import {createExchangeHttpHandler} from './exchange/worker.ts';
import {createReadinessProbe, isReadinessProbeResult} from './health.ts';
import {formatCapabilities, parseRuntimeLimits, type RuntimeLimits} from './limits.ts';
import {assertInstalledProfile, WIRE_PROFILE} from './profile.ts';
import type {Response} from './protocol.ts';

const gzip = promisify(gzipCallback);

export interface PoolConfig {
    maxWorkers: number;
    maxQueue: number;
    recycleEvery: number;
    timeoutMs: number;
    gzipMinBytes: number;
}

function positiveInt(raw: string | undefined, fallback: number, min = 1): number {
    if (!raw) return fallback;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= min ? parsed : fallback;
}

export function parsePoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
    return {
        maxWorkers: positiveInt(env.SHEETS_RUNTIME_MAX_WORKERS, 2),
        maxQueue: positiveInt(env.SHEETS_RUNTIME_MAX_QUEUE, 8),
        recycleEvery: positiveInt(env.SHEETS_RUNTIME_RECYCLE_EVERY, 50),
        timeoutMs: positiveInt(env.SHEETS_RUNTIME_TIMEOUT_MS, 20_000),
        gzipMinBytes: positiveInt(env.SHEETS_RUNTIME_GZIP_MIN_BYTES, 16_384, 0),
    };
}

class TransportError extends Error {
    readonly status: number;

    constructor(status: number) {
        super(`Runtime HTTP ${status}`);
        this.status = status;
    }
}

interface Task {
    frame: Buffer;
    maxBytes?: number;
    maxSnapshotBytes?: number;
    resolve: (response: Response) => void;
    reject: (error: TransportError) => void;
}

interface Worker {
    child: ChildProcess;
    tasks: number;
    active?: Task;
    timer?: ReturnType<typeof setTimeout>;
}

export class Pool {
    private readonly workers = new Set<Worker>();
    private readonly waiting: Task[] = [];
    private readonly config: PoolConfig;

    constructor(config: PoolConfig = parsePoolConfig()) {
        this.config = config;
    }

    run(frame: Buffer, maxBytes?: number, maxSnapshotBytes?: number): Promise<Response> {
        if (this.waiting.length >= this.config.maxQueue) return Promise.reject(new TransportError(503));
        return new Promise((resolve, reject) => {
            this.waiting.push({
                frame,
                ...(maxBytes !== undefined ? {maxBytes} : {}),
                ...(maxSnapshotBytes !== undefined ? {maxSnapshotBytes} : {}),
                resolve,
                reject,
            });
            this.dispatch();
        });
    }

    close(): void {
        for (const worker of this.workers) {
            clearTimeout(worker.timer);
            worker.child.kill();
        }
        this.workers.clear();
    }

    private start(): Worker {
        const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
        const child = fork(fileURLToPath(new URL(`./worker.${extension}`, import.meta.url)), {
            serialization: 'advanced',
            execArgv: ['--max-old-space-size=640'],
        });
        const worker: Worker = {child, tasks: 0};
        this.workers.add(worker);
        child.on('message', (message: {response?: Response; limitExceeded?: boolean}) => {
            if (message.limitExceeded) {
                this.finish(worker, 413);
                return;
            }
            this.finish(worker, message.response ? 200 : 503, message.response);
        });
        child.on('exit', () => this.finish(worker, 503));
        child.on('error', () => this.finish(worker, 503));
        return worker;
    }

    private finish(worker: Worker, status: number, response?: Response): void {
        if (!this.workers.has(worker)) return;
        clearTimeout(worker.timer);
        const task = worker.active;
        worker.active = undefined;
        if ((status !== 200 && status !== 413) || worker.tasks >= this.config.recycleEvery) {
            this.workers.delete(worker);
            worker.child.kill();
        }
        if (response) task?.resolve(response);
        else task?.reject(new TransportError(status));
        this.dispatch();
    }

    private dispatch(): void {
        while (this.waiting.length > 0) {
            const worker = [...this.workers].find(candidate => !candidate.active)
                ?? (this.workers.size < this.config.maxWorkers ? this.start() : undefined);
            if (!worker) return;
            const task = this.waiting.shift()!;
            worker.active = task;
            worker.tasks++;
            worker.timer = setTimeout(() => this.finish(worker, 504), this.config.timeoutMs);
            worker.child.send({
                frame: task.frame,
                ...(task.maxBytes !== undefined ? {maxBytes: task.maxBytes} : {}),
                ...(task.maxSnapshotBytes !== undefined ? {maxSnapshotBytes: task.maxSnapshotBytes} : {}),
            }, error => {
                if (error && worker.active === task) this.finish(worker, 503);
            });
        }
    }
}

export async function sendRuntimeJson(
    request: IncomingMessage,
    response: ServerResponse,
    status: number,
    body: unknown,
    gzipMinBytes = 16_384,
    maxMessageBytes = 67_108_864,
): Promise<void> {
    const bytes = JSON.stringify(body) + '\n';
    const byteLength = Buffer.byteLength(bytes);
    if (byteLength > maxMessageBytes) {
        await sendRuntimeJson(request, response, 413, {error: 'limit_exceeded'}, gzipMinBytes, maxMessageBytes);
        return;
    }
    const acceptsGzip = /\bgzip\b/i.test(String(request.headers['accept-encoding'] ?? ''));
    if (acceptsGzip && gzipMinBytes > 0 && byteLength >= gzipMinBytes) {
        const compressed = await gzip(bytes);
        response.writeHead(status, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Content-Encoding': 'gzip',
            Vary: 'Accept-Encoding',
        });
        response.end(compressed);
        return;
    }
    response.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
    response.end(bytes);
}

export async function readRuntimeBody(request: IncomingMessage, maxMessageBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let length = 0;
    // Return a 413 on the writable side before discarding the remaining request body.
    for await (const chunk of request.iterator({destroyOnReturn: false}) as AsyncIterable<Buffer>) {
        length += chunk.length;
        if (length > maxMessageBytes) {
            request.resume();
            throw new TransportError(413);
        }
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

export interface RuntimeServerHandle {
    server: Server;
    pool: Pool;
    ready: () => boolean;
    readyPromise: Promise<void>;
    close: () => Promise<void>;
}

export function createRuntimeHttpServer(options: {
    token: string;
    limits?: RuntimeLimits;
    poolConfig?: PoolConfig;
}): RuntimeServerHandle {
    const limits = options.limits ?? parseRuntimeLimits();
    const poolConfig = options.poolConfig ?? parsePoolConfig();
    const authorization = Buffer.from(`Bearer ${options.token}`);
    const pool = new Pool(poolConfig);
    const handleExchange = createExchangeHttpHandler(limits.formats, limits);
    let ready = false;

    const readyPromise = pool.run(
        createReadinessProbe(),
        Math.max(limits.messageBytes, 4096),
        Math.max(limits.snapshotBytes, 4096),
    ).then(result => {
        ready = isReadinessProbeResult(result);
    }, () => {
        ready = false;
    });

    const server = createServer({requestTimeout: 25_000}, async (request, response) => {
        if (request.method === 'GET' && request.url === '/livez') {
            return void sendRuntimeJson(request, response, 200, {live: true}, poolConfig.gzipMinBytes, limits.messageBytes);
        }
        if (request.method === 'GET' && request.url === '/readyz') {
            return void sendRuntimeJson(
                request,
                response,
                ready ? 200 : 503,
                ready ? formatCapabilities(limits) : {ready: false},
                poolConfig.gzipMinBytes,
                limits.messageBytes,
            );
        }
        if (request.method !== 'POST' || (request.url !== '/v1/operations' && request.url !== '/v1/exchange')) {
            return void sendRuntimeJson(request, response, 404, {error: 'not_found'}, poolConfig.gzipMinBytes, limits.messageBytes);
        }
        const supplied = Buffer.from(request.headers.authorization ?? '');
        if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
            request.resume();
            return void sendRuntimeJson(request, response, 401, {error: 'unauthorized'}, poolConfig.gzipMinBytes, limits.messageBytes);
        }
        if (!ready) {
            request.resume();
            return void sendRuntimeJson(request, response, 503, {error: 'runtime_unavailable'}, poolConfig.gzipMinBytes, limits.messageBytes);
        }
        if (request.url === '/v1/exchange') {
            await handleExchange(request, response);
            return;
        }
        try {
            const start = performance.now();
            const frame = await readRuntimeBody(request, limits.messageBytes);
            const result = await pool.run(frame, limits.messageBytes, limits.snapshotBytes);
            process.stderr.write(JSON.stringify({request_id: result.request_id, profile: WIRE_PROFILE.id,
                duration_ms: Math.round(performance.now() - start), bytes: frame.length,
                result: result.ok ? result.operation : result.error.code}) + '\n');
            await sendRuntimeJson(request, response, 200, result, poolConfig.gzipMinBytes, limits.messageBytes);
        } catch (error) {
            const status = error instanceof TransportError ? error.status : 503;
            await sendRuntimeJson(
                request,
                response,
                status,
                {error: status === 413 ? 'limit_exceeded' : status === 504 ? 'calculation_timeout' : 'runtime_unavailable'},
                poolConfig.gzipMinBytes,
                limits.messageBytes,
            );
        }
    });

    return {
        server,
        pool,
        ready: () => ready,
        readyPromise,
        close: async () => {
            handleExchange.close();
            pool.close();
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const tokenFile = process.env.SHEETS_RUNTIME_TOKEN_FILE;
    if (!tokenFile) throw new Error('SHEETS_RUNTIME_TOKEN_FILE is required');
    const token = readFileSync(tokenFile, 'utf8').trim();
    if (!token) throw new Error('The runtime token file is empty');
    assertInstalledProfile();
    const limits = parseRuntimeLimits();
    const poolConfig = parsePoolConfig();
    const handle = createRuntimeHttpServer({token, limits, poolConfig});
    handle.server.listen(Number(process.env.PORT ?? 3100), '0.0.0.0');
}
