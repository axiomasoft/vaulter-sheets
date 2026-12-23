/**
 * Data validation evaluator for literals and calculated formula results.
 * Preserves type differences ("01" vs 1) and blank vs 0 / false semantics.
 * Failure payloads omit neighbor cell values and localized prompt/error texts.
 */
import type {ValidationIndex, ValidationOperator, ValidationRule} from './index.ts';

export type ValidationValue =
    | null
    | undefined
    | {number: number}
    | {text: string}
    | {boolean: boolean};

export interface EvaluateOptions {
    /** True when the workbook uses the 1904 date system. Defaults to false (1900). */
    date1904?: boolean;
    /** When true, unsupported rules reject writes instead of passing through. */
    strict?: boolean;
}

export type ValidationOutcome =
    | {ok: true}
    | {
        ok: false;
        reason: 'validation_failed' | 'validation_unsupported';
        ruleId: string;
        address: string;
    };

export interface ValidationTarget {
    sheetId: string;
    /** 1-based row. */
    row: number;
    /** 1-based column. */
    column: number;
    /** A1 address for diagnostics (no cell values). */
    address: string;
    /** Effective literal or calculated formula result. */
    value: ValidationValue;
    /** Distinguishes formula result verification from literal input verification. */
    isFormulaResult?: boolean;
}

export interface BatchValidationResult {
    ok: true;
}
export interface BatchValidationFailure {
    ok: false;
    code: 'precondition_failed';
    reason: 'validation_failed' | 'validation_unsupported';
    ruleId: string;
    address: string;
}

export function isBlankValue(value: ValidationValue): boolean {
    if (value === null || value === undefined) return true;
    return 'text' in value && value.text === '';
}

function compareNumeric(actual: number, operator: ValidationOperator, a: number, b?: number): boolean {
    switch (operator) {
        case 'between':
            if (b === undefined) return false;
            return actual >= Math.min(a, b) && actual <= Math.max(a, b);
        case 'notBetween':
            if (b === undefined) return false;
            return actual < Math.min(a, b) || actual > Math.max(a, b);
        case 'equal':
            return actual === a;
        case 'notEqual':
            return actual !== a;
        case 'greaterThan':
            return actual > a;
        case 'lessThan':
            return actual < a;
        case 'greaterThanOrEqual':
            return actual >= a;
        case 'lessThanOrEqual':
            return actual <= a;
    }
}

function parseFiniteNumber(raw: string | undefined): number | undefined {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (trimmed === '') return undefined;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : undefined;
}

/**
 * Parse a date bound into an Excel serial number (supporting 1900 with serial 60 and 1904 systems).
 * Accepts raw numeric serials or ISO date strings (YYYY-MM-DD).
 */
export function parseDateSerial(raw: string | undefined, date1904 = false): number | undefined {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (trimmed === '') return undefined;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return numeric;
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (!iso) return undefined;
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
    // Handle 1900 Excel leap year bug (serial 60 = 1900-02-29)
    if (!date1904 && year === 1900 && month === 2 && day === 29) return 60;
    const utcMs = Date.UTC(year, month - 1, day);
    const epochMs = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
    const diffDays = Math.round((utcMs - epochMs) / 86_400_000);
    if (!date1904 && diffDays >= 60) return diffDays + 1;
    return diffDays;
}

function parseLiteralList(formula1: string): string[] | undefined {
    const trimmed = formula1.trim();
    if (trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) {
                return parsed;
            }
        } catch {
            return undefined;
        }
        return undefined;
    }
    if (/^"(?:[^"]|"")*"$/.test(trimmed)) {
        return trimmed.slice(1, -1).replaceAll('""', '"').split(',');
    }
    return undefined;
}

/**
 * Evaluate a single cell value against one validation rule.
 * Returns only `{ok: false, reason, ruleId, address}` on failure (no neighbor values or prompt texts).
 */
export function evaluateRule(
    rule: ValidationRule,
    value: ValidationValue,
    address: string,
    options: EvaluateOptions = {},
): ValidationOutcome {
    const fail = (reason: 'validation_failed' | 'validation_unsupported'): ValidationOutcome => ({
        ok: false,
        reason,
        ruleId: rule.uid,
        address,
    });

    if (value == null || isBlankValue(value)) {
        return rule.allowBlank ? {ok: true} : fail('validation_failed');
    }

    if (!rule.supported) {
        return options.strict ? fail('validation_unsupported') : {ok: true};
    }

    const op: ValidationOperator = rule.operator ?? 'between';

    if (rule.type === 'whole' || rule.type === 'decimal') {
        if (!('number' in value)) return fail('validation_failed');
        const actual = value.number;
        if (!Number.isFinite(actual)) return fail('validation_failed');
        if (rule.type === 'whole' && !Number.isInteger(actual)) return fail('validation_failed');
        const a = parseFiniteNumber(rule.formula1);
        if (a === undefined) return options.strict ? fail('validation_unsupported') : {ok: true};
        const b = op === 'between' || op === 'notBetween' ? parseFiniteNumber(rule.formula2) : undefined;
        return compareNumeric(actual, op, a, b) ? {ok: true} : fail('validation_failed');
    }

    if (rule.type === 'list') {
        if (rule.formula1 === undefined) return options.strict ? fail('validation_unsupported') : {ok: true};
        const items = parseLiteralList(rule.formula1);
        if (!items) return options.strict ? fail('validation_unsupported') : {ok: true};
        // Preserve type distinction: text "01" only matches text "01", NOT number 1.
        if ('text' in value) {
            return items.includes(value.text) ? {ok: true} : fail('validation_failed');
        }
        if ('number' in value) {
            // Numeric cell only matches exact canonical string representation (e.g. 1 matches "1", never "01").
            return items.includes(String(value.number)) ? {ok: true} : fail('validation_failed');
        }
        if ('boolean' in value) {
            return items.includes(value.boolean ? 'TRUE' : 'FALSE') ? {ok: true} : fail('validation_failed');
        }
        return fail('validation_failed');
    }

    if (rule.type === 'date') {
        const date1904 = options.date1904 ?? false;
        let actualSerial: number | undefined;
        if ('number' in value) {
            actualSerial = Number.isFinite(value.number) ? value.number : undefined;
        } else if ('text' in value) {
            actualSerial = parseDateSerial(value.text, date1904);
        }
        if (actualSerial === undefined) return fail('validation_failed');
        const a = parseDateSerial(rule.formula1, date1904);
        if (a === undefined) return options.strict ? fail('validation_unsupported') : {ok: true};
        const b = op === 'between' || op === 'notBetween' ? parseDateSerial(rule.formula2, date1904) : undefined;
        return compareNumeric(actualSerial, op, a, b) ? {ok: true} : fail('validation_failed');
    }

    return options.strict ? fail('validation_unsupported') : {ok: true};
}

/**
 * Validate a batch of targets (including dependent formula results not in changed_ranges).
 * Stops at the first violation so callers abort the entire command batch atomically.
 */
export function validateTargets(
    index: ValidationIndex,
    targets: readonly ValidationTarget[],
    options: EvaluateOptions = {},
): BatchValidationResult | BatchValidationFailure {
    for (const target of targets) {
        const rules = index.rulesAt(target.sheetId, target.row, target.column);
        for (const rule of rules) {
            const outcome = evaluateRule(rule, target.value, target.address, options);
            if (!outcome.ok) {
                return {
                    ok: false,
                    code: 'precondition_failed',
                    reason: outcome.reason,
                    ruleId: outcome.ruleId,
                    address: outcome.address,
                };
            }
        }
    }
    return {ok: true};
}
