import {setImmediate} from 'node:timers/promises';
import {parseRuntimeLimits, type RuntimeLimits} from '../limits.ts';
import type {ExchangeFormat} from './types.ts';
import {processExchangeFrame} from './worker.ts';

process.on('message', async (message: {frame: Buffer; enabledFormats: ExchangeFormat[]; limits?: RuntimeLimits}) => {
    try {
        const response = await processExchangeFrame(message.frame, message.enabledFormats, message.limits ?? parseRuntimeLimits());
        await setImmediate();
        process.send?.({response});
    } catch {
        process.send?.({failed: true});
    }
});
