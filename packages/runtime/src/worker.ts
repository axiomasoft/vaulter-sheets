import {setImmediate} from 'node:timers/promises';
import {isResponseByteLimitError, processFrame} from './frame.ts';
import {parseRuntimeLimits} from './limits.ts';

const limits = parseRuntimeLimits();

process.on('message', async (message: {frame: Buffer; maxBytes?: number; maxSnapshotBytes?: number}) => {
    try {
        const maxMessageBytes = message.maxBytes ?? limits.messageBytes;
        const maxSnapshotBytes = message.maxSnapshotBytes ?? limits.snapshotBytes;
        const response = await processFrame(message.frame, maxMessageBytes, maxSnapshotBytes);
        const serialized = JSON.stringify(response) + '\n';
        await setImmediate();
        if (isResponseByteLimitError(response) || Buffer.byteLength(serialized, 'utf8') > maxMessageBytes) {
            process.send?.({limitExceeded: true});
            return;
        }
        process.send?.({response});
    } catch {
        process.send?.({failed: true});
    }
});
