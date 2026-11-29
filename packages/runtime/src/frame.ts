import {
    DEFAULT_MESSAGE_BYTES,
    RESPONSE_BYTE_LIMIT_MESSAGE,
    SPARSE_FRAME_BUDGET_MESSAGE,
    parseRuntimeLimits,
} from './limits.ts';
import {runOperation} from './operation.ts';
import {WireError, parseStrict, type Json, type Response} from './protocol.ts';

export const MAX_MESSAGE_BYTES = DEFAULT_MESSAGE_BYTES;

const RESPONSE_BYTE_LIMIT_MESSAGES = new Set([
    RESPONSE_BYTE_LIMIT_MESSAGE,
    SPARSE_FRAME_BUDGET_MESSAGE,
]);

export function isResponseByteLimitError(response: Response): boolean {
    return !response.ok
        && response.error.code === 'limit_exceeded'
        && RESPONSE_BYTE_LIMIT_MESSAGES.has(response.error.message);
}

function compactResponseLimitError(requestId: string | null, maxMessageBytes: number): Response {
    const withId: Response = {
        version: 1,
        request_id: requestId,
        ok: false,
        error: {code: 'limit_exceeded', message: RESPONSE_BYTE_LIMIT_MESSAGE},
    };
    if (Buffer.byteLength(JSON.stringify(withId) + '\n', 'utf8') <= maxMessageBytes) {
        return withId;
    }
    return {
        version: 1,
        request_id: null,
        ok: false,
        error: {code: 'limit_exceeded', message: RESPONSE_BYTE_LIMIT_MESSAGE},
    };
}

export async function processFrame(
    bytes: Uint8Array,
    maxMessageBytes?: number,
    maxSnapshotBytes?: number,
): Promise<Response> {
    const defaults = (maxMessageBytes === undefined || maxSnapshotBytes === undefined) ? parseRuntimeLimits() : null;
    const resolvedMessageBytes = maxMessageBytes ?? defaults!.messageBytes;
    const resolvedSnapshotBytes = maxSnapshotBytes ?? defaults!.snapshotBytes;
    let requestId: string | null = null;
    let response: Response;
    try {
        if (bytes.length > resolvedMessageBytes) throw new WireError('limit_exceeded', 'message exceeds byte limit');
        if (bytes.at(-1) !== 10) throw new WireError('invalid_message', 'message must end with LF');
        let text: string;
        try {
            text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes.subarray(0, -1));
        } catch {
            throw new WireError('invalid_message', 'message is not valid UTF-8');
        }
        if (/[\r\n]/.test(text)) throw new WireError('invalid_message', 'expected one JSON line');
        const message: Json = parseStrict(text);
        if (message && typeof message === 'object' && !Array.isArray(message) && typeof message.request_id === 'string') {
            requestId = message.request_id;
        }
        response = await runOperation(message, undefined, undefined, {
            messageBytes: resolvedMessageBytes,
            snapshotBytes: resolvedSnapshotBytes,
        });
    } catch (error) {
        if (!(error instanceof WireError)) throw error;
        response = {
            version: 1,
            request_id: requestId,
            ok: false,
            error: {code: error.code, message: error.message, ...(error.detail ? {detail: error.detail} : {})},
        };
    }
    if (Buffer.byteLength(JSON.stringify(response) + '\n', 'utf8') > resolvedMessageBytes) {
        return compactResponseLimitError(requestId, resolvedMessageBytes);
    }
    return response;
}
