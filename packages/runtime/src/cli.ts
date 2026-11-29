#!/usr/bin/env node
import {processFrame} from './frame.ts';
import {createReadinessProbe, isReadinessProbeResult} from './health.ts';
import {formatCapabilities, parseRuntimeLimits, RESPONSE_BYTE_LIMIT_MESSAGE} from './limits.ts';
import {assertInstalledProfile} from './profile.ts';

function compactLimitError(requestId: string | null, message: string, maxBytes: number): string {
    const withId = JSON.stringify({
        version: 1,
        request_id: requestId,
        ok: false,
        error: {code: 'limit_exceeded', message},
    }) + '\n';
    if (Buffer.byteLength(withId, 'utf8') <= maxBytes) {
        return withId;
    }
    return JSON.stringify({
        version: 1,
        request_id: null,
        ok: false,
        error: {code: 'limit_exceeded', message},
    }) + '\n';
}

async function main(): Promise<void> {
    assertInstalledProfile();
    const limits = parseRuntimeLimits();
    if (process.argv.includes('--capabilities')) {
        const probe = await processFrame(
            createReadinessProbe(),
            Math.max(limits.messageBytes, 4096),
            Math.max(limits.snapshotBytes, 4096),
        );
        if (!isReadinessProbeResult(probe)) {
            throw new Error('vaulter-sheets-runtime readiness probe failed');
        }
        process.stdout.write(JSON.stringify(formatCapabilities(limits)) + '\n');
        return;
    }

    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
        length += chunk.length;
        if (length > limits.messageBytes) {
            process.stdout.write(compactLimitError(null, 'message exceeds byte limit', limits.messageBytes));
            return;
        }
        chunks.push(chunk);
    }
    const response = await processFrame(Buffer.concat(chunks), limits.messageBytes, limits.snapshotBytes);
    const serialized = JSON.stringify(response) + '\n';
    if (Buffer.byteLength(serialized, 'utf8') > limits.messageBytes) {
        process.stdout.write(compactLimitError(response.request_id, RESPONSE_BYTE_LIMIT_MESSAGE, limits.messageBytes));
        return;
    }
    process.stdout.write(serialized);
}

main().catch((error) => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`vaulter-sheets-runtime calculation failed: ${detail}\n`);
    process.exitCode = 70;
});
