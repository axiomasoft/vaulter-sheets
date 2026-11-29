import {setImmediate} from 'node:timers/promises';
import {processFrame} from './frame.ts';
import {parseRuntimeLimits} from './limits.ts';

const limits = parseRuntimeLimits();

process.on('message', async (message: {frame: Buffer; maxBytes?: number}) => {
    try {
        const response = await processFrame(message.frame, message.maxBytes ?? limits.messageBytes);
        await setImmediate();
        process.send?.({response});
    } catch {
        process.send?.({failed: true});
    }
});
