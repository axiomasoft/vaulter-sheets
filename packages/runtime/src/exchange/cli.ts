#!/usr/bin/env node
import {parseRuntimeLimits} from '../limits.ts';
import {assertInstalledProfile} from '../profile.ts';
import {
    encodeExchangeStreamFrame,
    EXCHANGE_STREAM_MAGIC,
    ExchangePool,
} from './worker.ts';

function compactExchangeError(requestId: string | null, message: string, vx01: boolean, maxBytes: number): Buffer {
    const payload = {
        version: 1 as const,
        request_id: requestId,
        ok: false as const,
        error: {code: 'limit_exceeded' as const, message},
    };
    if (vx01) {
        const frame = encodeExchangeStreamFrame(payload);
        if (frame.length <= maxBytes) {
            return frame;
        }
        return encodeExchangeStreamFrame({...payload, request_id: null});
    }
    const line = Buffer.from(JSON.stringify(payload) + '\n', 'utf8');
    if (line.length <= maxBytes) {
        return line;
    }
    return Buffer.from(JSON.stringify({...payload, request_id: null}) + '\n', 'utf8');
}

async function main(): Promise<void> {
    assertInstalledProfile();
    const limits = parseRuntimeLimits();
    const chunks: Buffer[] = [];
    let length = 0;
    let prefix = Buffer.alloc(0);
    for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
        if (prefix.length < 4) {
            prefix = Buffer.concat([prefix, chunk.subarray(0, 4 - prefix.length)]);
        }
        length += chunk.length;
        if (length > limits.messageBytes) {
            const isVx01 = prefix.length === 4 && prefix.equals(EXCHANGE_STREAM_MAGIC);
            process.stdout.write(compactExchangeError(null, 'exchange message exceeds byte limit', isVx01, limits.messageBytes));
            return;
        }
        chunks.push(chunk);
    }
    const input = Buffer.concat(chunks);
    const isVx01 = input.length >= 4 && input.subarray(0, 4).equals(EXCHANGE_STREAM_MAGIC);
    // Match HTTP's isolated 640 MiB old-space worker and 20 second deadline.
    const pool = new ExchangePool();
    const response = await pool.run(input, limits.formats, limits).finally(() => pool.close());
    if (isVx01) {
        let payload = Buffer.alloc(0);
        let outMeta = response;
        if (response.ok && typeof response.output_b64 === 'string' && response.output_b64 !== '') {
            payload = Buffer.from(response.output_b64, 'base64');
            outMeta = {...response, output_b64: ''};
        }
        const outFrame = encodeExchangeStreamFrame(outMeta, payload);
        const metaLen = outFrame.readUInt32BE(4);
        if (metaLen > limits.metadataReserveBytes || outFrame.length > limits.messageBytes) {
            process.stdout.write(compactExchangeError(response.request_id, 'exchange response exceeds byte limit', true, limits.messageBytes));
            return;
        }
        process.stdout.write(outFrame);
        return;
    }
    const outLine = Buffer.from(JSON.stringify(response) + '\n', 'utf8');
    if (outLine.length > limits.messageBytes) {
        process.stdout.write(compactExchangeError(response.request_id, 'exchange response exceeds byte limit', false, limits.messageBytes));
        return;
    }
    process.stdout.write(outLine);
}

main().catch((error) => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`vaulter-sheets-exchange failed: ${detail}\n`);
    process.exitCode = 70;
});
