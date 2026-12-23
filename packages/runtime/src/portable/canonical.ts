/**
 * RFC 8785 (JCS) canonical JSON serialization and UTF-8 byte counting.
 * Portable: zero Node.js built-ins or globals (no Buffer, process, require, node:*).
 */
import {WireError} from '../wire-error.ts';

const utf8Encoder = new TextEncoder();

/** UTF-8 encoded byte length of a string without using Node Buffer. */
export function utf8ByteLength(text: string): number {
    return utf8Encoder.encode(text).byteLength;
}

/** RFC 8785 (JCS): ES number/string serialization, keys ordered by UTF-16 code units. */
export function canonicalize(value: unknown): string {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new WireError('invalid_message', 'non-finite number cannot be canonicalized');
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
    if (typeof value === 'object') {
        const object = value as {[key: string]: unknown};
        const keys = Object.keys(object).filter(key => object[key] !== undefined).sort();
        return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalize(object[key])}`).join(',')}}`;
    }
    throw new WireError('invalid_message', `unsupported JSON value of type ${typeof value}`);
}
