import type {ExchangeDiagnostic} from './types.ts';

const EXCEL_1904_OFFSET_DAYS = 1462;
const SERIAL_60_LEAP_BUG = 60;

export const BUILTIN_NUMFMTS: Readonly<Record<number, string>> = {
    0: 'General',
    1: '0',
    2: '0.00',
    3: '#,##0',
    4: '#,##0.00',
    9: '0%',
    10: '0.00%',
    11: '0.00E+00',
    12: '# ?/?',
    13: '# ??/??',
    14: 'yyyy-mm-dd',
    15: 'd-mmm-yy',
    16: 'd-mmm',
    17: 'mmm-yy',
    18: 'h:mm AM/PM',
    19: 'h:mm:ss AM/PM',
    20: 'h:mm',
    21: 'h:mm:ss',
    22: 'm/d/yy h:mm',
    37: '#,##0 ;(#,##0)',
    38: '#,##0 ;[Red](#,##0)',
    39: '#,##0.00;(#,##0.00)',
    40: '#,##0.00;[Red](#,##0.00)',
    45: 'mm:ss',
    46: '[h]:mm:ss',
    47: 'mmss.0',
    48: '##0.0E+0',
    49: '@',
};

const BUILTIN_CALENDAR_NUMFMT_IDS = new Set([
    14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 36, 50, 51, 54, 57, 58,
]);

export function isCalendarNumFmt(numFmtId: number, pattern?: string): boolean {
    if (!pattern) return BUILTIN_CALENDAR_NUMFMT_IDS.has(numFmtId);
    const stripped = pattern
        .replace(/"[^"]*"|[\\_*].|\[(?![hms]+\])[^\]]*\]/gi, '')
        .replace(/AM\/PM|A\/P/gi, '')
        .toLowerCase();
    return stripped.split(';').some(section => {
        const tokens = section.match(/\[[hms]+\]|y+|d+|m+|h+|s+/g) ?? [];
        return tokens.some((token, i) => {
            if (/^[yd]|^mmm/.test(token)) return true;
            // A short m token means minutes after hours or before seconds.
            return /^m{1,2}$/.test(token)
                && !/^\[?h/.test(tokens[i - 1] ?? '')
                && !/^\[?s/.test(tokens[i + 1] ?? '');
        });
    });
}

/** Preserve text for malformed ISO values and the established UTC epoch for date cells. */
export function importIsoDate(text: string): {t: 1; v: string} | {t: 2; v: number} {
    const ms = Date.parse(text);
    return Number.isFinite(ms)
        ? {t: 2, v: (ms - Date.UTC(1899, 11, 30)) / 86_400_000}
        : {t: 1, v: text};
}

export function importNumber(
    text: string, formatId: number, pattern: string | undefined, date1904: boolean, target: string,
): {value: number; warning?: ExchangeDiagnostic} | undefined {
    const num = Number(text);
    if (!Number.isFinite(num)) return undefined;
    if (!isCalendarNumFmt(formatId, pattern)) return {value: num};
    if (date1904) {
        const value = num + EXCEL_1904_OFFSET_DAYS;
        return {value, warning: {
            code: 'date1904_shifted',
            message: `Shifted 1904 date serial (${num}) by +1462 to 1900 epoch (${value}); 1900 leap-year serial 60 boundary accounted for`,
            target,
        }};
    }
    if (Math.trunc(num) === SERIAL_60_LEAP_BUG) {
        return {value: num, warning: {
            code: 'serial_60_leap_bug',
            message: 'Preserved Excel 1900 serial 60 (1900-02-29 Lotus compatibility date)',
            target,
        }};
    }
    return {value: num};
}

export function exportNumber(value: number, dateSystem: '1900' | '1904', calendar: boolean, formula: boolean): number {
    return dateSystem === '1904' && calendar && !formula ? value - EXCEL_1904_OFFSET_DAYS : value;
}

/** Built-in 14 is locale-dependent. Preserve the explicit yyyy-mm-dd pattern via a custom format. */
export function builtinFormatIds(): Map<string, number> {
    const ids = new Map<string, number>();
    for (const [id, code] of Object.entries(BUILTIN_NUMFMTS)) {
        if (id !== '14') ids.set(code, Number(id));
    }
    return ids;
}
