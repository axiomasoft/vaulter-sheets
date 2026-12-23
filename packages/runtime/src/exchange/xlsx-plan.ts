import {createHash} from 'node:crypto';
import {SaxesParser} from 'saxes';
import {ExchangeError, type ExchangeDiagnostic, type JsonObject} from './types.ts';

export type PatchRefusalReason =
    | 'range_delete'
    | 'external_link'
    | 'chart_part'
    | 'pivot_table'
    | 'active_content'
    | 'digital_signature'
    | 'incomplete_history'
    | 'duplicate_cell_ref'
    | 'unknown_sheet_rel'
    | 'formula_cell'
    | 'missing_cell'
    | 'base_mismatch'
    | 'value_mismatch'
    | 'unexpected_part_change'
    | 'unexpected_xml_diff';

export interface SheetRelationship {
    name: string;
    sheetId: string;
    rId: string;
    partPath: string;
}

export interface CellEditInput {
    sheet_id: string;
    rId?: string;
    ref: string;
    old_value: string | number;
    new_value: string | number;
    kind?: 'set_number' | 'range_delete' | 'structural';
}

export interface PlannedCellEdit {
    sheet_id: string;
    rId: string;
    part: string;
    ref: string;
    old_value: string;
    new_value: string;
}

export interface XlsxPatchPlan {
    source_sha256: string;
    base_revision: number;
    touched: string[];
    added: string[];
    removed: string[];
    edits: PlannedCellEdit[];
    sheet_map: Record<string, string>;
}

export const ALLOWED_FALLBACK_ACTIONS = ['download_original', 'export_normalized_copy'] as const;

export function sha256Bytes(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
}

export function sha256Text(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeRelTarget(target: string): string {
    const cleaned = target.replace(/\\/g, '/').replace(/^\/+/, '');
    if (cleaned.startsWith('xl/')) {
        return cleaned;
    }
    return `xl/${cleaned}`;
}

export function makeCopyOnlyDiagnostic(
    reason: PatchRefusalReason,
    message: string,
    target?: string,
    extra: JsonObject = {},
): ExchangeDiagnostic {
    return {
        code: reason,
        message,
        ...(target ? {target} : {}),
        detail: {
            reason,
            allowed_actions: [...ALLOWED_FALLBACK_ACTIONS],
            ...extra,
        },
    };
}

function failPlan(reason: PatchRefusalReason, message: string, target?: string, extra: JsonObject = {}): never {
    const diagnostic = makeCopyOnlyDiagnostic(reason, message, target, extra);
    throw new ExchangeError('unsupported_content', message, {
        ...diagnostic.detail,
        ...(target ? {target} : {}),
    });
}

/**
 * Parses `xl/workbook.xml` and `xl/_rels/workbook.xml.rels` into a map of `rId -> SheetRelationship`.
 */
export function parseSheetRelationships(workbookXml: string, workbookRelsXml: string): Map<string, SheetRelationship> {
    const relTargets = new Map<string, string>();
    const relParser = new SaxesParser({xmlns: true, position: false});
    relParser.on('doctype', () => {
        throw new ExchangeError('unsafe_archive', 'DOCTYPE is forbidden in workbook.xml.rels');
    });
    relParser.on('opentag', tag => {
        if (tag.local !== 'Relationship') return;
        const id = tag.attributes.Id?.value;
        const target = tag.attributes.Target?.value;
        if (id && target) {
            relTargets.set(id, normalizeRelTarget(target));
        }
    });
    relParser.write(workbookRelsXml).close();

    const result = new Map<string, SheetRelationship>();
    const wbParser = new SaxesParser({xmlns: true, position: false});
    wbParser.on('doctype', () => {
        throw new ExchangeError('unsafe_archive', 'DOCTYPE is forbidden in workbook.xml');
    });
    wbParser.on('opentag', tag => {
        if (tag.local !== 'sheet') return;
        const name = tag.attributes.name?.value ?? '';
        const sheetId = tag.attributes.sheetId?.value ?? '';
        const rId = tag.attributes['r:id']?.value ??
            Object.entries(tag.attributes).find(([, attr]) => attr.local === 'id')?.[1]?.value ??
            '';
        if (!rId) return;
        const partPath = relTargets.get(rId);
        if (!partPath) {
            failPlan('unknown_sheet_rel', `Sheet relationship ${rId} is missing in workbook.xml.rels`, rId);
        }
        result.set(rId, {name, sheetId, rId, partPath});
    });
    wbParser.write(workbookXml).close();
    return result;
}

/**
 * Indexes all `<c>` elements in a worksheet XML part by their `r` attribute.
 * Throws `duplicate_cell_ref` if two competing `<c>` elements share the same `r`.
 */
export function indexWorksheetCells(sheetXml: string, partPath: string): Set<string> {
    const seen = new Set<string>();
    const parser = new SaxesParser({xmlns: true, position: false});
    parser.on('doctype', () => {
        throw new ExchangeError('unsafe_archive', `DOCTYPE is forbidden in ${partPath}`);
    });
    parser.on('opentag', tag => {
        if (tag.local !== 'c') return;
        const ref = tag.attributes.r?.value?.toUpperCase();
        if (!ref) return;
        if (seen.has(ref)) {
            failPlan(
                'duplicate_cell_ref',
                `Duplicate competing <c> element for cell ${ref} in ${partPath}`,
                `${partPath}!${ref}`,
            );
        }
        seen.add(ref);
    });
    parser.write(sheetXml).close();
    return seen;
}

/**
 * Checks archive entries for parts unsupported by in-place numeric literal patching.
 */
export function assertPatchableArchiveParts(files: Map<string, Buffer>): void {
    for (const name of files.keys()) {
        const lower = name.toLowerCase();
        if (lower.startsWith('xl/externallinks/')) {
            failPlan(
                'external_link',
                `External link part blocks in-place patch: ${name}. Use download_original or export_normalized_copy.`,
                name,
            );
        }
        if (lower.startsWith('xl/charts/') || lower.startsWith('xl/chartsheets/')) {
            failPlan(
                'chart_part',
                `Chart part blocks in-place patch: ${name}. Use download_original or export_normalized_copy.`,
                name,
            );
        }
        if (lower.startsWith('xl/pivottables/') || lower.startsWith('xl/pivotcache/')) {
            failPlan(
                'pivot_table',
                `Pivot table part blocks in-place patch: ${name}. Use download_original or export_normalized_copy.`,
                name,
            );
        }
        if (lower.includes('vbaproject') || lower.startsWith('xl/activex/') || lower.startsWith('xl/embeddings/')) {
            failPlan(
                'active_content',
                `Active or embedded content blocks in-place patch: ${name}. Use download_original or export_normalized_copy.`,
                name,
            );
        }
        if (lower.startsWith('_xmlsignatures/')) {
            failPlan(
                'digital_signature',
                `Digital signature blocks in-place patch: ${name}. Use download_original or export_normalized_copy.`,
                name,
            );
        }
    }
}

/**
 * Builds an in-place numeric literal patch plan, coalescing edits to the same cell
 * from initial value -> final value. An edit followed by its revert yields an empty plan.
 */
export function planCellEditsToXlsx(params: {
    files: Map<string, Buffer>;
    xmlTexts: Map<string, string>;
    sourceSha256: string;
    baseRevision: number;
    edits: CellEditInput[];
    historyComplete?: boolean;
}): XlsxPatchPlan {
    const {files, xmlTexts, sourceSha256, baseRevision, edits, historyComplete = true} = params;
    if (!historyComplete) {
        failPlan(
            'incomplete_history',
            'Incomplete edit history excludes in-place patching. Use download_original or export_normalized_copy.',
        );
    }

    assertPatchableArchiveParts(files);

    const workbookXml = xmlTexts.get('xl/workbook.xml');
    const workbookRelsXml = xmlTexts.get('xl/_rels/workbook.xml.rels');
    if (!workbookXml || !workbookRelsXml) {
        failPlan('unknown_sheet_rel', 'Missing xl/workbook.xml or xl/_rels/workbook.xml.rels');
    }

    const relationships = parseSheetRelationships(workbookXml, workbookRelsXml);
    const sheetMap: Record<string, string> = {};
    const bySheetId = new Map<string, SheetRelationship>();
    for (const rel of relationships.values()) {
        sheetMap[rel.rId] = rel.partPath;
        bySheetId.set(rel.sheetId, rel);
        bySheetId.set(rel.name, rel);
    }

    // Coalesce edits per (part, ref) from first old_value to last new_value.
    const coalesced = new Map<string, PlannedCellEdit>();
    const indexedParts = new Set<string>();

    for (const edit of edits) {
        if (edit.kind === 'range_delete' || edit.kind === 'structural') {
            failPlan(
                'range_delete',
                `Structural/range deletion blocks in-place patch (${edit.ref}). Use download_original or export_normalized_copy.`,
                edit.ref,
            );
        }

        const rel = (edit.rId ? relationships.get(edit.rId) : undefined) ?? bySheetId.get(edit.sheet_id);
        if (!rel) {
            failPlan('unknown_sheet_rel', `Cannot resolve worksheet relationship for sheet ${edit.sheet_id}`, edit.sheet_id);
        }

        const sheetXml = xmlTexts.get(rel.partPath);
        if (!sheetXml) {
            failPlan('unknown_sheet_rel', `Worksheet part not found in archive: ${rel.partPath}`, rel.partPath);
        }

        if (!indexedParts.has(rel.partPath)) {
            indexWorksheetCells(sheetXml, rel.partPath);
            indexedParts.add(rel.partPath);
        }

        const ref = edit.ref.toUpperCase();
        const key = `${rel.partPath}!${ref}`;
        const existing = coalesced.get(key);
        const newVal = String(edit.new_value);
        if (existing) {
            existing.new_value = newVal;
        } else {
            coalesced.set(key, {
                sheet_id: edit.sheet_id,
                rId: rel.rId,
                part: rel.partPath,
                ref,
                old_value: String(edit.old_value),
                new_value: newVal,
            });
        }
    }

    // Drop edits whose final value equals their initial value (edit + revert => empty plan).
    const finalEdits: PlannedCellEdit[] = [];
    const touchedSet = new Set<string>();
    for (const edit of coalesced.values()) {
        if (edit.old_value === edit.new_value) continue;
        finalEdits.push(edit);
        touchedSet.add(edit.part);
    }

    return {
        source_sha256: sourceSha256,
        base_revision: baseRevision,
        touched: [...touchedSet].sort(),
        added: [],
        removed: [],
        edits: finalEdits,
        sheet_map: sheetMap,
    };
}

/**
 * Verifies that the archive entry set is unchanged and that every entry outside `touched`
 * has identical uncompressed bytes (SHA-256).
 */
export function assertOnlyTouchedEntriesChanged(
    beforeFiles: Map<string, Buffer>,
    afterFiles: Map<string, Buffer>,
    touched: readonly string[],
): void {
    const touchedSet = new Set(touched);
    const added: string[] = [];
    const removed: string[] = [];

    for (const name of beforeFiles.keys()) {
        if (!afterFiles.has(name)) {
            removed.push(name);
        }
    }
    for (const name of afterFiles.keys()) {
        if (!beforeFiles.has(name)) {
            added.push(name);
        }
    }
    if (added.length > 0 || removed.length > 0) {
        throw new ExchangeError('unsafe_archive', 'ZIP entry set changed during in-place patch', {
            reason: 'unexpected_part_change',
            added: added.join(','),
            removed: removed.join(','),
        });
    }

    for (const [name, beforeBytes] of beforeFiles) {
        if (touchedSet.has(name)) continue;
        const afterBytes = afterFiles.get(name)!;
        if (sha256Bytes(beforeBytes) !== sha256Bytes(afterBytes)) {
            throw new ExchangeError('unsafe_archive', `Untouched ZIP entry changed during patch: ${name}`, {
                reason: 'unexpected_part_change',
                entry: name,
            });
        }
    }
}
