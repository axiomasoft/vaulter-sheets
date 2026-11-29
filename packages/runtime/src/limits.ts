import type {ExchangeFormat} from './exchange/types.ts';

export const DEFAULT_SNAPSHOT_BYTES = 33_554_432;
export const DEFAULT_MESSAGE_BYTES = 67_108_864;
export const DEFAULT_EXCHANGE_BYTES = 33_554_432;

export const RESPONSE_BYTE_LIMIT_MESSAGE = 'response exceeds byte limit';
export const SPARSE_FRAME_BUDGET_MESSAGE = 'projection read exceeds the frame budget';

export const MIN_SNAPSHOT_BYTES = 1;
export const MIN_MESSAGE_BYTES = 1_024;
export const MAX_MESSAGE_BYTES = 134_217_728;
export const MIN_EXCHANGE_BYTES = 1;
export const MAX_EXCHANGE_BYTES = 134_217_728;

export const VX01_HEADER_BYTES = 8;
export const MAX_METADATA_RESERVE_BYTES = 65_536;

export class RuntimeConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RuntimeConfigError';
    }
}

export interface RuntimeLimits {
    snapshotBytes: number;
    messageBytes: number;
    importBytes: number;
    exportBytes: number;
    formats: ExchangeFormat[];
    metadataReserveBytes: number;
}

export interface RuntimeCapabilities {
    ready: true;
    limits: {
        snapshot_bytes: number;
        message_bytes: number;
        import_bytes: number;
        export_bytes: number;
    };
    formats: ExchangeFormat[];
}

function parseIntLimit(
    raw: string | undefined,
    name: string,
    fallback: number,
    min: number,
    max: number,
): number {
    if (raw === undefined || raw === '') {
        return fallback;
    }
    const trimmed = raw.trim();
    if (!/^(?:0|-?[1-9]\d*)$/.test(trimmed)) {
        throw new RuntimeConfigError(`${name} must be an integer between ${min} and ${max}`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        throw new RuntimeConfigError(`${name} must be an integer between ${min} and ${max}`);
    }
    return parsed;
}

export function parseExchangeFormats(raw: string | undefined): ExchangeFormat[] {
    if (raw === undefined || raw.trim() === '') {
        return [];
    }
    const seen = new Set<ExchangeFormat>();
    for (const part of raw.split(',')) {
        const normalized = part.trim().toLowerCase();
        if (normalized === '') {
            continue;
        }
        if (normalized !== 'csv' && normalized !== 'xlsx') {
            throw new RuntimeConfigError(`SHEETS_EXCHANGE_FORMATS contains unknown format "${normalized}"`);
        }
        seen.add(normalized);
    }
    return [...seen].sort();
}

export function parseRuntimeLimits(env: NodeJS.ProcessEnv = process.env): RuntimeLimits {
    const messageBytes = parseIntLimit(
        env.SHEETS_MAX_MESSAGE_BYTES,
        'SHEETS_MAX_MESSAGE_BYTES',
        DEFAULT_MESSAGE_BYTES,
        MIN_MESSAGE_BYTES,
        MAX_MESSAGE_BYTES,
    );
    const snapshotBytes = parseIntLimit(
        env.SHEETS_MAX_SNAPSHOT_BYTES,
        'SHEETS_MAX_SNAPSHOT_BYTES',
        DEFAULT_SNAPSHOT_BYTES,
        MIN_SNAPSHOT_BYTES,
        MAX_MESSAGE_BYTES - 1,
    );

    const legacyExchange = env.SHEETS_EXCHANGE_MAX_BYTES;
    const importRaw = env.SHEETS_EXCHANGE_MAX_IMPORT_BYTES;
    const importBytes = importRaw !== undefined && importRaw !== ''
        ? parseIntLimit(importRaw, 'SHEETS_EXCHANGE_MAX_IMPORT_BYTES', DEFAULT_EXCHANGE_BYTES, MIN_EXCHANGE_BYTES, MAX_EXCHANGE_BYTES)
        : parseIntLimit(legacyExchange, 'SHEETS_EXCHANGE_MAX_BYTES', DEFAULT_EXCHANGE_BYTES, MIN_EXCHANGE_BYTES, MAX_EXCHANGE_BYTES);

    const exportRaw = env.SHEETS_EXCHANGE_MAX_EXPORT_BYTES;
    const exportBytes = exportRaw !== undefined && exportRaw !== ''
        ? parseIntLimit(exportRaw, 'SHEETS_EXCHANGE_MAX_EXPORT_BYTES', DEFAULT_EXCHANGE_BYTES, MIN_EXCHANGE_BYTES, MAX_EXCHANGE_BYTES)
        : parseIntLimit(legacyExchange, 'SHEETS_EXCHANGE_MAX_BYTES', DEFAULT_EXCHANGE_BYTES, MIN_EXCHANGE_BYTES, MAX_EXCHANGE_BYTES);

    const formats = parseExchangeFormats(env.SHEETS_EXCHANGE_FORMATS);

    if (snapshotBytes >= messageBytes) {
        throw new RuntimeConfigError(
            `SHEETS_MAX_SNAPSHOT_BYTES (${snapshotBytes}) must be strictly less than SHEETS_MAX_MESSAGE_BYTES (${messageBytes})`,
        );
    }

    const metadataReserveBytes = Math.min(MAX_METADATA_RESERVE_BYTES, Math.floor(messageBytes / 4));
    if (formats.length > 0) {
        const maxPayload = messageBytes - VX01_HEADER_BYTES - metadataReserveBytes;
        if (snapshotBytes > maxPayload) {
            throw new RuntimeConfigError(
                `SHEETS_MAX_SNAPSHOT_BYTES (${snapshotBytes}) exceeds exchange budget ${maxPayload} (M - 8 - H)`,
            );
        }
        if (importBytes > maxPayload) {
            throw new RuntimeConfigError(
                `SHEETS_EXCHANGE_MAX_IMPORT_BYTES (${importBytes}) exceeds exchange budget ${maxPayload} (M - 8 - H)`,
            );
        }
        if (exportBytes > maxPayload) {
            throw new RuntimeConfigError(
                `SHEETS_EXCHANGE_MAX_EXPORT_BYTES (${exportBytes}) exceeds exchange budget ${maxPayload} (M - 8 - H)`,
            );
        }
    }

    return {
        snapshotBytes,
        messageBytes,
        importBytes,
        exportBytes,
        formats,
        metadataReserveBytes,
    };
}

export function formatCapabilities(limits: RuntimeLimits): RuntimeCapabilities {
    return {
        ready: true,
        limits: {
            snapshot_bytes: limits.snapshotBytes,
            message_bytes: limits.messageBytes,
            import_bytes: limits.importBytes,
            export_bytes: limits.exportBytes,
        },
        formats: [...limits.formats],
    };
}
