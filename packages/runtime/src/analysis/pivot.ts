export type PivotAggregation = 'SUM' | 'COUNT';

export type PivotCellValue = number | string | boolean | null | undefined;

export interface PivotFieldSpec {
    id: string;
    label?: string;
}

export interface PivotFilterSpec {
    fieldId: string;
    equals: PivotCellValue[];
}

export interface PivotDefinition {
    table_id: string;
    rowField: PivotFieldSpec;
    valueField: PivotFieldSpec;
    aggregation: PivotAggregation;
    filter?: PivotFilterSpec;
    marker: string;
}

export type PivotDiagnosticCode =
    | 'EXCLUDED_TEXT_VALUE'
    | 'EXCLUDED_BOOLEAN_VALUE'
    | 'EXCLUDED_EMPTY_VALUE'
    | 'STALE_MARKER';

export interface PivotDiagnostic {
    code: PivotDiagnosticCode;
    rowIndex: number;
    fieldId: string;
    rawValue: PivotCellValue;
    message: string;
}

export interface PivotBucket {
    key: string;
    sum: number;
    count: number;
    value: number;
    excludedTextCount: number;
    excludedEmptyCount: number;
    excludedBooleanCount: number;
}

export interface PivotResult {
    table_id: string;
    rowFieldId: string;
    valueFieldId: string;
    aggregation: PivotAggregation;
    marker: string;
    buckets: PivotBucket[];
    total: {
        sum: number;
        count: number;
        value: number;
        excludedTextCount: number;
        excludedEmptyCount: number;
        excludedBooleanCount: number;
    };
    diagnostics: PivotDiagnostic[];
    stale: boolean;
}

export type PivotRowRecord = Record<string, PivotCellValue>;

export function classifyPivotValue(
    value: PivotCellValue,
): 'number' | 'text' | 'empty' | 'boolean' {
    if (value === null || value === undefined || value === '') {
        return 'empty';
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? 'number' : 'empty';
    }
    if (typeof value === 'boolean') {
        return 'boolean';
    }
    return 'text';
}

export function excelSerial1900ToIsoDate(serial: number): string {
    // Excel 1900 date system includes the historical 1900-02-29 leap-year bug.
    const adjusted = serial >= 60 ? serial - 1 : serial;
    const epochMs = Date.UTC(1899, 11, 31);
    const ms = epochMs + adjusted * 86_400_000;
    const d = new Date(ms);
    const year = d.getUTCFullYear();
    const month = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

export function formatPivotRowKey(raw: PivotCellValue, isDateSerial = false): string {
    if (raw === null || raw === undefined || raw === '') {
        return '(empty)';
    }
    if (isDateSerial && typeof raw === 'number' && Number.isFinite(raw)) {
        return excelSerial1900ToIsoDate(raw);
    }
    return String(raw);
}

export function isPivotStale(cachedMarker: string, currentMarker: string): boolean {
    return cachedMarker !== currentMarker;
}

export function recomputePivotData(
    definition: PivotDefinition,
    rows: readonly PivotRowRecord[],
    options?: {
        currentMarker?: string;
        dateSerialRowField?: boolean;
    },
): PivotResult {
    const diagnostics: PivotDiagnostic[] = [];
    const bucketMap = new Map<string, PivotBucket>();

    let totalSum = 0;
    let totalCount = 0;
    let totalExcludedText = 0;
    let totalExcludedEmpty = 0;
    let totalExcludedBoolean = 0;

    for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i] ?? {};

        if (definition.filter) {
            const filterVal = row[definition.filter.fieldId];
            if (!definition.filter.equals.includes(filterVal)) {
                continue;
            }
        }

        const key = formatPivotRowKey(
            row[definition.rowField.id],
            options?.dateSerialRowField === true,
        );
        let bucket = bucketMap.get(key);
        if (!bucket) {
            bucket = {
                key,
                sum: 0,
                count: 0,
                value: 0,
                excludedTextCount: 0,
                excludedEmptyCount: 0,
                excludedBooleanCount: 0,
            };
            bucketMap.set(key, bucket);
        }

        const rawValue = row[definition.valueField.id];
        const kind = classifyPivotValue(rawValue);

        if (kind === 'number') {
            const num = rawValue as number;
            bucket.sum += num;
            bucket.count += 1;
            totalSum += num;
            totalCount += 1;
        } else if (kind === 'text') {
            bucket.excludedTextCount += 1;
            totalExcludedText += 1;
            diagnostics.push({
                code: 'EXCLUDED_TEXT_VALUE',
                rowIndex: i,
                fieldId: definition.valueField.id,
                rawValue,
                message: `Excluded text value ${JSON.stringify(rawValue)} from numeric ${definition.aggregation}`,
            });
        } else if (kind === 'boolean') {
            bucket.excludedBooleanCount += 1;
            totalExcludedBoolean += 1;
            diagnostics.push({
                code: 'EXCLUDED_BOOLEAN_VALUE',
                rowIndex: i,
                fieldId: definition.valueField.id,
                rawValue,
                message: `Excluded boolean value ${String(rawValue)} from numeric ${definition.aggregation}`,
            });
        } else {
            bucket.excludedEmptyCount += 1;
            totalExcludedEmpty += 1;
        }
    }

    const buckets = Array.from(bucketMap.values()).map((b) => ({
        ...b,
        value: definition.aggregation === 'SUM' ? b.sum : b.count,
    }));

    const stale =
        options?.currentMarker !== undefined &&
        isPivotStale(definition.marker, options.currentMarker);

    if (stale) {
        diagnostics.push({
            code: 'STALE_MARKER',
            rowIndex: -1,
            fieldId: definition.valueField.id,
            rawValue: definition.marker,
            message: `Pivot marker ${definition.marker} does not match current marker ${options.currentMarker}`,
        });
    }

    return {
        table_id: definition.table_id,
        rowFieldId: definition.rowField.id,
        valueFieldId: definition.valueField.id,
        aggregation: definition.aggregation,
        marker: definition.marker,
        buckets,
        total: {
            sum: totalSum,
            count: totalCount,
            value: definition.aggregation === 'SUM' ? totalSum : totalCount,
            excludedTextCount: totalExcludedText,
            excludedEmptyCount: totalExcludedEmpty,
            excludedBooleanCount: totalExcludedBoolean,
        },
        diagnostics,
        stale,
    };
}

export class PivotCache {
    private entries = new Map<string, PivotResult>();

    get(key: string, currentMarker: string): PivotResult | null {
        const hit = this.entries.get(key);
        if (!hit) {
            return null;
        }
        if (isPivotStale(hit.marker, currentMarker)) {
            this.entries.delete(key);
            return null;
        }
        return hit;
    }

    set(key: string, result: PivotResult): void {
        this.entries.set(key, result);
    }

    invalidateByMarker(currentMarker: string): number {
        let removed = 0;
        for (const [key, result] of this.entries.entries()) {
            if (isPivotStale(result.marker, currentMarker)) {
                this.entries.delete(key);
                removed += 1;
            }
        }
        return removed;
    }

    clear(): void {
        this.entries.clear();
    }
}
