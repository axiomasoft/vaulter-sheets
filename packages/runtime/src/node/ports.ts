/**
 * Node.js runtime ports adapter.
 * Holds all Node-only dependencies (node:crypto, Buffer, process.env, setImmediate, IronCalc).
 */
import {createHash} from 'node:crypto';
import {verifyWorkbookWithIronCalc} from '../engine/ironcalc.ts';
import {parseRuntimeLimits} from '../limits.ts';
import type {PortableRuntimePorts, RuntimeByteLimits} from '../portable/ports.ts';
import type {WorkbookV2} from '../protocol.ts';

export function nodeSha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function nodeUtf8ByteLength(text: string): number {
    return Buffer.byteLength(text, 'utf8');
}

export function nodeScheduleDispose(fn: () => void): void {
    setImmediate(fn);
}

export function createNodeRuntimePorts(options?: {
    byteLimits?: Partial<RuntimeByteLimits>;
    ironcalcVerify?: boolean;
}): PortableRuntimePorts {
    const resolved =
        options?.byteLimits?.snapshotBytes === undefined || options?.byteLimits?.messageBytes === undefined
            ? parseRuntimeLimits()
            : null;
    const limits: RuntimeByteLimits = {
        snapshotBytes: options?.byteLimits?.snapshotBytes ?? resolved!.snapshotBytes,
        messageBytes: options?.byteLimits?.messageBytes ?? resolved!.messageBytes,
    };
    const ironcalcVerify = process.env.SHEETS_ENGINE_IRONCALC_VERIFY === '1' || options?.ironcalcVerify === true;
    return {
        utf8ByteLength: nodeUtf8ByteLength,
        sha256Hex: nodeSha256Hex,
        scheduleDispose: nodeScheduleDispose,
        byteLimits: () => limits,
        verifyResult: ironcalcVerify
            ? (candidate: unknown) => verifyWorkbookWithIronCalc(candidate as WorkbookV2)
            : undefined,
    };
}
