import {zipSync, unzipSync} from 'fflate';
import {ExchangeError} from './types.ts';
import {
    assertOnlyTouchedEntriesChanged,
    indexWorksheetCells,
    sha256Bytes,
    sha256Text,
    type PlannedCellEdit,
    type XlsxPatchPlan,
} from './xlsx-plan.ts';

export interface CellValuePatchResult {
    xml: string;
    beforePrefixSha256: string;
    afterSuffixSha256: string;
    valueStart: number;
    valueEnd: number;
}

export interface XlsxPatchResult {
    bytes: Buffer;
    output_sha256: string;
    source_sha256: string;
    touched: string[];
    added: string[];
    removed: string[];
    cell_checksums: Record<string, {before_sha256: string; after_sha256: string}>;
}

/**
 * Locates the exact byte/char span of the `<v>...</v>` text inside a single cell `<c r="REF">`.
 * Supports optional XML namespace prefixes (e.g. `x:c`, `x:v`).
 * Rejects missing cells, formula cells (`<f>`), and duplicate competing `<c>` elements.
 */
export function locateCellValueSpan(
    xml: string,
    targetRef: string,
    partPath: string,
): {start: number; end: number; value: string} {
    indexWorksheetCells(xml, partPath);

    const escapedRef = targetRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Match opening <c ... r="REF" ...> (with optional namespace prefix like x:)
    const openTagRe = new RegExp(
        `<(?:[A-Za-z_][\\w.-]*:)?c\\b([^>]*\\br\\s*=\\s*["']${escapedRef}["'][^>]*)>`,
        'gi',
    );
    const matches = [...xml.matchAll(openTagRe)];
    if (matches.length === 0) {
        throw new ExchangeError('unsupported_content', `Cell ${targetRef} not found in ${partPath}`, {
            reason: 'missing_cell',
            target: `${partPath}!${targetRef}`,
        });
    }
    if (matches.length > 1) {
        throw new ExchangeError('unsupported_content', `Duplicate competing <c> element for ${targetRef} in ${partPath}`, {
            reason: 'duplicate_cell_ref',
            target: `${partPath}!${targetRef}`,
        });
    }

    const openMatch = matches[0];
    const attrs = openMatch[1];
    if (attrs.trimEnd().endsWith('/')) {
        throw new ExchangeError('unsupported_content', `Cell ${targetRef} is self-closing without <v> in ${partPath}`, {
            reason: 'missing_cell',
            target: `${partPath}!${targetRef}`,
        });
    }

    const bodyStart = openMatch.index! + openMatch[0].length;
    const closeTagRe = /<\/(?:[A-Za-z_][\w.-]*:)?c\s*>/g;
    closeTagRe.lastIndex = bodyStart;
    const closeMatch = closeTagRe.exec(xml);
    if (!closeMatch) {
        throw new ExchangeError('unsafe_archive', `Unclosed <c> element for ${targetRef} in ${partPath}`, {
            reason: 'malformed_xml',
        });
    }

    const body = xml.slice(bodyStart, closeMatch.index);
    if (/<(?:[A-Za-z_][\w.-]*:)?f\b/i.test(body)) {
        throw new ExchangeError('unsupported_content', `Cell ${targetRef} contains a formula and cannot be patched in place`, {
            reason: 'formula_cell',
            target: `${partPath}!${targetRef}`,
        });
    }

    const vRe = /<(?:[A-Za-z_][\w.-]*:)?v\b[^>]*>([^<]*)<\/(?:[A-Za-z_][\w.-]*:)?v\s*>/;
    const vMatch = vRe.exec(body);
    if (!vMatch) {
        throw new ExchangeError('unsupported_content', `Cell ${targetRef} has no numeric <v> element in ${partPath}`, {
            reason: 'missing_cell',
            target: `${partPath}!${targetRef}`,
        });
    }

    const fullV = vMatch[0];
    const innerValue = vMatch[1];
    const openEnd = fullV.indexOf('>') + 1;
    const start = bodyStart + vMatch.index + openEnd;
    const end = start + innerValue.length;
    return {start, end, value: innerValue};
}

/**
 * Replaces only the `<v>` text of `edit.ref` while keeping every byte before and after identical.
 */
export function patchCellValueInXml(xml: string, edit: PlannedCellEdit): CellValuePatchResult {
    const span = locateCellValueSpan(xml, edit.ref, edit.part);
    if (span.value !== edit.old_value) {
        throw new ExchangeError(
            'base_mismatch',
            `Expected value "${edit.old_value}" at ${edit.part}!${edit.ref}, found "${span.value}"`,
            {reason: 'value_mismatch', target: `${edit.part}!${edit.ref}`},
        );
    }

    const prefix = xml.slice(0, span.start);
    const suffix = xml.slice(span.end);
    const beforePrefixSha256 = sha256Text(prefix);
    const afterSuffixSha256 = sha256Text(suffix);

    const patched = `${prefix}${edit.new_value}${suffix}`;
    return {
        xml: patched,
        beforePrefixSha256,
        afterSuffixSha256,
        valueStart: span.start,
        valueEnd: span.start + edit.new_value.length,
    };
}

/**
 * Verifies that `afterXml` differs from `beforeXml` solely inside the `<v>` text of `targetRef`.
 * Even a single altered attribute or whitespace character outside `<v>` causes rejection.
 */
export function verifyPatchedXmlDiff(
    beforeXml: string,
    afterXml: string,
    targetRef: string,
    partPath: string,
): void {
    const beforeSpan = locateCellValueSpan(beforeXml, targetRef, partPath);
    const afterSpan = locateCellValueSpan(afterXml, targetRef, partPath);

    const beforePrefix = beforeXml.slice(0, beforeSpan.start);
    const afterPrefix = afterXml.slice(0, afterSpan.start);
    const beforeSuffix = beforeXml.slice(beforeSpan.end);
    const afterSuffix = afterXml.slice(afterSpan.end);

    if (sha256Text(beforePrefix) !== sha256Text(afterPrefix) || sha256Text(beforeSuffix) !== sha256Text(afterSuffix)) {
        throw new ExchangeError(
            'unsafe_archive',
            `Unexpected XML change outside <v> of ${partPath}!${targetRef}`,
            {reason: 'unexpected_xml_diff', target: `${partPath}!${targetRef}`},
        );
    }
}

/**
 * Applies an `XlsxPatchPlan` to raw XLSX bytes after verifying `source_sha256`,
 * patching only the targeted `<v>` nodes, and checking that untouched ZIP entries are byte-identical.
 */
export function applyXlsxPatchPlan(sourceBytes: Buffer, plan: XlsxPatchPlan): XlsxPatchResult {
    const actualSourceSha = sha256Bytes(sourceBytes);
    if (actualSourceSha !== plan.source_sha256) {
        throw new ExchangeError(
            'base_mismatch',
            `Source hash mismatch before patch: expected ${plan.source_sha256}, got ${actualSourceSha}`,
            {reason: 'base_mismatch'},
        );
    }

    const rawEntries = unzipSync(new Uint8Array(sourceBytes));
    const beforeFiles = new Map<string, Buffer>();
    for (const [name, data] of Object.entries(rawEntries)) {
        beforeFiles.set(name, Buffer.from(data));
    }

    const cellChecksums: Record<string, {before_sha256: string; after_sha256: string}> = {};
    const outObj: Record<string, Uint8Array> = {};
    for (const [name, buf] of beforeFiles) {
        outObj[name] = buf;
    }

    const editsByPart = new Map<string, PlannedCellEdit[]>();
    for (const edit of plan.edits) {
        const list = editsByPart.get(edit.part) ?? [];
        list.push(edit);
        editsByPart.set(edit.part, list);
    }

    for (const [part, partEdits] of editsByPart) {
        const originalBuf = beforeFiles.get(part);
        if (!originalBuf) {
            throw new ExchangeError('unsupported_content', `Target part missing: ${part}`, {
                reason: 'missing_cell',
                target: part,
            });
        }
        let xml = originalBuf.toString('utf8');
        for (const edit of partEdits) {
            const prevXml = xml;
            const res = patchCellValueInXml(xml, edit);
            verifyPatchedXmlDiff(prevXml, res.xml, edit.ref, edit.part);
            xml = res.xml;
            cellChecksums[`${part}!${edit.ref}`] = {
                before_sha256: res.beforePrefixSha256,
                after_sha256: res.afterSuffixSha256,
            };
        }
        outObj[part] = Buffer.from(xml, 'utf8');
    }

    const patchedBytes = Buffer.from(zipSync(outObj, {level: 6}));
    const afterRaw = unzipSync(new Uint8Array(patchedBytes));
    const afterFiles = new Map<string, Buffer>();
    for (const [name, data] of Object.entries(afterRaw)) {
        afterFiles.set(name, Buffer.from(data));
    }

    assertOnlyTouchedEntriesChanged(beforeFiles, afterFiles, plan.touched);

    return {
        bytes: patchedBytes,
        output_sha256: sha256Bytes(patchedBytes),
        source_sha256: actualSourceSha,
        touched: [...plan.touched],
        added: [],
        removed: [],
        cell_checksums: cellChecksums,
    };
}
