/**
 * Portable calculation runner primitives (profile, UTF-8 byte limits, SHA-256 verification).
 * Zero Node.js imports (no process, Buffer, require, node:*).
 */
import {WireError} from '../wire-error.ts';
import {canonicalize} from './canonical.ts';
import {assertProfileMatches, type WireProfileRef} from './profile.ts';
import type {PortableRuntimePorts} from './ports.ts';

export interface PortableEnvelopeCheck {
    profile_id: string;
    workbook: {
        format_version: 2;
        profile: WireProfileRef;
        native: Record<string, unknown>;
        tables: unknown[];
    };
    base: {
        generation: number;
        position: number;
        sha256: string;
    };
}

export interface VerifiedBaseResult {
    baseCanonical: string;
    baseBytes: number;
    baseSha256: string;
}

/**
 * Verifies profile match, UTF-8 snapshot byte limit, and base SHA-256 digest
 * using injected portable ports.
 */
export function verifyPortableBase(
    request: PortableEnvelopeCheck,
    expectedProfile: WireProfileRef,
    ports: PortableRuntimePorts,
): VerifiedBaseResult {
    assertProfileMatches(expectedProfile, request.workbook.profile, request.profile_id);
    const {snapshotBytes} = ports.byteLimits();
    const baseCanonical = canonicalize(request.workbook);
    const baseBytes = ports.utf8ByteLength(baseCanonical);
    if (baseBytes > snapshotBytes) {
        throw new WireError('limit_exceeded', `workbook snapshot exceeds ${snapshotBytes} bytes`, {
            limit: snapshotBytes,
            actual: baseBytes,
        });
    }
    const baseSha256 = ports.sha256Hex(baseCanonical);
    if (baseSha256 !== request.base.sha256) {
        throw new WireError('base_mismatch', 'workbook bytes do not match base.sha256', {
            expected: request.base.sha256,
            actual: baseSha256,
        });
    }
    return {baseCanonical, baseBytes, baseSha256};
}

/**
 * Verifies candidate UTF-8 byte limit and computes candidate SHA-256 digest.
 */
export function verifyPortableCandidate(
    candidate: unknown,
    ports: PortableRuntimePorts,
): {candidateCanonical: string; candidateBytes: number; candidateSha256: string} {
    const {snapshotBytes} = ports.byteLimits();
    const candidateCanonical = canonicalize(candidate);
    const candidateBytes = ports.utf8ByteLength(candidateCanonical);
    if (candidateBytes > snapshotBytes) {
        throw new WireError('limit_exceeded', `candidate workbook exceeds ${snapshotBytes} bytes`, {
            limit: snapshotBytes,
            actual: candidateBytes,
        });
    }
    const candidateSha256 = ports.sha256Hex(candidateCanonical);
    return {candidateCanonical, candidateBytes, candidateSha256};
}
