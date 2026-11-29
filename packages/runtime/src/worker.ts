import {setImmediate} from 'node:timers/promises';
import {processFrame} from './frame.ts';
import {parseRuntimeLimits} from './limits.ts';

const limits = parseRuntimeLimits();

process.on('message', async (message: {frame: Buffer; maxBytes?: number; maxSnapshotBytes?: number}) => {
    try {
        const maxMessageBytes = message.maxBytes ?? limits.messageBytes;
        const maxSnapshotBytes = message.maxSnapshotBytes ?? limits.snapshotBytes;
        const response = await processFrame(message.frame, maxMessageBytes, maxSnapshotBytes);
        const serialized = JSON.stringify(response) + '\n';
        const isResponseLimitError = !response.ok
            && response.error.code === 'limit_exceeded'
            && response.error.message === 'response exceeds byte limit';
        await setImmediate();
        if (isResponseLimitError || Buffer.byteLength(serialized, 'utf8') > maxMessageBytes) {
            process.send?.({limitExceeded: true, requestId: response.request_id});
            return;
        }
        process.send?.({response});
    } catch {
        process.send?.({failed: true});
    }
});
