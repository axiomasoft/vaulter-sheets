import { readFileSync } from 'node:fs';

/** Shared formula vector. Copied into examples/workbook.json from the upstream Vaulter spreadsheet vector. */
export function loadCorpus() {
    const url = new URL('../../examples/workbook.json', import.meta.url);
    const text = readFileSync(url, 'utf8');
    return { url: url.pathname, book: JSON.parse(text), bytes: Buffer.byteLength(text) };
}

export function step(book, action) {
    return book.steps.find((item) => item.action === action);
}

export function percentile(samples, p) {
    const sorted = [...samples].sort((a, b) => a - b);
    if (sorted.length === 0) return null;
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[index];
}

export function summarize(samples) {
    return {
        n: samples.length,
        p50_ms: percentile(samples, 50),
        p95_ms: percentile(samples, 95),
        max_ms: samples.length ? Math.max(...samples) : null,
    };
}

export function formulaCases() {
    return JSON.parse(readFileSync(new URL('./formula-cases.json', import.meta.url), 'utf8'));
}

/** Only approved function/error labels leave this counter, including for user-defined names. */
export function countFormulaUsage(workbooks) {
    const allowed = new Set([...formulaCases().cases.map(([name]) => name), 'SEQUENCE']);
    const errors = new Set(['#DIV/0!', '#N/A', '#REF!', '#VALUE!', '#NAME?', '#NUM!', '#NULL!', '#SPILL!']);
    const counts = {formulas: 0, functions: {}, errors: {}};
    const increment = (map, key) => { map[key] = (map[key] ?? 0) + 1; };
    for (const book of workbooks) {
        for (const sheet of Object.values(book.native.sheets)) {
            for (const row of Object.values(sheet.cellData ?? {})) {
                for (const cell of Object.values(row)) {
                    if (typeof cell?.f !== 'string' || !cell.f.startsWith('=')) continue;
                    counts.formulas++;
                    const source = cell.f.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/g, ' ');
                    for (const match of source.matchAll(/([A-Z_][A-Z_0-9.]*)\s*\(/gi)) {
                        const name = match[1].toUpperCase().replace(/^_XLFN\./, '');
                        increment(counts.functions, allowed.has(name) ? name : 'other');
                    }
                    if (cell.t !== 4 && errors.has(cell.v)) increment(counts.errors, cell.v);
                }
            }
        }
    }
    return counts;
}
