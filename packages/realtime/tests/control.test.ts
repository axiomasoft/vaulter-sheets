import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createServer as createHttpServer, type IncomingMessage, type ServerResponse} from 'node:http';
import {createServer as createTcpServer, type Socket} from 'node:net';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocket} from 'ws';
import {encodeRespCommand, parseRedisResp} from '../src/control.ts';
import {WEBSOCKET_SUBPROTOCOL} from '../src/protocol.ts';
import {createRealtimeServer} from '../src/server.ts';

const {workbook} = JSON.parse(readFileSync(new URL('../../runtime/tests/fixtures/apply-request.json', import.meta.url), 'utf8'));
const marker = {generation: 2, position: 9, sha256: 'a'.repeat(64)};
const checkpoint = Buffer.from(JSON.stringify({workbook, update_id: null})).toString('base64');
const roomLog = {generation: 2, head_seq: 0, checkpoint_seq: 0, checkpoint, marker, etag: '"9.2.9"', tail: [], insertions: []};

function makeFakeJwt(claims: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({alg: 'none'})).toString('base64url');
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${header}.${body}.sig`;
}

function encodeRespArray(items: readonly string[]): Buffer {
    return encodeRespCommand(...items);
}

test('parses RESP2 pub/sub frames across chunked buffers cleanly', () => {
    const frame = Buffer.concat([
        Buffer.from('+OK\r\n'),
        encodeRespArray(['message', 'vaulter:collab:control', '{"v":1,"scope":"global"}']),
    ]);
    const split = 12;
    const first = parseRedisResp(frame.subarray(0, split));
    assert.equal(first.frames.length, 1);
    assert.equal(first.frames[0], 'OK');

    const second = parseRedisResp(Buffer.concat([first.rest, frame.subarray(split)]));
    assert.equal(second.frames.length, 1);
    assert.equal(second.rest.length, 0);
    const decoded = second.frames[0] as Buffer[];
    assert.equal(decoded[0]?.toString('utf8'), 'message');
    assert.equal(decoded[1]?.toString('utf8'), 'vaulter:collab:control');
    assert.equal(decoded[2]?.toString('utf8'), '{"v":1,"scope":"global"}');
});

test('closes revoked WebSocket with 4403 in under 500ms when Redis control channel publishes revocation', async t => {
    const subscribers = new Set<Socket>();
    const subscribed: string[] = [];
    const redis = createTcpServer(socket => {
        subscribers.add(socket);
        let buf = Buffer.alloc(0);
        socket.on('data', chunk => {
            buf = Buffer.concat([buf, chunk]);
            const {frames, rest} = parseRedisResp(buf);
            buf = rest;
            for (const frame of frames) {
                if (!Array.isArray(frame)) continue;
                const cmd = (frame[0] as Buffer).toString('utf8').toUpperCase();
                if (cmd === 'SUBSCRIBE') {
                    const channel = (frame[1] as Buffer).toString('utf8');
                    subscribed.push(channel);
                    socket.write(`*3\r\n$9\r\nsubscribe\r\n$${channel.length}\r\n${channel}\r\n:1\r\n`);
                }
            }
        });
        socket.on('close', () => subscribers.delete(socket));
    });
    redis.listen(0, '127.0.0.1');
    t.after(() => { for (const s of subscribers) s.destroy(); redis.close(); });
    await once(redis, 'listening');
    const redisAddr = redis.address();
    assert.ok(redisAddr && typeof redisAddr !== 'string');

    let revokedDrive = false;
    const php = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
        for await (const _ of req) { /* drain */ }
        if (req.url === '/read') {
            if (revokedDrive) {
                res.writeHead(403, {'Content-Type': 'application/json'}).end(JSON.stringify({code: 'forbidden'}));
                return;
            }
            res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(roomLog));
            return;
        }
        res.writeHead(404).end();
    });
    php.listen(0, '127.0.0.1');
    t.after(() => { php.close(); php.closeAllConnections(); });
    await once(php, 'listening');
    const phpAddr = php.address();
    assert.ok(phpAddr && typeof phpAddr !== 'string');

    const app = createRealtimeServer({
        ownerUrl: `http://127.0.0.1:${phpAddr.port}`,
        ownerToken: 'x'.repeat(32),
        refreshMs: 30_000,
        revalidateMs: 60_000,
        pendingPerAddress: 64,
        redisUrl: `redis://127.0.0.1:${redisAddr.port}`,
    });
    app.server.listen(0, '127.0.0.1');
    t.after(app.close);
    await once(app.server, 'listening');
    const wsAddr = app.server.address();
    assert.ok(wsAddr && typeof wsAddr !== 'string');

    const driveA = '01950000-0000-7000-8000-00000000000a';
    const roomId = `vaulter.documents.${driveA}.node-1.2`;
    const token = makeFakeJwt({sub: 'user-1', sub_type: 'user', drive_id: driveA, node_id: 'node-1', exp: Math.floor(Date.now() / 1000) + 3600});

    const socket = new WebSocket(`ws://127.0.0.1:${wsAddr.port}/v1/rooms/${roomId}`, WEBSOCKET_SUBPROTOCOL);
    t.after(() => socket.terminate());
    await once(socket, 'open');
    const gotState = new Promise<void>(resolve => {
        socket.on('message', raw => {
            const msg = JSON.parse(raw.toString()) as {type?: string};
            if (msg.type === 'state') resolve();
        });
    });
    socket.send(JSON.stringify({type: 'open', token}));
    await gotState;

    // Wait briefly for mock Redis subscription registration
    for (let i = 0; i < 50 && subscribed.length === 0; i++) {
        await new Promise(r => setTimeout(r, 10));
    }
    assert.deepEqual(subscribed, ['vaulter:collab:control']);

    const closedPromise = new Promise<{code: number; elapsedMs: number}>(resolve => {
        const started = Date.now();
        socket.once('close', code => resolve({code, elapsedMs: Date.now() - started}));
    });

    // Non-matching drive event must keep the socket open
    const otherDriveMsg = encodeRespArray([
        'message',
        'vaulter:collab:control',
        JSON.stringify({v: 1, scope: 'drive', drive_id: '01950000-0000-7000-8000-00000000000b', permissions_version: 2}),
    ]);
    for (const s of subscribers) s.write(otherDriveMsg);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(socket.readyState, WebSocket.OPEN);

    // Now revoke access for driveA and publish matching control event
    revokedDrive = true;
    const revokeMsg = encodeRespArray([
        'message',
        'vaulter:collab:control',
        JSON.stringify({v: 1, scope: 'drive', drive_id: driveA, permissions_version: 3}),
    ]);
    for (const s of subscribers) s.write(revokeMsg);

    const closed = await Promise.race([
        closedPromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for WS 4403 close')), 500)),
    ]);
    assert.equal(closed.code, 4403);
    assert.ok(closed.elapsedMs < 500, `Expected <500ms revocation, took ${closed.elapsedMs}ms`);
});
