export type ChartType = 'line' | 'bar';

export type MissingValuePolicy = 'gap' | 'zero' | 'skip';

export interface ChartAnchor {
    sheetId: string;
    row: number;
    col: number;
    widthPt: number;
    heightPt: number;
}

export interface ChartDefinition {
    id: string;
    type: ChartType;
    title: string;
    categorySource: string;
    valueSource: string;
    categories: readonly string[];
    values: readonly (number | null | undefined)[];
    missingPolicy: MissingValuePolicy;
    unit: string;
    anchor: ChartAnchor;
    marker: string;
    writable?: false;
}

export interface ChartPoint {
    index: number;
    category: string;
    value: number | null;
    isMissing: boolean;
}

export interface ChartLayout {
    id: string;
    type: ChartType;
    title: string;
    unit: string;
    marker: string;
    minValue: number;
    maxValue: number;
    hasNegative: boolean;
    zeroAxisVisible: boolean;
    /** Normalized position of zero axis from bottom (0) to top (1). */
    zeroAxisRatio: number;
    points: ChartPoint[];
    missingPolicy: MissingValuePolicy;
    anchor: ChartAnchor;
    writable: false;
}

export interface AccessibleChartTable {
    caption: string;
    unit: string;
    columns: [string, string];
    rows: Array<{ category: string; value: number | null; displayValue: string }>;
}

export function buildChartLayout(definition: ChartDefinition): ChartLayout {
    const points: ChartPoint[] = [];
    const numericValues: number[] = [];

    for (let i = 0; i < definition.categories.length; i += 1) {
        const category = definition.categories[i] ?? '';
        const raw = definition.values[i];
        const isMissing = raw === null || raw === undefined || !Number.isFinite(raw);

        if (isMissing) {
            if (definition.missingPolicy === 'skip') {
                continue;
            }
            if (definition.missingPolicy === 'zero') {
                points.push({ index: i, category, value: 0, isMissing: true });
                numericValues.push(0);
            } else {
                points.push({ index: i, category, value: null, isMissing: true });
            }
        } else {
            points.push({ index: i, category, value: raw, isMissing: false });
            numericValues.push(raw);
        }
    }

    const rawMin = numericValues.length > 0 ? Math.min(...numericValues) : 0;
    const rawMax = numericValues.length > 0 ? Math.max(...numericValues) : 0;
    const minValue = Math.min(0, rawMin);
    const maxValue = Math.max(0, rawMax);
    const span = maxValue - minValue;
    const zeroAxisRatio = span === 0 ? 0 : (0 - minValue) / span;

    return {
        id: definition.id,
        type: definition.type,
        title: definition.title,
        unit: definition.unit,
        marker: definition.marker,
        minValue,
        maxValue,
        hasNegative: rawMin < 0,
        zeroAxisVisible: minValue <= 0 && maxValue >= 0,
        zeroAxisRatio,
        points,
        missingPolicy: definition.missingPolicy,
        anchor: { ...definition.anchor },
        writable: false,
    };
}

export function buildAccessibleTable(definition: ChartDefinition): AccessibleChartTable {
    const rows = definition.categories.map((category, i) => {
        const raw = definition.values[i];
        const isMissing = raw === null || raw === undefined || !Number.isFinite(raw);
        return {
            category,
            value: isMissing ? null : raw,
            displayValue: isMissing ? 'missing' : `${raw}${definition.unit ? ` ${definition.unit}` : ''}`,
        };
    });

    return {
        caption: definition.title,
        unit: definition.unit,
        columns: ['Category', definition.unit ? `Value (${definition.unit})` : 'Value'],
        rows,
    };
}

export function shiftChartReferences(
    anchor: ChartAnchor,
    deltaRows: number,
    deltaCols: number,
): ChartAnchor {
    return {
        ...anchor,
        row: Math.max(0, anchor.row + deltaRows),
        col: Math.max(0, anchor.col + deltaCols),
    };
}
