import {connect as netConnect, type Socket} from 'node:net';
import {connect as tlsConnect} from 'node:tls';
import {record} from './protocol.ts';

export const DEFAULT_CONTROL_CHANNEL = 'vaulter:collab:control';

export interface ControlMessage {
    v: 1;
    type?: string;
    scope?: string;
    drive_id?: string | null;
    node_id?: string | null;
    document_id?: string;
    permissions_version?: number;
    at?: number;
}

const VALID_SCOPES = new Set(['node', 'subtree', 'drive', 'global']);

export function parseControlPayload(raw: string | Buffer): ControlMessage | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
        return null;
    }
    if (!record(parsed) || parsed.v !== 1) return null;

    if (parsed.type === 'wakeup') {
        if (typeof parsed.document_id !== 'string' || parsed.document_id === '' || parsed.document_id.length > 64) return null;
        return {
            v: 1,
            type: 'wakeup',
            document_id: parsed.document_id,
        };
    }

    if (typeof parsed.scope !== 'string' || !VALID_SCOPES.has(parsed.scope)) return null;
    const driveId = parsed.drive_id === undefined ? null : parsed.drive_id;
    if (driveId !== null && (typeof driveId !== 'string' || driveId === '' || driveId.length > 64)) return null;
    const nodeId = parsed.node_id === undefined ? null : parsed.node_id;
    if (nodeId !== null && (typeof nodeId !== 'string' || nodeId === '' || nodeId.length > 64)) return null;

    return {
        v: 1,
        scope: parsed.scope,
        drive_id: driveId,
        node_id: nodeId,
        permissions_version: typeof parsed.permissions_version === 'number' ? parsed.permissions_version : undefined,
        at: typeof parsed.at === 'number' ? parsed.at : undefined,
    };
}

export function encodeRespCommand(...args: readonly string[]): Buffer {
    const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
    for (const arg of args) {
        const buf = Buffer.from(arg, 'utf8');
        parts.push(Buffer.from(`$${buf.length}\r\n`, 'utf8'), buf, Buffer.from('\r\n', 'utf8'));
    }
    return Buffer.concat(parts);
}

interface RespParseResult {
    value: unknown;
    nextOffset: number;
}

function parseRespValue(buf: Buffer, offset: number): RespParseResult | null {
    if (offset >= buf.length) return null;
    const prefix = String.fromCharCode(buf[offset]!);
    const crlf = buf.indexOf('\r\n', offset + 1);
    if (crlf === -1) return null;
    const header = buf.subarray(offset + 1, crlf).toString('utf8');

    if (prefix === '+' || prefix === '-') {
        return {value: prefix === '-' ? new Error(header) : header, nextOffset: crlf + 2};
    }
    if (prefix === ':') {
        return {value: Number.parseInt(header, 10), nextOffset: crlf + 2};
    }
    if (prefix === '$') {
        const len = Number.parseInt(header, 10);
        if (!Number.isSafeInteger(len)) throw new Error(`Invalid RESP bulk length: ${header}`);
        if (len < 0) return {value: null, nextOffset: crlf + 2};
        const end = crlf + 2 + len;
        if (end + 2 > buf.length) return null;
        return {value: buf.subarray(crlf + 2, end), nextOffset: end + 2};
    }
    if (prefix === '*') {
        const count = Number.parseInt(header, 10);
        if (!Number.isSafeInteger(count)) throw new Error(`Invalid RESP array length: ${header}`);
        if (count < 0) return {value: null, nextOffset: crlf + 2};
        const items: unknown[] = [];
        let cursor = crlf + 2;
        for (let i = 0; i < count; i++) {
            const next = parseRespValue(buf, cursor);
            if (next === null) return null;
            items.push(next.value);
            cursor = next.nextOffset;
        }
        return {value: items, nextOffset: cursor};
    }
    throw new Error(`Unsupported RESP type byte: ${prefix}`);
}

export function parseRedisResp(buffer: Buffer): {frames: unknown[]; rest: Buffer<ArrayBufferLike>} {
    const frames: unknown[] = [];
    let offset = 0;
    while (offset < buffer.length) {
        const parsed = parseRespValue(buffer, offset);
        if (parsed === null) break;
        frames.push(parsed.value);
        offset = parsed.nextOffset;
    }
    return {frames, rest: offset === 0 ? buffer : Buffer.from(buffer.subarray(offset))};
}

export interface RedisControlSubscription {
    close: () => void;
    connected: () => boolean;
}

export function startRedisControlSubscriber(
    redisUrl: string,
    channel: string,
    onMessage: (message: ControlMessage) => void,
    onError?: (error: unknown) => void,
): RedisControlSubscription {
    const parsedUrl = new URL(redisUrl);
    if (parsedUrl.protocol !== 'redis:' && parsedUrl.protocol !== 'rediss:') {
        throw new Error(`Unsupported Redis control URL protocol: ${parsedUrl.protocol}`);
    }
    const host = parsedUrl.hostname || '127.0.0.1';
    const port = parsedUrl.port ? Number(parsedUrl.port) : (parsedUrl.protocol === 'rediss:' ? 6380 : 6379);
    const username = parsedUrl.username ? decodeURIComponent(parsedUrl.username) : '';
    const password = parsedUrl.password ? decodeURIComponent(parsedUrl.password) : '';

    let closed = false;
    let isConnected = false;
    let attempt = 0;
    let socket: Socket | null = null;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const scheduleReconnect = () => {
        if (closed || reconnectTimer !== null) return;
        const delayMs = Math.min(2_000, 50 * (2 ** Math.min(attempt, 5)));
        attempt++;
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectSocket();
        }, delayMs);
        reconnectTimer.unref();
    };

    const connectSocket = () => {
        if (closed) return;
        pending = Buffer.alloc(0);
        const current = parsedUrl.protocol === 'rediss:'
            ? tlsConnect({host, port, servername: host})
            : netConnect({host, port});
        socket = current;
        current.setKeepAlive(true);

        const onReady = () => {
            if (closed || socket !== current) return;
            attempt = 0;
            isConnected = true;
            if (password !== '') {
                current.write(username !== ''
                    ? encodeRespCommand('AUTH', username, password)
                    : encodeRespCommand('AUTH', password));
            }
            current.write(encodeRespCommand('SUBSCRIBE', channel));
        };

        current.on(parsedUrl.protocol === 'rediss:' ? 'secureConnect' : 'connect', onReady);
        current.on('data', (chunk: Buffer) => {
            if (closed || socket !== current) return;
            pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
            try {
                const {frames, rest} = parseRedisResp(pending);
                pending = rest;
                for (const frame of frames) {
                    if (frame instanceof Error) {
                        onError?.(frame);
                        continue;
                    }
                    if (!Array.isArray(frame) || frame.length < 3) continue;
                    const kind = Buffer.isBuffer(frame[0]) ? frame[0].toString('utf8').toLowerCase() : String(frame[0]).toLowerCase();
                    if (kind !== 'message') continue;
                    const msgChannel = Buffer.isBuffer(frame[1]) ? frame[1].toString('utf8') : String(frame[1]);
                    if (msgChannel !== channel) continue;
                    if (!Buffer.isBuffer(frame[2]) && typeof frame[2] !== 'string') continue;
                    const msg = parseControlPayload(frame[2]);
                    if (msg !== null) onMessage(msg);
                }
            } catch (err) {
                onError?.(err);
                current.destroy();
            }
        });

        current.on('error', err => {
            onError?.(err);
        });

        current.on('close', () => {
            if (socket === current) {
                socket = null;
                isConnected = false;
            }
            scheduleReconnect();
        });
    };

    connectSocket();

    return {
        connected: () => isConnected,
        close: () => {
            closed = true;
            isConnected = false;
            if (reconnectTimer !== null) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            if (socket !== null) {
                socket.removeAllListeners();
                socket.destroy();
                socket = null;
            }
        },
    };
}
