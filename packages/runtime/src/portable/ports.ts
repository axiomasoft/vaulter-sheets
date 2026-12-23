/**
 * Portable runtime ports for calculation without Node.js built-ins.
 * Zero Node.js imports (no process, Buffer, require, node:*).
 */
import {utf8ByteLength} from './canonical.ts';

export interface RuntimeByteLimits {
    snapshotBytes: number;
    messageBytes: number;
}

export const DEFAULT_PORTABLE_BYTE_LIMITS: Readonly<RuntimeByteLimits> = {
    snapshotBytes: 16 * 1024 * 1024,
    messageBytes: 16 * 1024 * 1024,
};

export interface PortableRuntimePorts {
    /** Count UTF-8 bytes of a string. */
    utf8ByteLength(text: string): number;
    /** Synchronous SHA-256 hex digest (lowercase 64 chars) of UTF-8 text. */
    sha256Hex(text: string): string;
    /** Schedule deferred engine/session disposal (e.g. setImmediate in Node, queueMicrotask/setTimeout in browser). */
    scheduleDispose(fn: () => void): void;
    /** Resolved snapshot and message byte limits. */
    byteLimits(): RuntimeByteLimits;
    /** Optional cross-check verifier (e.g. IronCalc on Node). */
    verifyResult?(candidate: unknown): Promise<unknown>;
}

/** Browser-safe deferred cleanup helper. */
export function defaultScheduleDispose(fn: () => void): void {
    if (typeof queueMicrotask === 'function') {
        queueMicrotask(fn);
    } else {
        setTimeout(fn, 0);
    }
}

/** Default UTF-8 byte length port using TextEncoder. */
export {utf8ByteLength as defaultUtf8ByteLength};

/**
 * Tracks active session id so late responses from cancelled/closed sessions
 * are ignored and never mutate the currently open workbook.
 */
export class SessionGuard {
    #currentSessionId = 0;
    #closed = false;

    open(): number {
        this.#closed = false;
        this.#currentSessionId += 1;
        return this.#currentSessionId;
    }

    cancel(): void {
        this.#currentSessionId += 1;
    }

    close(): void {
        this.#closed = true;
        this.#currentSessionId += 1;
    }

    isCurrent(sessionId: number): boolean {
        return !this.#closed && sessionId === this.#currentSessionId;
    }

    get currentSessionId(): number {
        return this.#currentSessionId;
    }

    get closed(): boolean {
        return this.#closed;
    }
}
