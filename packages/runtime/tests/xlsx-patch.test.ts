import assert from 'node:assert/strict';
import test from 'node:test';
import {strToU8, unzipSync, zipSync} from 'fflate';
import {ExchangeError} from '../src/exchange/types.ts';
import {
    assertOnlyTouchedEntriesChanged,
    parseSheetRelationships,
    planCellEditsToXlsx,
    sha256Bytes,
} from '../src/exchange/xlsx-plan.ts';
import {applyXlsxPatchPlan, patchCellValueInXml, verifyPatchedXmlDiff} from '../src/exchange/xlsx-patch.ts';

function buildArchive(entries: Record<string, string>): {
    bytes: Buffer;
    files: Map<string, Buffer>;
    xmlTexts: Map<string, string>;
    sha256: string;
} {
    const raw: Record<string, Uint8Array> = {};
    const files = new Map<string, Buffer>();
    const xmlTexts = new Map<string, string>();
    for (const [name, content] of Object.entries(entries)) {
        const u8 = strToU8(content);
        raw[name] = u8;
        files.set(name, Buffer.from(u8));
        if (name.endsWith('.xml') || name.endsWith('.rels')) {
            xmlTexts.set(name, content);
        }
    }
    const bytes = Buffer.from(zipSync(raw, {level: 0}));
    return {bytes, files, xmlTexts, sha256: sha256Bytes(bytes)};
}

const BASE_WORKBOOK = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Data" sheetId="1" r:id="rId2"/>
  </sheets>
</workbook>`;

const BASE_RELS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet9.xml"/>
</Relationships>`;

const BASE_SHEET9 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="2">
      <c r="B2" s="3" customAttr="keep-me"><v>42</v></c>
      <c r="C2" s="1"/>
    </row>
  </sheetData>
</worksheet>`;

test('parseSheetRelationships resolves rId2 -> xl/worksheets/sheet9.xml', () => {
    const map = parseSheetRelationships(BASE_WORKBOOK, BASE_RELS);
    assert.equal(map.get('rId2')?.partPath, 'xl/worksheets/sheet9.xml');
});

test('plan and patch B2 numeric literal preserves untouched parts and surrounding bytes', () => {
    const archive = buildArchive({
        'xl/workbook.xml': BASE_WORKBOOK,
        'xl/_rels/workbook.xml.rels': BASE_RELS,
        'xl/worksheets/sheet9.xml': BASE_SHEET9,
        'xl/styles.xml': '<styleSheet/>',
    });

    const plan = planCellEditsToXlsx({
        files: archive.files,
        xmlTexts: archive.xmlTexts,
        sourceSha256: archive.sha256,
        baseRevision: 1,
        edits: [{sheet_id: '1', rId: 'rId2', ref: 'B2', old_value: '42', new_value: '99'}],
    });

    assert.deepEqual(plan.touched, ['xl/worksheets/sheet9.xml']);
    assert.deepEqual(plan.added, []);
    assert.deepEqual(plan.removed, []);

    const result = applyXlsxPatchPlan(archive.bytes, plan);
    assert.ok(result.cell_checksums['xl/worksheets/sheet9.xml!B2']);

    const out = unzipSync(new Uint8Array(result.bytes));
    const patchedSheet = Buffer.from(out['xl/worksheets/sheet9.xml']).toString('utf8');
    assert.ok(patchedSheet.includes('<c r="B2" s="3" customAttr="keep-me"><v>99</v></c>'));
    assert.ok(patchedSheet.includes('<c r="C2" s="1"/>'));
    assert.equal(Buffer.from(out['xl/styles.xml']).toString('utf8'), '<styleSheet/>');
});

test('duplicate competing <c> elements with same r are rejected', () => {
    const dupSheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="2"><c r="B2"><v>1</v></c><c r="B2"><v>2</v></c></row></sheetData></worksheet>`;
    const archive = buildArchive({
        'xl/workbook.xml': BASE_WORKBOOK,
        'xl/_rels/workbook.xml.rels': BASE_RELS,
        'xl/worksheets/sheet9.xml': dupSheet,
    });

    assert.throws(
        () =>
            planCellEditsToXlsx({
                files: archive.files,
                xmlTexts: archive.xmlTexts,
                sourceSha256: archive.sha256,
                baseRevision: 1,
                edits: [{sheet_id: '1', ref: 'B2', old_value: '1', new_value: '5'}],
            }),
        (err: unknown) => err instanceof ExchangeError && err.detail?.reason === 'duplicate_cell_ref',
    );
});

test('verifyPatchedXmlDiff rejects adjacent attribute change even with identical numeric value', () => {
    const modified = BASE_SHEET9.replace('s="3"', 's="4"');
    assert.throws(
        () => verifyPatchedXmlDiff(BASE_SHEET9, modified, 'B2', 'xl/worksheets/sheet9.xml'),
        (err: unknown) => err instanceof ExchangeError && err.detail?.reason === 'unexpected_xml_diff',
    );
});

test('coalescing edits to same cell and edit+revert produces empty plan', () => {
    const archive = buildArchive({
        'xl/workbook.xml': BASE_WORKBOOK,
        'xl/_rels/workbook.xml.rels': BASE_RELS,
        'xl/worksheets/sheet9.xml': BASE_SHEET9,
    });

    const coalesced = planCellEditsToXlsx({
        files: archive.files,
        xmlTexts: archive.xmlTexts,
        sourceSha256: archive.sha256,
        baseRevision: 2,
        edits: [
            {sheet_id: '1', ref: 'B2', old_value: '42', new_value: '50'},
            {sheet_id: '1', ref: 'B2', old_value: '50', new_value: '77'},
        ],
    });
    assert.equal(coalesced.edits.length, 1);
    assert.equal(coalesced.edits[0].old_value, '42');
    assert.equal(coalesced.edits[0].new_value, '77');

    const reverted = planCellEditsToXlsx({
        files: archive.files,
        xmlTexts: archive.xmlTexts,
        sourceSha256: archive.sha256,
        baseRevision: 3,
        edits: [
            {sheet_id: '1', ref: 'B2', old_value: '42', new_value: '50'},
            {sheet_id: '1', ref: 'B2', old_value: '50', new_value: '42'},
        ],
    });
    assert.deepEqual(reverted.edits, []);
    assert.deepEqual(reverted.touched, []);
});

test('hash mismatch before emit is rejected', () => {
    const archive = buildArchive({
        'xl/workbook.xml': BASE_WORKBOOK,
        'xl/_rels/workbook.xml.rels': BASE_RELS,
        'xl/worksheets/sheet9.xml': BASE_SHEET9,
    });
    const plan = planCellEditsToXlsx({
        files: archive.files,
        xmlTexts: archive.xmlTexts,
        sourceSha256: '0'.repeat(64),
        baseRevision: 1,
        edits: [{sheet_id: '1', ref: 'B2', old_value: '42', new_value: '99'}],
    });
    assert.throws(
        () => applyXlsxPatchPlan(archive.bytes, plan),
        (err: unknown) => err instanceof ExchangeError && err.code === 'base_mismatch',
    );
});

test('distinct refusal reasons for range_delete, external_link, and chart_part', () => {
    const base = buildArchive({
        'xl/workbook.xml': BASE_WORKBOOK,
        'xl/_rels/workbook.xml.rels': BASE_RELS,
        'xl/worksheets/sheet9.xml': BASE_SHEET9,
    });
    assert.throws(
        () =>
            planCellEditsToXlsx({
                files: base.files,
                xmlTexts: base.xmlTexts,
                sourceSha256: base.sha256,
                baseRevision: 1,
                edits: [{sheet_id: '1', ref: 'B2:C5', old_value: '', new_value: '', kind: 'range_delete'}],
            }),
        (err: unknown) => err instanceof ExchangeError && err.detail?.reason === 'range_delete',
    );

    const ext = buildArchive({
        'xl/workbook.xml': BASE_WORKBOOK,
        'xl/_rels/workbook.xml.rels': BASE_RELS,
        'xl/worksheets/sheet9.xml': BASE_SHEET9,
        'xl/externalLinks/externalLink1.xml': '<externalLink/>',
    });
    assert.throws(
        () =>
            planCellEditsToXlsx({
                files: ext.files,
                xmlTexts: ext.xmlTexts,
                sourceSha256: ext.sha256,
                baseRevision: 1,
                edits: [{sheet_id: '1', ref: 'B2', old_value: '42', new_value: '99'}],
            }),
        (err: unknown) => err instanceof ExchangeError && err.detail?.reason === 'external_link',
    );

    const chart = buildArchive({
        'xl/workbook.xml': BASE_WORKBOOK,
        'xl/_rels/workbook.xml.rels': BASE_RELS,
        'xl/worksheets/sheet9.xml': BASE_SHEET9,
        'xl/charts/chart1.xml': '<chartSpace/>',
    });
    assert.throws(
        () =>
            planCellEditsToXlsx({
                files: chart.files,
                xmlTexts: chart.xmlTexts,
                sourceSha256: chart.sha256,
                baseRevision: 1,
                edits: [{sheet_id: '1', ref: 'B2', old_value: '42', new_value: '99'}],
            }),
        (err: unknown) => err instanceof ExchangeError && err.detail?.reason === 'chart_part',
    );
});

test('XML namespace prefix patching preserves prefix and surrounding bytes', () => {
    const prefixed = `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="2"><x:c r="B2" s="2"><x:v>10</x:v></x:c></x:row></x:sheetData></x:worksheet>`;
    const res = patchCellValueInXml(prefixed, {
        sheet_id: '1',
        rId: 'rId1',
        part: 'xl/worksheets/sheet1.xml',
        ref: 'B2',
        old_value: '10',
        new_value: '25',
    });
    assert.equal(
        res.xml,
        `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="2"><x:c r="B2" s="2"><x:v>25</x:v></x:c></x:row></x:sheetData></x:worksheet>`,
    );
});

test('assertOnlyTouchedEntriesChanged catches deleted part', () => {
    const before = new Map<string, Buffer>([
        ['xl/worksheets/sheet1.xml', Buffer.from('<a/>')],
        ['xl/styles.xml', Buffer.from('<b/>')],
    ]);
    const after = new Map<string, Buffer>([['xl/worksheets/sheet1.xml', Buffer.from('<a/>')]]);
    assert.throws(
        () => assertOnlyTouchedEntriesChanged(before, after, ['xl/worksheets/sheet1.xml']),
        (err: unknown) => err instanceof ExchangeError && err.detail?.reason === 'unexpected_part_change',
    );
});
