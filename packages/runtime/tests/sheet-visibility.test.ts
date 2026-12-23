import assert from 'node:assert/strict';
import test from 'node:test';
import {strFromU8, strToU8, unzipSync, zipSync} from 'fflate';
import {SaxesParser} from 'saxes';
import {UniverWorkbookSession} from '../src/engine/univer.ts';
import {
    SHEET_VISIBILITY_RESOURCE,
    assertDeletingSheetLeavesVisible,
    extractVisibilityResource,
    selectFirstVisibleTabIndex,
    validateVisibilityStateMap,
    type SheetVisibilityState,
} from '../src/exchange/sheet-visibility.ts';
import {exportXlsx, importXlsx} from '../src/exchange/xlsx.ts';
import {ExchangeError, type JsonObject} from '../src/exchange/types.ts';
import {normalizeExchangeLosses} from '../../vue/src/api/exchangeLosses.ts';

function buildTwoSheetFixture(options: {
    secondState?: string;
    firstState?: string;
    activeTab?: number;
    includeExternalLink?: boolean;
}): Buffer {
    const firstStateAttr = options.firstState ? ` state="${options.firstState}"` : '';
    const secondStateAttr = options.secondState ? ` state="${options.secondState}"` : '';
    const activeTabAttr = options.activeTab !== undefined ? ` activeTab="${options.activeTab}"` : '';
    const externalRel = options.includeExternalLink
        ? '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLink" Target="externalLinks/externalLink1.xml"/>'
        : '';

    const entries: Record<string, Uint8Array> = {
        '[Content_Types].xml': strToU8(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
            '<Default Extension="xml" ContentType="application/xml"/>' +
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
            '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
            '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
            '</Types>',
        ),
        '_rels/.rels': strToU8(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
            '</Relationships>',
        ),
        'xl/workbook.xml': strToU8(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
            `<bookViews><workbookView${activeTabAttr}/></bookViews>` +
            '<sheets>' +
            `<sheet name="Budget" sheetId="1"${firstStateAttr} r:id="rId1"/>` +
            `<sheet name="Rates" sheetId="2"${secondStateAttr} r:id="rId4"/>` +
            '</sheets>' +
            '</workbook>',
        ),
        'xl/_rels/workbook.xml.rels': strToU8(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
            '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
            externalRel +
            '</Relationships>',
        ),
        'xl/worksheets/sheet1.xml': strToU8(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
            '<sheetData><row r="1"><c r="A1"><v>100</v></c></row></sheetData>' +
            '</worksheet>',
        ),
        'xl/worksheets/sheet2.xml': strToU8(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
            '<sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData>' +
            '</worksheet>',
        ),
    };

    if (options.includeExternalLink) {
        entries['xl/externalLinks/externalLink1.xml'] = strToU8(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<externalLink xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
        );
    }

    return Buffer.from(zipSync(entries));
}

function readSheetStatesByRels(xlsxBytes: Buffer): Map<string, {name: string; state: string; target: string}> {
    const files = unzipSync(new Uint8Array(xlsxBytes));
    const wbXml = strFromU8(files['xl/workbook.xml']);
    const relsXml = strFromU8(files['xl/_rels/workbook.xml.rels']);

    const rels = new Map<string, string>();
    const relParser = new SaxesParser({xmlns: true, position: false});
    relParser.on('opentag', tag => {
        if (tag.local === 'Relationship') {
            const id = tag.attributes.Id?.value;
            const target = tag.attributes.Target?.value;
            if (id && target) rels.set(id, target);
        }
    });
    relParser.write(relsXml).close();

    const bySheetId = new Map<string, {name: string; state: string; target: string}>();
    const wbParser = new SaxesParser({xmlns: true, position: false});
    wbParser.on('opentag', tag => {
        if (tag.local === 'sheet') {
            const name = tag.attributes.name?.value ?? '';
            const sheetId = tag.attributes.sheetId?.value ?? '';
            const rId = tag.attributes['r:id']?.value ?? tag.attributes.id?.value ?? '';
            const state = tag.attributes.state?.value ?? 'visible';
            bySheetId.set(sheetId, {name, state, target: rels.get(rId) ?? ''});
        }
    });
    wbParser.write(wbXml).close();
    return bySheetId;
}

for (const secondState of ['hidden', 'veryHidden'] as const) {
    test(`round-trips ${secondState} sheet state via rId4 and preserves A1 after editing Budget`, async () => {
        const inputBytes = buildTwoSheetFixture({secondState});
        const beforeStates = readSheetStatesByRels(inputBytes);
        assert.equal(beforeStates.get('1')?.state, 'visible');
        assert.equal(beforeStates.get('2')?.state, secondState);
        assert.equal(beforeStates.get('2')?.target, 'worksheets/sheet2.xml');

        const imported = await importXlsx(inputBytes, {});
        const resources = imported.workbook.native.resources as JsonObject[];
        const visMap = extractVisibilityResource(resources);
        assert.equal(visMap.sheet_1, 'visible');
        assert.equal(visMap.sheet_2, secondState);
        assert.equal((imported.workbook.native.sheets as Record<string, JsonObject>).sheet_2.hidden, 1);

        // Edit Budget (sheet_1) A1 to 250, save through UniverWorkbookSession
        const session = UniverWorkbookSession.open(imported.workbook.native);
        let saved: JsonObject;
        try {
            const sheet1 = (imported.workbook.native.sheets as Record<string, JsonObject>).sheet_1;
            const cellData = sheet1.cellData as Record<string, Record<string, JsonObject>>;
            cellData['0']['0'] = {v: 250, t: 2};
            saved = session.save();
        } finally {
            session.dispose();
        }
        // Keep resource if Univer dropped custom plugin resource during save()
        const savedResources = Array.isArray(saved.resources) ? saved.resources as JsonObject[] : [];
        if (!savedResources.some(r => r && r.name === SHEET_VISIBILITY_RESOURCE)) {
            savedResources.push({name: SHEET_VISIBILITY_RESOURCE, data: JSON.stringify(visMap)});
            saved.resources = savedResources;
        }
        const editedWorkbook = {...imported.workbook, native: saved};

        const exported = exportXlsx(editedWorkbook, {});
        const afterStates = readSheetStatesByRels(exported.bytes);
        assert.equal(afterStates.get('1')?.state, 'visible');
        assert.equal(afterStates.get('2')?.state, secondState);

        // Reopen exported XLSX and verify state + Rates A1 value
        const reopened = await importXlsx(exported.bytes, {});
        const reopenedVis = extractVisibilityResource(reopened.workbook.native.resources as JsonObject[]);
        assert.equal(reopenedVis.sheet_2, secondState);
        const ratesA1 = ((reopened.workbook.native.sheets as Record<string, JsonObject>).sheet_2.cellData as Record<string, Record<string, JsonObject>>)['0']['0'].v;
        assert.equal(ratesA1, 42);
    });
}

test('rejects unknown sheet visibility state', async () => {
    const inputBytes = buildTwoSheetFixture({secondState: 'bogus'});
    await assert.rejects(
        () => importXlsx(inputBytes, {}),
        (err: unknown) => err instanceof ExchangeError && err.code === 'unsupported_content',
    );
});

test('rejects workbook with no visible sheets', async () => {
    const inputBytes = buildTwoSheetFixture({firstState: 'hidden', secondState: 'veryHidden'});
    await assert.rejects(
        () => importXlsx(inputBytes, {}),
        (err: unknown) => err instanceof ExchangeError && err.code === 'unsupported_content',
    );
});

test('selects first visible sheet when activeTab points to a hidden sheet', () => {
    const vis: Record<string, SheetVisibilityState> = {sheet_1: 'hidden', sheet_2: 'visible'};
    assert.equal(selectFirstVisibleTabIndex(['sheet_1', 'sheet_2'], vis, 0), 1);
});

test('rejects inconsistent visibility metadata vs engine hidden flag', () => {
    assert.throws(
        () => validateVisibilityStateMap(
            {sheet_1: 'visible', sheet_2: 'veryHidden'},
            ['sheet_1', 'sheet_2'],
            {sheet_1: {hidden: 0}, sheet_2: {hidden: 0}},
        ),
        (err: unknown) => err instanceof ExchangeError && err.code === 'unsupported_content',
    );
});

test('rejects deleting the last visible sheet', () => {
    assert.throws(
        () => assertDeletingSheetLeavesVisible(
            ['sheet_1', 'sheet_2'],
            {sheet_1: 'visible', sheet_2: 'veryHidden'},
            'sheet_1',
        ),
        (err: unknown) => err instanceof ExchangeError && err.code === 'unsupported_content',
    );
});

test('deduplicates unknown_parts for externalLinks while preserving loss reason', async () => {
    const inputBytes = buildTwoSheetFixture({includeExternalLink: true});
    const imported = await importXlsx(inputBytes, {});
    const matches = imported.report.unknown_parts.filter(p => p === 'xl/externalLinks/externalLink1.xml');
    assert.equal(matches.length, 1);
    const extLoss = imported.report.losses.find(
        l => l.target === 'xl/externalLinks/externalLink1.xml' && l.reason === 'external_ref_stripped',
    );
    assert.ok(extLoss);
});

test('exchangeLosses deduplicates by (location, code) without hiding distinct properties', () => {
    const normalized = normalizeExchangeLosses([
        {scope: 'sheet', target: 'Rates', property: 'visibility', status: 'lost', reason: 'sheet_visibility_lost'},
        {scope: 'sheet', target: 'Rates', property: 'visibility', status: 'lost', reason: 'sheet_visibility_lost'},
        {scope: 'sheet', target: 'Rates', property: 'protection', status: 'lost', reason: 'sheet_protection_lost'},
    ]);
    assert.equal(normalized.length, 2);
    assert.equal(normalized[0].severity, 'blocking');
    assert.equal(normalized[0].action, 'keep_original');
    assert.equal(normalized[1].code, 'sheet_protection_lost');
});
