import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import {deflateRawSync} from 'node:zlib';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {unzipSync, zipSync} from 'fflate';
import {UniverWorkbookSession} from '../src/engine/univer.ts';
import {runOperation} from '../src/operation.ts';
import {WIRE_PROFILE} from '../src/profile.ts';
import {canonicalize, sha256Canonical, type JsonObject, type WorkbookV2} from '../src/protocol.ts';
import {importCsv, exportCsv} from '../src/exchange/csv.ts';
import {inspectAndReadXlsxZip} from '../src/exchange/zip-guard.ts';
import {importXlsx, exportXlsx, hasDynamicExchangeLink} from '../src/exchange/xlsx.ts';
import {
    createExchangeHttpHandler,
    parseEnabledExchangeFormats,
    processExchangeFrame,
} from '../src/exchange/worker.ts';

const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const enc = new TextEncoder();

function makeMinimalXlsx(extraFiles: Record<string, string | Uint8Array> = {}, sheetXml?: string, workbookPr = '<workbookPr/>'): Buffer {
    const defaultSheet = sheetXml ??
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData>' +
        '</worksheet>';

    const files: Record<string, Uint8Array> = {
        '[Content_Types].xml': enc.encode(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.relationships+xml"/>' +
            '<Default Extension="xml" ContentType="application/xml"/>' +
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
            '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
            '</Types>',
        ),
        '_rels/.rels': enc.encode(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
            '</Relationships>',
        ),
        'xl/workbook.xml': enc.encode(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
            workbookPr +
            '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>' +
            '</workbook>',
        ),
        'xl/_rels/workbook.xml.rels': enc.encode(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
            '</Relationships>',
        ),
        'xl/worksheets/sheet1.xml': enc.encode(defaultSheet),
    };

    for (const [k, v] of Object.entries(extraFiles)) {
        files[k] = typeof v === 'string' ? enc.encode(v) : v;
    }

    const raw = zipSync(files, {level: 6});
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
}

interface RawZipSpec {
    name: string;
    data: Uint8Array;
    externalAttrs?: number;
    versionMadeBy?: number;
    overrideOffset?: number;
    overrideCompressedSize?: number;
    overrideUncompressedSize?: number;
    rawDeflate?: boolean;
}

function buildCustomRawZip(specs: RawZipSpec[]): Buffer {
    const parts: Buffer[] = [];
    const centralRecords: Buffer[] = [];
    let offset = 0;

    for (const spec of specs) {
        const nameBuf = Buffer.from(spec.name, 'utf8');
        const payload = spec.rawDeflate ? Buffer.from(deflateRawSync(spec.data)) : Buffer.from(spec.data);
        const method = spec.rawDeflate ? 8 : 0;
        const crc = 0;
        const compSize = spec.overrideCompressedSize ?? payload.length;
        const uncompSize = spec.overrideUncompressedSize ?? spec.data.length;

        const lfh = Buffer.alloc(30 + nameBuf.length);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt16LE(0, 6);
        lfh.writeUInt16LE(method, 8);
        lfh.writeUInt16LE(0, 10);
        lfh.writeUInt16LE(0, 12);
        lfh.writeUInt32LE(crc, 14);
        lfh.writeUInt32LE(compSize >>> 0, 18);
        lfh.writeUInt32LE(uncompSize >>> 0, 22);
        lfh.writeUInt16LE(nameBuf.length, 26);
        lfh.writeUInt16LE(0, 28);
        nameBuf.copy(lfh, 30);

        const actualOffset = spec.overrideOffset ?? offset;
        parts.push(lfh, payload);

        const cd = Buffer.alloc(46 + nameBuf.length);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(spec.versionMadeBy ?? (3 << 8) | 20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0, 8);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt16LE(0, 12);
        cd.writeUInt16LE(0, 14);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(compSize >>> 0, 20);
        cd.writeUInt32LE(uncompSize >>> 0, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt16LE(0, 30);
        cd.writeUInt16LE(0, 32);
        cd.writeUInt16LE(0, 34);
        cd.writeUInt16LE(0, 36);
        cd.writeUInt32LE((spec.externalAttrs ?? (0o100644 << 16)) >>> 0, 38);
        cd.writeUInt32LE(actualOffset >>> 0, 42);
        nameBuf.copy(cd, 46);
        centralRecords.push(cd);

        offset += lfh.length + payload.length;
    }

    const cdOffset = offset;
    const cdBuf = Buffer.concat(centralRecords);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(specs.length, 8);
    eocd.writeUInt16LE(specs.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...parts, cdBuf, eocd]);
}

async function invokeHandler(
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
    body: JsonObject,
): Promise<{status: number; headers: Record<string, string | string[]>; json: JsonObject}> {
    const req = Readable.from([Buffer.from(JSON.stringify(body) + '\n', 'utf8')]) as unknown as IncomingMessage;
    let status = 200;
    const headers: Record<string, string | string[]> = {};
    let payload = '';
    const res = {
        writeHead(code: number, hdrs?: Record<string, string | string[]>) {
            status = code;
            if (hdrs) Object.assign(headers, hdrs);
        },
        setHeader(k: string, v: string | string[]) {
            headers[k.toLowerCase()] = v;
        },
        end(chunk?: string | Buffer) {
            if (chunk !== undefined) payload += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
        },
    } as unknown as ServerResponse;

    await handler(req, res);
    return {status, headers, json: JSON.parse(payload) as JsonObject};
}

test('imports and exports CSV with dialect options, leading zeros, multiline strings, safe "=" literal import and formula injection escape', async () => {
    const csvInput =
        '\uFEFF"id";"note";"code";"big_id";"flag";"amount";"formula_text"\r\n' +
        '"00123";"hello;world\nline2";"quote ""here""";"9007199254740993";TRUE;-42;"=cmd|\'/C calc\'!A0"\r\n' +
        '"002";"=1+1";"+441234";"@mention";FALSE;3.5;"normal"\r\n';

    const imported = await importCsv(Buffer.from(csvInput, 'utf8'), {
        delimiter: ';',
        quote: '"',
        line_ending: '\r\n',
        sheet_id: 'orders',
        sheet_name: 'Orders',
    });

    assert.equal(imported.report.format, 'csv');
    assert.equal(imported.report.operation, 'import');
    assert.equal(imported.report.editable_published, true);
    assert.equal(imported.report.dialect?.delimiter, ';');
    assert.equal(imported.report.dialect?.line_ending, '\r\n');
    assert.ok(imported.report.diagnostics.some(d => d.code === 'utf8_bom_stripped'));
    assert.ok(imported.report.diagnostics.some(d => d.code === 'csv_formula_literal_preserved'));

    const sheet = (imported.workbook.native.sheets as Record<string, JsonObject>).orders;
    const cellData = sheet.cellData as Record<string, Record<string, JsonObject>>;
    // Leading zeros, large ints, and "=... " remain strict string literals without .f
    assert.deepEqual(cellData['1']['0'], {t: 1, v: '00123'});
    assert.equal(cellData['1']['1'].v, 'hello;world\nline2');
    assert.equal(cellData['1']['2'].v, 'quote "here"');
    assert.deepEqual(cellData['1']['3'], {t: 1, v: '9007199254740993'});
    assert.deepEqual(cellData['1']['4'], {t: 3, v: 1});
    assert.deepEqual(cellData['1']['5'], {t: 2, v: -42});
    assert.equal(cellData['1']['6'].f, undefined);
    assert.equal(cellData['1']['6'].t, 1);
    assert.equal(cellData['1']['6'].v, "=cmd|'/C calc'!A0");
    assert.equal(cellData['2']['1'].f, undefined);
    assert.equal(cellData['2']['1'].v, '=1+1');

    // Add a second sheet with a real formula + stale cached value, then verify single-sheet export recalculates & escapes
    const multiWorkbook: WorkbookV2 = structuredClone(imported.workbook);
    (multiWorkbook.native.sheetOrder as string[]).push('calc');
    (multiWorkbook.native.sheets as Record<string, JsonObject>).calc = {
        id: 'calc',
        name: 'Calc',
        rowCount: 20,
        columnCount: 10,
        cellData: {
            '0': {
                '0': {t: 2, v: 6},
                '1': {t: 2, v: 7},
                '2': {f: '=A1*B1', t: 2, v: 999},
                '3': {t: 2, v: -15},
                '4': {t: 1, v: '=HYPERLINK("http://evil")'},
                '5': {t: 1, v: ' +cmd'},
            },
        },
    };

    const exportedCalc = await exportCsv(multiWorkbook, {sheet_id: 'calc', delimiter: ',', line_ending: '\n'});
    const calcCsv = exportedCalc.bytes.toString('utf8');
    // Stale 999 was recalculated to 42; negative numeric -15 stays numeric; literal = and leading-space + are ExcelResistantTab-quoted
    assert.equal(calcCsv, '6,7,42,-15,"\t=HYPERLINK(""http://evil"")","\t +cmd"\n');
    assert.ok(exportedCalc.report.losses.some(l => l.target === 'Orders' && l.reason === 'csv_exports_single_sheet_only'));
    assert.ok(exportedCalc.report.losses.some(l => l.property === 'formulas' && l.status === 'transformed'));
    assert.ok(exportedCalc.report.diagnostics.filter(d => d.code === 'formula_injection_escaped').length === 2);

    // Export Orders back with original dialect and reopen it cleanly
    const exportedOrders = await exportCsv(imported.workbook, {delimiter: ';', quote: '"', line_ending: '\r\n'});
    const reopened = await importCsv(exportedOrders.bytes, {delimiter: ';', quote: '"', line_ending: '\r\n'});
    const reopenedCells = ((reopened.workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>);
    assert.deepEqual(reopenedCells['1']['0'], {t: 1, v: '00123'});
    assert.deepEqual(reopenedCells['1']['3'], {t: 1, v: '9007199254740993'});
    assert.deepEqual(reopenedCells['1']['5'], {t: 2, v: -42});

    // Formula injection defense cannot be turned off
    await assert.rejects(
        () => exportCsv(imported.workbook, {formula_injection_defense: false}),
        /formula_injection_defense_required|cannot be disabled/,
    );
    // Invalid UTF-8 rejected
    await assert.rejects(
        () => importCsv(Buffer.from([0xff, 0xfe, 0x00]), {}),
        /valid UTF-8/,
    );
});

test('preserves quoted CSV text that would otherwise be coerced', async () => {
    const dialect = {delimiter: ';', quote: '|'};
    const imported = await importCsv(Buffer.from('|TRUE|;TRUE;|FALSE|;FALSE;|42|;42\n'), dialect);
    const exported = await exportCsv(imported.workbook, dialect);
    assert.equal(exported.bytes.toString().trimEnd(), '|TRUE|;TRUE;|FALSE|;FALSE;|42|;42');
    const reopened = await importCsv(exported.bytes, dialect);
    const cells = (reopened.workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>;
    assert.deepEqual(Object.values(cells['0']), [
        {t: 1, v: 'TRUE'}, {t: 3, v: 1}, {t: 1, v: 'FALSE'}, {t: 3, v: 0}, {t: 1, v: '42'}, {t: 2, v: 42},
    ]);
});

test('round-trips XLSX list formulas separately from inline options', async () => {
    const input = makeMinimalXlsx({},
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
        '<row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2"><v>2</v></c></row><row r="3"><c r="A3"><v>3</v></c></row>' +
        '</sheetData><dataValidations count="3">' +
        '<dataValidation type="list" sqref="B1"><formula1>A1:A3</formula1></dataValidation>' +
        '<dataValidation type="list" showDropDown="true" sqref="B2"><formula1>"open,closed"</formula1></dataValidation>' +
        '<dataValidation type="list" sqref="B3"><formula1>Sheet1!$A$1:$A$3</formula1></dataValidation>' +
        '</dataValidations></worksheet>');
    const {workbook} = await importXlsx(input, {});
    const readFormulas = (value: WorkbookV2): string[] => {
        const validation = (value.native.resources as JsonObject[]).find(resource => resource.name === 'SHEET_DATA_VALIDATION_PLUGIN');
        const rules = JSON.parse(String(validation?.data)).sheet_1 as {formula1: string; showDropDown: boolean}[];
        assert.deepEqual(rules.map(rule => rule.showDropDown), [true, false, true]);
        return rules.map(rule => rule.formula1);
    };
    assert.deepEqual(readFormulas(workbook), ['=A1:A3', '["open","closed"]', '=Sheet1!$A$1:$A$3']);
    const exported = await exportXlsx(workbook, {});
    assert.deepEqual(readFormulas((await importXlsx(exported.bytes, {})).workbook), readFormulas(workbook));
});

test('round-trips worksheet hyperlinks and preserves SHEET_HYPER_LINK_PLUGIN without losses', async () => {
    const rels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const input = makeMinimalXlsx({
        'xl/worksheets/_rels/sheet1.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            `<Relationship xmlns:ext="urn:sheet-extension" ext:Target="display-only" Id="rId1" Type="${rels}/hyperlink" Target="https://example.com/" TargetMode="External"/></Relationships>`,
    }, '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"' +
        ` xmlns:r="${rels}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Example</t></is></c></row></sheetData><hyperlinks><hyperlink ref="A1" r:id="rId1" tooltip="Visit"/></hyperlinks></worksheet>`);
    const {workbook, report} = await importXlsx(input, {strict_profile: true});
    assert.equal(report.losses.some(loss => loss.property === 'hyperlink'), false);
    const resources = workbook.native.resources as JsonObject[];
    assert.ok(resources.some(r => r.name === 'SHEET_HYPER_LINK_PLUGIN'));
    const exported = await exportXlsx(workbook, {});
    const reimported = await importXlsx(exported.bytes, {strict_profile: true});
    const cells = (reimported.workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>;
    const customRanges = ((cells['0']['0'].p as JsonObject).body as JsonObject).customRanges as JsonObject[];
    assert.equal((customRanges[0].properties as JsonObject).url, 'https://example.com/');
});

for (const dir of ['xl/worksheets/', '', 'custom/sheets/']) {
    test(`reads worksheet relationships relative to /${dir}sheet2.xml`, async () => {
        const rels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
        const sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"' +
            ` xmlns:r="${rels}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Example</t></is></c></row></sheetData>` +
            '<hyperlinks><hyperlink ref="A1" r:id="rId1"/></hyperlinks>' +
            '<tableParts count="1"><tablePart r:id="rId2"/></tableParts></worksheet>';
        const input = makeMinimalXlsx({
            'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
                `<Relationship Id="rId1" Type="${rels}/worksheet" Target="/${dir}sheet2.xml"/></Relationships>`,
            [dir + 'sheet2.xml']: sheet,
            [dir + '_rels/sheet2.xml.rels']: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
                `<Relationship Id="rId1" Type="${rels}/hyperlink" Target="https://example.com/sheet2" TargetMode="External"/>` +
                `<Relationship Id="rId2" Type="${rels}/table" Target="tables/data.xml"/></Relationships>`,
            [dir + 'tables/data.xml']: '<table id="1" ref="A1:A2"><tableColumns count="1"><tableColumn id="1" name="Item"/></tableColumns></table>',
        }, sheet);
        const {workbook} = await importXlsx(input, {strict_profile: true});
        const cells = (workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>;
        const customRanges = ((cells['0']['0'].p as JsonObject).body as JsonObject).customRanges as JsonObject[];
        assert.equal((customRanges[0].properties as JsonObject).url, 'https://example.com/sheet2');
        assert.equal(workbook.tables[0]?.columns[0]?.column_id, 'Item');
    });
}

test('preserves OOXML table name/displayName as table_id and falls back on collision', async () => {
    const rels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"' +
        ` xmlns:r="${rels}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c></row></sheetData>` +
        '<tableParts count="2"><tablePart r:id="rId1"/><tablePart r:id="rId2"/></tableParts></worksheet>';
    const input = makeMinimalXlsx({
        'xl/worksheets/sheet1.xml': sheet,
        'xl/worksheets/_rels/sheet1.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            `<Relationship Id="rId1" Type="${rels}/table" Target="../tables/table1.xml"/>` +
            `<Relationship Id="rId2" Type="${rels}/table" Target="../tables/table2.xml"/></Relationships>`,
        'xl/tables/table1.xml': '<table id="1" name="BudgetItems" displayName="BudgetItems" ref="A1:A2"><tableColumns count="1"><tableColumn id="1" name="Item"/></tableColumns></table>',
        'xl/tables/table2.xml': '<table id="2" name="BudgetItems" ref="C1:C2"><tableColumns count="1"><tableColumn id="1" name="Other"/></tableColumns></table>',
    }, sheet);
    const {workbook} = await importXlsx(input, {strict_profile: true});
    assert.equal(workbook.tables[0]?.table_id, 'BudgetItems');
    assert.equal(workbook.tables[1]?.table_id, 'tbl_2');
});

test('keeps elapsed and time-only values separate from calendar dates in the 1904 system', async () => {
    const input = makeMinimalXlsx({
        'xl/styles.xml': '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
            '<numFmts count="2"><numFmt numFmtId="164" formatCode="[mm]:ss"/><numFmt numFmtId="165" formatCode="mm:ss"/></numFmts>' +
            '<cellXfs count="5"><xf numFmtId="46"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="22"/><xf numFmtId="20"/></cellXfs></styleSheet>',
    }, '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">' +
        ['A', 'B', 'C', 'D', 'E'].map((column, index) => `<c r="${column}1" s="${index}"><v>0.5</v></c>`).join('') +
        '</row></sheetData></worksheet>', '<workbookPr date1904="1"/>');
    const {workbook} = await importXlsx(input, {});
    const readValues = (value: WorkbookV2): unknown[] => {
        const cells = (value.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>;
        return Object.values(cells['0']).map(cell => cell.v);
    };
    assert.deepEqual(readValues(workbook), [0.5, 0.5, 0.5, 1462.5, 0.5]);
    const cells = (workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>;
    const styles = workbook.native.styles as Record<string, JsonObject>;
    assert.deepEqual(styles[String(cells['0']['0'].s)].n, {pattern: '[h]:mm:ss'});
    for (const date_system of ['1900', '1904']) {
        const exported = await exportXlsx(workbook, {date_system});
        const sheet = Buffer.from(unzipSync(exported.bytes)['xl/worksheets/sheet1.xml']).toString();
        assert.match(sheet, /<c r="A1" s="\d+"><v>0\.5<\/v><\/c>/);
        assert.match(sheet, date_system === '1904'
            ? /<c r="D1" s="\d+"><v>0\.5<\/v><\/c>/
            : /<c r="D1" s="\d+"><v>1462\.5<\/v><\/c>/);
        assert.deepEqual(readValues((await importXlsx(exported.bytes, {})).workbook), readValues(workbook));
    }
});

test('shifts shared formula cell references without changing their sheet names', async () => {
    const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const rels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const sheet = (data: string): string => `<worksheet xmlns="${ns}"><sheetData>${data}</sheetData></worksheet>`;
    const input = makeMinimalXlsx({
        'xl/workbook.xml': `<workbook xmlns="${ns}" xmlns:r="${rels}"><sheets>` +
            ['Summary', 'Q1', 'Q2'].map((name, i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
            '</sheets></workbook>',
        'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            [1, 2, 3].map(i => `<Relationship Id="rId${i}" Type="${rels}/worksheet" Target="worksheets/sheet${i}.xml"/>`).join('') +
            '</Relationships>',
        'xl/worksheets/sheet2.xml': sheet('<row r="1"><c r="A1"><v>4</v></c></row><row r="2"><c r="A2"><v>5</v></c></row>'),
        'xl/worksheets/sheet3.xml': sheet('<row r="2"><c r="A2"><v>999</v></c></row>'),
    }, sheet('<row r="1"><c r="A1"><f t="shared" ref="A1:A2" si="0">\'Q1\'!A1+Q1!A1</f><v>0</v></c></row>' +
        '<row r="2"><c r="A2"><f t="shared" si="0"/><v>0</v></c></row>'));
    const {workbook} = await importXlsx(input, {});
    const cells = (workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>;
    assert.equal(cells['1']['0'].f, "='Q1'!A2+Q1!A2");
    assert.equal(cells['1']['0'].v, 10);
});

test('round-trips XLSX border styles and reports unsupported borders', async () => {
    const input = makeMinimalXlsx({
        'xl/styles.xml': '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
            '<borders count="1"><border><left style="double"/><right style="dashed"/><top style="dotted"/><bottom style="thin"/>' +
            '<diagonal style="thin"/></border></borders><cellXfs count="1"><xf borderId="0"/></cellXfs></styleSheet>',
    });
    const {workbook, report} = await importXlsx(input, {});
    const readBorder = (value: WorkbookV2): JsonObject => {
        const cells = (value.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>;
        return (value.native.styles as Record<string, JsonObject>)[String(cells['0']['0'].s)].bd as JsonObject;
    };
    const border = readBorder(workbook);
    assert.equal((border.l as JsonObject).s, 7);
    assert.equal((border.r as JsonObject).s, 4);
    assert.equal((border.t as JsonObject).s, 3);
    assert.ok(report.losses.some(loss => loss.property === 'border' && loss.status === 'lost'));
    const {bytes} = await exportXlsx(workbook, {});
    assert.deepEqual(readBorder((await importXlsx(bytes, {})).workbook), border);
    (border.l as JsonObject).s = 99;
    assert.ok((await exportXlsx(workbook, {})).report.losses.some(loss => loss.property === 'border' && loss.status === 'lost'));
});

test('round-trips XLSX features, handles 1900/1904 dates, reports losses/unknown parts and supports post-import insert_row_before', async () => {
    const stylesXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>' +
        '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="12"/><color rgb="FF112233"/><name val="Arial"/></font></fonts>' +
        '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
        '<cellXfs count="2">' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>' +
        '<xf numFmtId="164" fontId="1" fillId="0" borderId="0" applyFont="1" applyNumberFormat="1"/>' +
        '</cellXfs>' +
        '<dxfs count="1"><dxf><font><b/><color rgb="FFFF0000"/></font><fill><patternFill><bgColor rgb="FFFFFF00"/></patternFill></fill></dxf></dxfs>' +
        '</styleSheet>';

    const sstXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>Revenue</t></si></sst>';

    // 1904 epoch: serial 44197 + 1462 = 45659 (2025-01-02 in the 1900 epoch). Also test serial 60 on 1900 book separately.
    const workbookXml1904 =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<workbookPr date1904="1"/>' +
        '<sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets>' +
        '<definedNames><definedName name="Multiplier">Summary!$B$1</definedName></definedNames>' +
        '</workbook>';

    const sheetXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetViews><sheetView workbookViewId="0"><pane xSplit="0" ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews>' +
        '<sheetData>' +
        '<row r="1"><c r="A1" t="s" s="1"><v>0</v></c><c r="B1"><v>5</v></c><c r="C1"><f>_xlfn.IFS(B1&gt;3,B1*10)</f><v>999</v></c><c r="D1"><f>[External.xlsx]Sheet1!A1</f><v>77</v></c><c r="E1" s="1"><v>44197</v></c></row>' +
        '<row r="2"><c r="A2"><v>2</v></c><c r="B2"><f t="shared" ref="B2:B3" si="0">A2*Multiplier</f><v>0</v></c></row>' +
        '<row r="3"><c r="A3"><v>4</v></c><c r="B3"><f t="shared" si="0"/><v>0</v></c></row>' +
        '</sheetData>' +
        '<autoFilter ref="A1:E3"/>' +
        '<mergeCells count="1"><mergeCell ref="A4:B4"/></mergeCells>' +
        '<conditionalFormatting sqref="C1:C3"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>10</formula></cfRule></conditionalFormatting>' +
        '<dataValidations count="1"><dataValidation type="list" sqref="E2:E3"><formula1>"open,closed"</formula1></dataValidation></dataValidations>' +
        '</worksheet>';

    const wbRelsWithSafeHyperlink =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
        '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/docs" TargetMode="External"/>' +
        '</Relationships>';

    const inputZip = makeMinimalXlsx(
        {
            'xl/workbook.xml': workbookXml1904,
            'xl/_rels/workbook.xml.rels': wbRelsWithSafeHyperlink,
            'xl/styles.xml': stylesXml,
            'xl/sharedStrings.xml': sstXml,
            'xl/drawings/drawing1.xml': '<wsDr/>',
        },
        sheetXml,
    );

    // strict_profile refuses unknown_parts / external ref loss
    await assert.rejects(
        () => importXlsx(inputZip, {strict_profile: true}),
        /Strict profile refuses/,
    );

    const imported = await importXlsx(inputZip, {});
    assert.equal(imported.report.date_system, '1904');
    assert.deepEqual(imported.report.unknown_parts, ['xl/drawings/drawing1.xml']);
    assert.ok(imported.report.losses.some(l => l.target === 'Summary!D1' && l.reason === 'external_ref_stripped'));
    assert.ok(imported.report.losses.some(l => l.target === 'xl/drawings/drawing1.xml' && l.reason === 'unsupported_ooxml_part'));
    assert.ok(imported.report.diagnostics.some(d => d.code === 'xlfn_stripped'));
    assert.ok(imported.report.diagnostics.some(d => d.code === 'date1904_shifted'));

    const sheet = (imported.workbook.native.sheets as Record<string, JsonObject>).sheet_1;
    const cells = sheet.cellData as Record<string, Record<string, JsonObject>>;
    assert.equal(cells['0']['2'].f, '=IFS(B1>3,B1*10)');
    assert.equal(cells['0']['2'].v, 50);
    assert.equal(cells['0']['2'].s, undefined); // unstyled cells should NOT carry style key
    assert.equal(cells['0']['3'].v, '#REF!');
    assert.equal(cells['0']['4'].v, 45659); // 44197 + 1462 days
    assert.equal(cells['1']['1'].v, 10); // shared formula B2: A2*Multiplier = 2*5 = 10
    assert.equal(cells['2']['1'].v, 20); // shifted shared formula B3: A3*Multiplier = 4*5 = 20

    // Re-export back as 1904 XLSX and check serial restored to 44197, plus CF, DV, DefinedNames, AutoFilter preserved
    const exported = await exportXlsx(imported.workbook, {date_system: '1904'});
    const reimported = await importXlsx(exported.bytes, {});
    assert.equal(reimported.report.date_system, '1904');
    assert.equal(reimported.report.defined_names.preserved, 1);
    assert.equal(reimported.report.sheets[0].validations, 1);
    assert.equal(reimported.report.sheets[0].conditional_formatting, 1);
    assert.equal(reimported.report.sheets[0].merges, 1);
    const reCells = ((reimported.workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>);
    assert.equal(reCells['0']['4'].v, 45659);
    assert.equal(reCells['2']['1'].v, 20);

    // Also verify 1900 serial 60 diagnostic AND post-import insert_row_before on a workbook without CF
    const plainXlsx = makeMinimalXlsx(
        {
            'xl/styles.xml': stylesXml,
            'xl/_rels/workbook.xml.rels':
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
                '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
                '</Relationships>',
        },
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
        '<row r="1"><c r="A1" s="1"><v>60</v></c></row>' +
        '<row r="2"><c r="A2"><v>10</v></c><c r="B2"><f>=A2*3</f><v>0</v></c></row>' +
        '</sheetData></worksheet>',
    );
    const imp1900 = await importXlsx(plainXlsx, {});
    assert.ok(imp1900.report.diagnostics.some(d => d.code === 'serial_60_leap_bug'));
    const baseSha = sha256Canonical(imp1900.workbook);
    const opRes = await runOperation({
        version: 1,
        request_id: 'op-after-import',
        operation: 'apply',
        base: {generation: 0, position: 1, sha256: baseSha},
        profile_id: WIRE_PROFILE.id,
        workbook: imp1900.workbook as unknown as JsonObject,
        commands: [{kind: 'insert_row_before', sheet_id: 'sheet_1', row: 2, count: 1}],
    });
    assert.equal(opRes.ok, true);
    if (opRes.ok && 'workbook' in opRes) {
        const expAfterRowInsert = await exportXlsx(opRes.workbook, {});
        const reimpAfterInsert = await importXlsx(expAfterRowInsert.bytes, {});
        const afterCells = ((reimpAfterInsert.workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>);
        // Row 2 shifted down to row 3 (index "2")
        assert.equal(afterCells['2']['0'].v, 10);
        assert.equal(afterCells['2']['1'].v, 30);
    }
});

test('zip-guard blocks path traversal, backslash, NUL, drive letter, symlinks, overlaps, zip-bombs, XXE and external rels', async () => {
    const validContentTypes = enc.encode('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');

    const badArchives: [string, Buffer, RegExp][] = [
        ['dot-dot traversal', buildCustomRawZip([{name: 'xl/../evil.xml', data: validContentTypes}]), /unsafe|invalid_zip|invalid/i],
        ['leading slash', buildCustomRawZip([{name: '/xl/workbook.xml', data: validContentTypes}]), /unsafe|invalid_zip|invalid/i],
        ['backslash', buildCustomRawZip([{name: 'xl\\workbook.xml', data: validContentTypes}]), /unsafe|invalid_zip|invalid/i],
        ['windows drive letter', buildCustomRawZip([{name: 'C:xl/workbook.xml', data: validContentTypes}]), /unsafe|invalid_zip|invalid/i],
        ['NUL byte in name', buildCustomRawZip([{name: 'xl/work\0book.xml', data: validContentTypes}]), /NUL|zip_error|unsafe/i],
        [
            'case-insensitive duplicate',
            buildCustomRawZip([
                {name: 'xl/workbook.xml', data: validContentTypes},
                {name: 'xl/WORKBOOK.XML', data: validContentTypes},
            ]),
            /Duplicate/,
        ],
        [
            'UNIX symlink S_IFLNK',
            buildCustomRawZip([
                {name: 'xl/workbook.xml', data: enc.encode('/etc/passwd'), externalAttrs: 0o120777 << 16},
            ]),
            /symbolic link/,
        ],
        [
            'overlapping ZIP byte ranges',
            buildCustomRawZip([
                {name: 'a.xml', data: enc.encode('<a/>')},
                {name: 'b.xml', data: enc.encode('<b/>'), overrideOffset: 0},
            ]),
            /overlap/i,
        ],
        [
            'zip-bomb ratio > 100x',
            buildCustomRawZip([
                {name: 'xl/workbook.xml', data: Buffer.alloc(1024 * 1024, 0x41), rawDeflate: true},
            ]),
            /compression ratio/,
        ],
        [
            'XXE DOCTYPE',
            makeMinimalXlsx({'xl/workbook.xml': '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><workbook/>'}),
            /DOCTYPE|DTD/,
        ],
        [
            'XInclude',
            makeMinimalXlsx({
                'xl/styles.xml': '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:xi="http://www.w3.org/2001/XInclude"><xi:include href="file:///etc/passwd"/></styleSheet>',
            }),
            /XInclude|DTD/,
        ],
        [
            'disallowed TargetMode=External non-hyperlink',
            makeMinimalXlsx({
                'xl/_rels/workbook.xml.rels':
                    '<?xml version="1.0" encoding="UTF-8"?>' +
                    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
                    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://evil.invalid/t.dotm" TargetMode="External"/>' +
                    '</Relationships>',
            }),
            /Disallowed external relationship/,
        ],
        [
            'disallowed TargetMode=External file:// hyperlink',
            makeMinimalXlsx({
                'xl/_rels/workbook.xml.rels':
                    '<?xml version="1.0" encoding="UTF-8"?>' +
                    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
                    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="file:///etc/passwd" TargetMode="External"/>' +
                    '</Relationships>',
            }),
            /Disallowed external relationship/,
        ],
    ];

    for (const [label, archive, pattern] of badArchives) {
        await assert.rejects(
            () => importXlsx(archive, {}),
            pattern,
            `Expected failure for ${label}`,
        );
    }
});

test('exchange worker and HTTP handler enforce format gates and SHA-256 verification', async () => {
    const csvBuf = Buffer.from('a,b\n1,2\n', 'utf8');
    const xlsxBuf = makeMinimalXlsx();

    const frameOf = (payload: JsonObject): Buffer => Buffer.from(JSON.stringify(payload) + '\n', 'utf8');

    const csvDisabled = await processExchangeFrame(
        frameOf({
            version: 1,
            request_id: 'req-1',
            operation: 'import',
            format: 'csv',
            profile_id: WIRE_PROFILE.id,
            input_b64: csvBuf.toString('base64'),
            input_sha256: sha256Hex(csvBuf),
            options: {},
        }),
        parseEnabledExchangeFormats('xlsx'),
    );
    assert.equal(csvDisabled.ok, false);
    if (!csvDisabled.ok) assert.equal(csvDisabled.error.code, 'format_disabled');

    const badSha = await processExchangeFrame(
        frameOf({
            version: 1,
            request_id: 'req-2',
            operation: 'import',
            format: 'xlsx',
            profile_id: WIRE_PROFILE.id,
            input_b64: xlsxBuf.toString('base64'),
            input_sha256: '0'.repeat(64),
            options: {},
        }),
        parseEnabledExchangeFormats('csv,xlsx'),
    );
    assert.equal(badSha.ok, false);
    if (!badSha.ok) assert.equal(badSha.error.code, 'base_mismatch');

    // Empty enabled set -> HTTP handler returns 404 exchange_disabled
    const disabledHandler = createExchangeHttpHandler([]);
    const disabledRes = await invokeHandler(disabledHandler, {version: 1, request_id: 'h1'});
    assert.equal(disabledRes.status, 404);
    assert.equal(disabledRes.json.error, 'exchange_disabled');

    // Enabled CSV + XLSX HTTP handler round-trip
    const enabledHandler = createExchangeHttpHandler(parseEnabledExchangeFormats('csv,xlsx'));
    try {
        const okRes = await invokeHandler(enabledHandler, {
            version: 1,
            request_id: 'h2',
            operation: 'import',
            format: 'csv',
            profile_id: WIRE_PROFILE.id,
            input_b64: csvBuf.toString('base64'),
            input_sha256: sha256Hex(csvBuf),
            options: {},
        });
        assert.equal(okRes.status, 200);
        assert.equal(okRes.json.ok, true);
        const outWb = JSON.parse(Buffer.from(String(okRes.json.output_b64), 'base64').toString('utf8')) as WorkbookV2;
        assert.equal(canonicalize(outWb.profile), canonicalize(WIRE_PROFILE));
    } finally {
        enabledHandler.close();
    }
});

test('imports theme colours, rich text, filters, extended CF, Print_Area, protection and tables and reports flattened text', async () => {
    const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const rels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const themeXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Custom">' +
        '<a:themeElements><a:clrScheme name="Custom">' +
        '<a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="FAFAFA"/></a:lt1>' +
        '<a:dk2><a:srgbClr val="222222"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2>' +
        '<a:accent1><a:srgbClr val="FF3366"/></a:accent1>' +
        '</a:clrScheme></a:themeElements></a:theme>';
    const stylesXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="${ns}">` +
        '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><color theme="4"/></font></fonts>' +
        '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
        '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" applyFont="1"/></cellXfs>' +
        '<dxfs count="1"><dxf><font><b/><color rgb="FF00AA00"/></font></dxf></dxfs></styleSheet>';
    const sstXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="${ns}" count="1" uniqueCount="1">` +
        '<si><r><rPr><b/></rPr><t>Bold</t></r><r><rPr><i/></rPr><t>Italic</t></r></si></sst>';
    const tableXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><table xmlns="${ns}" id="1" name="SalesTable" displayName="SalesTable" ref="A1:B2">` +
        '<tableColumns count="2"><tableColumn id="1" name="Item"/><tableColumn id="2" name="Amount"/></tableColumns></table>';
    const sheetXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${ns}" xmlns:r="${rels}">` +
        '<sheetData>' +
        '<row r="1"><c r="A1" t="s" s="1"><v>0</v></c><c r="B1"><v>10</v></c></row>' +
        '<row r="2"><c r="A2"><v>20</v></c><c r="B2"><v>30</v></c></row>' +
        '</sheetData>' +
        '<sheetProtection sheet="1" sort="0"/>' +
        '<autoFilter ref="A1:B2"><filterColumn colId="1"><filters><filter val="10"/></filters></filterColumn></autoFilter>' +
        '<conditionalFormatting sqref="B1:B2">' +
        '<cfRule type="colorScale" priority="1"><colorScale><cfvo type="min"/><cfvo type="max"/><color rgb="FFFF0000"/><color rgb="FF00FF00"/></colorScale></cfRule>' +
        '<cfRule type="dataBar" priority="2"><dataBar><cfvo type="min"/><cfvo type="max"/><color rgb="FF336699"/></dataBar></cfRule>' +
        '<cfRule type="top10" dxfId="0" priority="3" rank="1"/><cfRule type="aboveAverage" dxfId="0" priority="4"/><cfRule type="uniqueValues" dxfId="0" priority="5"/>' +
        '</conditionalFormatting>' +
        '<tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>';
    const sheetRels =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        `<Relationship Id="rId1" Type="${rels}/table" Target="../tables/table1.xml"/></Relationships>`;
    const wbXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${ns}" xmlns:r="${rels}">` +
        '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>' +
        '<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">Sheet1!$A$1:$B$2</definedName></definedNames></workbook>';
    const input = makeMinimalXlsx({
        'xl/workbook.xml': wbXml,
        'xl/theme/theme1.xml': themeXml,
        'xl/styles.xml': stylesXml,
        'xl/sharedStrings.xml': sstXml,
        'xl/tables/table1.xml': tableXml,
        'xl/worksheets/_rels/sheet1.xml.rels': sheetRels,
    }, sheetXml);

    const {workbook, report} = await importXlsx(input, {strict_profile: true});
    assert.equal(report.losses.length, 0);
    assert.equal(workbook.tables.length, 1);
    assert.equal(workbook.tables[0].columns[0].column_id, 'Item');
    assert.ok(report.diagnostics.some(d => d.code === 'rich_text_export_loss' && d.target === 'Sheet1!A1'));
    const styles = workbook.native.styles as Record<string, JsonObject>;
    const cellA1 = ((workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>)['0']['0'];
    assert.equal((styles[String(cellA1.s)].cl as JsonObject).rgb, '#ff3366');
    assert.equal((((cellA1.p as JsonObject).body as JsonObject).textRuns as JsonObject[]).length, 2);

    const exported = await exportXlsx(workbook, {});
    assert.deepEqual(exported.report.losses, [{
        scope: 'cell', target: 'Sheet1!A1', property: 'rich_text', status: 'lost', reason: 'rich_text_flattened',
    }]);
    const reimported = await importXlsx(exported.bytes, {strict_profile: true});
    const sheet = (reimported.workbook.native.sheets as Record<string, JsonObject>).sheet_1;
    const runsCell = (sheet.cellData as Record<string, Record<string, JsonObject>>)['0']['0'];
    assert.equal(runsCell.v, 'BoldItalic');
    assert.equal(runsCell.p, undefined);
    assert.equal(reimported.report.sheets[0].conditional_formatting, 5);
    assert.equal(reimported.report.defined_names.preserved, 1);
    assert.equal(reimported.workbook.tables.length, 1);
});

test('streams > 5 MiB XLSX payload via VX01 without base64 frame limit failure', async () => {
    const bigPayload = Buffer.alloc(5 * 1024 * 1024 + 512 * 1024, 0x41);
    const {encodeExchangeStreamFrame, decodeExchangeStreamFrame} = await import('../src/exchange/worker.ts');
    const frame = encodeExchangeStreamFrame({version: 1, request_id: 'big_1', operation: 'import', format: 'xlsx', profile_id: 'univer-oss-basic-1'}, bigPayload);
    assert.ok(frame.length > 5 * 1024 * 1024);
    const decoded = decodeExchangeStreamFrame(frame);
    assert.equal(decoded.payload.length, bigPayload.length);
});

test('recognises DDE links and program calls in formulas, not pipes in literals or sheet names', () => {
    for (const formula of [
        "=cmd|' /C calc'!A0",
        "cmd|'/c powershell'!'A1'",
        "=MSEXCEL|'\\..\\..\\Windows\\System32\\cmd.exe /c calc'!''",
        "=SUM(1,2)+cmd|'x'!A0",
        '=DDE("cmd";"/c calc";"x")',
        '=_xlfn.CALL("kernel32","WinExec","JCJ","calc",0)',
        '=register.id ("a","b")',
        '=IF(A1,EXEC("calc"),0)',
    ]) {
        assert.equal(hasDynamicExchangeLink(formula), true, formula);
    }
    for (const formula of ['="a|b"', "='Q1|Q2'!A1", '=SUM(A1:A3)', '=A1&"|"&B1', '=MYCALL(1)', '=Table1[Col]', '=CALLS', "='it''s|x'!B2"]) {
        assert.equal(hasDynamicExchangeLink(formula), false, formula);
    }
});

test('drops DDE links and program calls from imported cells, names, validations and formats', async () => {
    const input = makeMinimalXlsx({
        'xl/workbook.xml': '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
            '<workbookPr/><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>' +
            "<definedNames><definedName name=\"Launch\">cmd|'/c calc'!A0</definedName><definedName name=\"Safe\">Sheet1!$A$1</definedName></definedNames></workbook>",
    }, '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
        "<row r=\"1\"><c r=\"A1\"><v>1</v></c><c r=\"B1\" t=\"str\"><f>cmd|' /C calc'!A0</f><v>0</v></c><c r=\"C1\"><f>A1+1</f><v>2</v></c></row>" +
        '</sheetData>' +
        '<conditionalFormatting sqref="A1"><cfRule type="expression" priority="1"><formula>DDE("cmd","/c calc","x")=1</formula></cfRule></conditionalFormatting>' +
        '<dataValidations count="1"><dataValidation type="custom" sqref="A2"><formula1>CALL("kernel32","WinExec","JCJ","calc",0)</formula1></dataValidation></dataValidations>' +
        '</worksheet>');
    const {workbook, report} = await importXlsx(input, {});
    const lost = report.losses.filter(loss => loss.reason === 'dde_link_stripped').map(loss => `${loss.property}@${loss.target}`).sort();
    assert.deepEqual(lost, ['conditional_formatting@Sheet1:A1', 'data_validation@Sheet1!A2', 'defined_name@Launch', 'formula@Sheet1!B1']);
    const cells = (workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>;
    assert.equal(cells['0']['1']?.f, undefined);
    assert.equal(cells['0']['2'].f, '=A1+1');
    assert.doesNotMatch(JSON.stringify(workbook.native), /cmd|kernel32|DDE\(/);
    await assert.rejects(() => importXlsx(input, {strict_profile: true}), /Strict profile refuses/);
});

test('leaves DDE links and program calls out of an exported workbook', async () => {
    const {workbook} = await importXlsx(makeMinimalXlsx({}, '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
        '<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1+1</f><v>2</v></c></row></sheetData></worksheet>'), {});
    const cells = (workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>;
    cells['0']['1'].f = "=cmd|' /C calc'!A0";
    cells['0']['2'] = {f: '=A1*3', v: 3};
    const {bytes, report} = await exportXlsx(workbook, {});
    const sheetXml = new TextDecoder().decode(unzipSync(new Uint8Array(bytes))['xl/worksheets/sheet1.xml']);
    assert.doesNotMatch(sheetXml, /calc|cmd/);
    assert.match(sheetXml, /<f>A1\*3<\/f>/);
    assert.ok(report.losses.some(loss => loss.target === 'Sheet1!B1' && loss.reason === 'dde_link_stripped'));
});

test('CSV export neutralises each leading formula trigger in text cells, and nothing else', async () => {
    const {workbook} = await importCsv(Buffer.from('x\n'), {delimiter: ',', line_ending: '\n'});
    const sheetId = (workbook.native.sheetOrder as string[])[0];
    const sheet = (workbook.native.sheets as Record<string, JsonObject>)[sheetId];
    sheet.columnCount = 10;
    sheet.cellData = {'0': {
        '0': {t: 1, v: '@SUM(A1)'},
        '1': {t: 1, v: '-2+3'},
        '2': {t: 1, v: '\tx'},
        '3': {t: 1, v: '\rx'},
        '4': {t: 1, v: 'plain'},
        '5': {t: 2, v: -15},
    }};

    const exported = await exportCsv(workbook, {delimiter: ',', line_ending: '\n'});
    assert.equal(exported.bytes.toString('utf8'), '"\t@SUM(A1)","\t-2+3","\t\tx","\t\rx",plain,-15\n');
    assert.deepEqual(
        exported.report.diagnostics.filter(d => d.code === 'formula_injection_escaped').map(d => d.target),
        ['R1C1', 'R1C2', 'R1C3', 'R1C4'],
    );
});

test('neutralizes OWASP WSTG 2026 CSV formula injection vectors with ExcelResistantTab and RFC 4180 quoting', async () => {
    const vectors = [
        ' =1+1',
        '\t=1+1',
        ' \t=1+1',
        '\n=1+1',
        '|cmd',
        '＝SUM(A1)',
        '＋1',
        '－1',
        '＠A1',
        '  \t\t|calc',
    ];
    const rowCells: Record<string, JsonObject> = {};
    vectors.forEach((value, idx) => {
        rowCells[String(idx)] = {t: 1, v: value};
    });
    const {workbook} = await importCsv(Buffer.from('x\n'), {delimiter: ',', line_ending: '\n'});
    const sheetId = (workbook.native.sheetOrder as string[])[0];
    const sheet = (workbook.native.sheets as Record<string, JsonObject>)[sheetId];
    sheet.rowCount = 10;
    sheet.columnCount = 20;
    sheet.cellData = {'0': rowCells};

    const exported = await exportCsv(workbook, {delimiter: ',', line_ending: '\n'});
    const out = exported.bytes.toString('utf8');
    const expectedLine = vectors.map(v => `"\t${v}"`).join(',') + '\n';
    assert.equal(out, expectedLine);
    assert.equal(exported.report.diagnostics.filter(d => d.code === 'formula_injection_escaped').length, vectors.length);
});

test('parses worksheet and string parts and accepts namespace URLs as cell text', async () => {
    const strings = '<sst><si><t>See http://www.w3.org/2001/XInclude</t></si></sst>';
    const checked = await inspectAndReadXlsxZip(makeMinimalXlsx({'xl/sharedStrings.xml': strings}));
    assert.equal(checked.xmlTexts.get('xl/sharedStrings.xml'), strings);
    for (const name of ['xl/sharedStrings.xml', 'xl/worksheets/sheet1.xml']) {
        await assert.rejects(inspectAndReadXlsxZip(makeMinimalXlsx({[name]: '<unclosed>'})), /Malformed XML/);
    }
});

test('reconciles CSV and XLSX imports by business key, preserving row_ids across swaps and blocking duplicate or missing keys on apply', async () => {
    const initial = await importCsv(Buffer.from('REQ_ID,Title,Amount\nREQ-A,Alpha,100\nREQ-B,Beta,200\nREQ-OLD,Legacy,50\n'), {
        delimiter: ',', line_ending: '\n', sheet_id: 'budget',
    });
    const existing = structuredClone(initial.workbook);
    existing.tables = [{
        table_id: 'items',
        sheet_id: 'budget',
        header_row: 1,
        columns: [
            {column_id: 'req_id', column: 1},
            {column_id: 'title', column: 2},
            {column_id: 'amount', column: 3},
        ],
        rows: [
            {row_id: 'row_a', row: 2},
            {row_id: 'row_b', row: 3},
            {row_id: 'row_old', row: 4},
        ],
    }];

    // Swapped rows (REQ-B now row 2, REQ-A now row 3) + newly added REQ-C + missing REQ-OLD.
    const reimportCsv = Buffer.from('REQ_ID,Title,Amount\nREQ-B,Beta Updated,250\nREQ-A,Alpha,100\nREQ-C,Gamma,300\n');
    const preview = await importCsv(reimportCsv, {
        delimiter: ',',
        line_ending: '\n',
        reconcile: {table_id: 'items', key_column: 'req_id', mode: 'preview'},
        existing_workbook: existing as unknown as JsonObject,
    });
    assert.equal(preview.report.editable_published, false);
    assert.equal(preview.report.reconciliation?.can_apply, false);
    assert.equal(preview.report.reconciliation?.requires_missing_policy, true);
    assert.deepEqual(preview.report.reconciliation?.changed, [{key: 'REQ-B', columns: ['title', 'amount']}]);
    assert.deepEqual(preview.report.reconciliation?.unchanged, ['REQ-A']);
    assert.deepEqual(preview.report.reconciliation?.matched, [
        {key: 'REQ-B', row_id: 'row_b', old_row: 3, new_row: 2},
        {key: 'REQ-A', row_id: 'row_a', old_row: 2, new_row: 3},
    ]);
    assert.equal(preview.report.reconciliation?.added.length, 1);
    assert.equal(preview.report.reconciliation?.added[0]?.key, 'REQ-C');
    assert.deepEqual(preview.report.reconciliation?.missing, [{key: 'REQ-OLD', row_id: 'row_old', old_row: 4}]);

    // Apply via XLSX with the same swapped keys.
    const reimportXlsx = makeMinimalXlsx({}, '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheet/2006/main"><sheetData>' +
        '<row r="1"><c r="A1" t="inlineStr"><is><t>REQ_ID</t></is></c><c r="B1" t="inlineStr"><is><t>Title</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c></row>' +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>REQ-B</t></is></c><c r="B2" t="inlineStr"><is><t>Beta XLSX</t></is></c><c r="C2"><v>250</v></c></row>' +
        '<row r="3"><c r="A3" t="inlineStr"><is><t>REQ-A</t></is></c><c r="B3" t="inlineStr"><is><t>Alpha XLSX</t></is></c><c r="C3"><v>100</v></c></row>' +
        '</sheetData></worksheet>');
    const appliedXlsx = await importXlsx(reimportXlsx, {
        reconcile: {table_id: 'items', key_column: 'REQ_ID', mode: 'apply', missing_row_policy: 'drop_missing'},
        existing_workbook: existing as unknown as JsonObject,
    });
    assert.equal(appliedXlsx.report.editable_published, true);
    const updatedTable = appliedXlsx.workbook.tables.find(t => t.table_id === 'items');
    assert.deepEqual(updatedTable?.rows, [{row_id: 'row_b', row: 2}, {row_id: 'row_a', row: 3}]);

    // Duplicate & missing keys pass preview with can_apply=false and block apply with reconciliation_blocked.
    const badCsv = Buffer.from('REQ_ID,Title,Amount\nREQ-A,Alpha,100\nREQ-A,Dup,101\n,MissingKey,99\n');
    const badPreview = await importCsv(badCsv, {
        reconcile: {table_id: 'items', key_column: 'req_id', mode: 'preview'},
        existing_workbook: existing as unknown as JsonObject,
    });
    assert.equal(badPreview.report.reconciliation?.can_apply, false);
    assert.deepEqual(badPreview.report.reconciliation?.duplicate_keys, ['REQ-A']);
    assert.deepEqual(badPreview.report.reconciliation?.missing_keys, [4]);

    const blockedRes = await processExchangeFrame(Buffer.from(JSON.stringify({
        version: 1,
        request_id: 'reconcile-block-1',
        operation: 'import',
        format: 'csv',
        profile_id: existing.profile.id,
        input_b64: badCsv.toString('base64'),
        input_sha256: createHash('sha256').update(badCsv).digest('hex'),
        options: {
            reconcile: {table_id: 'items', key_column: 'req_id', mode: 'apply'},
            existing_workbook: existing,
        },
    }) + '\n'), ['csv', 'xlsx']);
    assert.equal(blockedRes.ok, false);
    if (!blockedRes.ok) {
        assert.equal(blockedRes.error.code, 'reconciliation_blocked');
        const rep = (blockedRes.error.detail as {report?: {editable_published?: boolean; reconciliation?: {can_apply?: boolean}}})?.report;
        assert.equal(rep?.editable_published, false);
        assert.equal(rep?.reconciliation?.can_apply, false);
    }
});

test('exports IFS with its OOXML prefix without rewriting text literals or other function names', async () => {
    const input = makeMinimalXlsx({}, '<worksheet><sheetData><row r="1">' +
        '<c r="A1"><f>_xlfn.IFS(1=1,"IFS(""ok"")")</f><v>999</v></c>' +
        '<c r="B1"><f>COUNTIFS(A1,"IFS(""ok"")")</f><v>0</v></c>' +
        '</row></sheetData></worksheet>');
    const {workbook} = await importXlsx(input, {});
    const {bytes} = await exportXlsx(workbook, {});
    const xml = Buffer.from(unzipSync(bytes)['xl/worksheets/sheet1.xml']).toString();
    assert.match(xml, /<f>_xlfn\.IFS\(1=1,&quot;IFS\(&quot;&quot;ok&quot;&quot;\)&quot;\)<\/f>/);
    assert.match(xml, /<f>COUNTIFS\(/);
    assert.doesNotMatch(xml, /&quot;_xlfn\./);
});

test('reports unsupported display and what-if tables before publication and rejects invalid profile flags', async () => {
    const input = makeMinimalXlsx({}, '<worksheet><sheetViews><sheetView showZeros="false"/></sheetViews>' +
        '<sheetData><row r="1"><c r="A1"><f t="dataTable" ref="A1:A2" r1="B1"/><v>123</v></c></row></sheetData></worksheet>');
    await assert.rejects(() => importXlsx(input, {strict_profile: 'true'}), {code: 'invalid_message'});
    await assert.rejects(() => importXlsx(input, {strict_profile: true}), {code: 'unsupported_content'});
    const {report} = await importXlsx(input, {strict_profile: false});
    assert.deepEqual(report.losses.map(l => [l.target, l.reason]), [
        ['Sheet1', 'unsupported_hide_zeros'],
        ['Sheet1!A1:A2', 'unsupported_data_table_formula'],
    ]);
});

test('refuses truncated quoted CSV, invalid UTF-8 and a final empty column over the quota', async () => {
    for (const [bytes, reason] of [
        [Buffer.from('x,"unterminated\nfield'), 'malformed_csv_quote'],
        [Buffer.from([0xff, 0x61]), 'invalid_utf8'],
    ] as const) {
        await assert.rejects(() => importCsv(bytes, {}), {code: 'unsupported_content', detail: {reason}});
    }
    await assert.rejects(() => importCsv(Buffer.from(','.repeat(1000)), {}), {code: 'limit_exceeded'});
});

test('counts the final CSV row ending in a delimiter against the row quota', async () => {
    const input = Buffer.from('\n'.repeat(100_000) + 'last,');
    await assert.rejects(() => importCsv(input, {}), {code: 'limit_exceeded'});
    assert.equal((await importCsv(Buffer.from('last,'), {})).report.sheets[0].columns, 2);
});

test('accepts empty header/footer markup in strict XLSX and reports actual print content', async () => {
    const load = (markup: string) => importXlsx(makeMinimalXlsx({}, `<worksheet><sheetData/>${markup}</worksheet>`), {strict_profile: true});
    assert.deepEqual((await load('<headerFooter/>')).report.losses, []);
    assert.deepEqual((await load('<headerFooter xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:p="urn:print"/>')).report.losses, []);
    assert.deepEqual((await load('<headerFooter>\n<oddHeader/></headerFooter>')).report.losses, []);
    await assert.rejects(() => load('<headerFooter><oddFooter>Page &amp;P</oddFooter></headerFooter>'), {code: 'unsupported_content'});
});

test('key identity trims edges only, keeps text codes and never duplicates IDs on replay', async () => {
    const {workbook} = await importCsv(Buffer.from('id,label\n0012,A\n12,B\na,C\n"123456789012345678901",D\nOLD,E\n'), {});
    workbook.tables = [{
        table_id: 'items', sheet_id: (workbook.native.sheetOrder as string[])[0], header_row: 1,
        columns: [{column_id: 'id', column: 1}, {column_id: 'label', column: 2}],
        rows: ['zeros', 'number', 'lower', 'long', 'old'].map((row_id, i) => ({row_id, row: i + 2})),
    }];
    const file = Buffer.from('id,label\n12,B\n 0012 ,A\nA,X\n"123456789012345678901",D\na,C\n');
    const reconcile = {table_id: 'items', key_column: 'id', mode: 'apply', missing_row_policy: 'keep_missing'};
    const first = await importCsv(file, {reconcile, existing_workbook: workbook as unknown as JsonObject});
    assert.deepEqual(first.report.reconciliation?.matched.map(r => r.row_id), ['number', 'zeros', 'long', 'lower']);
    assert.deepEqual(first.report.reconciliation?.added.map(r => r.key), ['A']);
    assert.equal(first.workbook.tables[0].rows.at(-1)?.row_id, 'old');
    const replay = await importCsv(file, {reconcile, existing_workbook: first.workbook as unknown as JsonObject});
    assert.deepEqual(replay.workbook.tables, first.workbook.tables);
    assert.deepEqual(replay.report.reconciliation?.added, []);
    const bad = await importCsv(Buffer.from('id,label\n0012,A\n 0012 ,B\n ,C\n1234567890123456,D\n1.00000000000000001,E\n1e-500,F\n'), {
        reconcile: {...reconcile, mode: 'preview'}, existing_workbook: workbook as unknown as JsonObject,
    });
    assert.equal(bad.report.reconciliation?.can_apply, false);
    assert.deepEqual(bad.report.reconciliation?.disputed.map(r => r.row).sort(), [2, 3, 4, 5, 6, 7]);
});

test('sheet and cell limits include empty elements and accumulate across worksheets', async () => {
    const archive = (sheets: number, extra: number): Buffer => Buffer.from(zipSync({
        'xl/workbook.xml': enc.encode('<workbook>' + '<sheet/>'.repeat(sheets) + '</workbook>'),
        'xl/worksheets/sheet1.xml': enc.encode('<worksheet>' + '<c/>'.repeat(249_999) + '</worksheet>'),
        'xl/worksheets/sheet2.xml': enc.encode('<worksheet>' + '<c/>'.repeat(extra) + '</worksheet>'),
    }, {level: 0}));
    await inspectAndReadXlsxZip(archive(100, 1));
    await assert.rejects(() => inspectAndReadXlsxZip(archive(101, 1)), {code: 'limit_exceeded'});
    await assert.rejects(() => inspectAndReadXlsxZip(archive(100, 2)), {code: 'limit_exceeded'});
});

test('CLI and HTTP count empty CSV fields against the same physical cell budget', async () => {
    const handler = createExchangeHttpHandler(['csv']);
    try {
        for (const over of [false, true]) {
            const bytes = Buffer.from((','.repeat(999) + '\n').repeat(250) + (over ? 'x' : ''));
            const request = {
                version: 1, request_id: 'field-limit', operation: 'import', format: 'csv', profile_id: WIRE_PROFILE.id,
                input_b64: bytes.toString('base64'), input_sha256: sha256Hex(bytes), options: {},
            };
            const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../src/exchange/cli.ts', import.meta.url))], {
                input: JSON.stringify(request) + '\n', encoding: 'utf8',
                env: {...process.env, SHEETS_EXCHANGE_FORMATS: 'csv'},
            });
            assert.equal(cli.status, 0, cli.stderr);
            const http = await invokeHandler(handler, request);
            for (const result of [JSON.parse(cli.stdout), http.json]) {
                assert.equal(result.ok, !over);
                if (over) assert.equal(result.error.code, 'limit_exceeded');
            }
        }
    } finally {
        handler.close();
    }
});

test('keeps serial fractions, percentage, hidden display and ordered date warnings through XLSX', async () => {
    const styles = '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<numFmts count="1"><numFmt numFmtId="164" formatCode=";;;"/></numFmts>' +
        '<cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="9"/><xf numFmtId="164"/></cellXfs></styleSheet>';
    const sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetData><row r="1"><c r="A1" s="1"><v>60.25</v></c><c r="B1" s="2"><v>0.5</v></c>' +
        '<c r="C1" s="3"><v>41</v></c><c r="D1" s="1"><v>60.75</v></c>' +
        '<c r="E1" t="d"><v>2025-01-02T12:00:00Z</v></c></row></sheetData></worksheet>';
    for (const date_system of ['1900', '1904'] as const) {
        const shift = date_system === '1904' ? 1462 : 0;
        const code = shift ? 'date1904_shifted' : 'serial_60_leap_bug';
        const bytes = makeMinimalXlsx({'xl/styles.xml': styles}, sheet, `<workbookPr date1904="${shift ? 1 : 0}"/>`);
        const first = await importXlsx(bytes, {});
        const second = await importXlsx((await exportXlsx(first.workbook, {date_system})).bytes, {});
        for (const result of [first, second]) {
            const warnings = result.report.diagnostics.filter(item => item.code === code);
            assert.deepEqual(warnings.map(w => w.target), ['Sheet1!A1', 'Sheet1!D1']);
            const rows = (result.workbook.native.sheets as Record<string, JsonObject>).sheet_1.cellData as Record<string, Record<string, JsonObject>>;
            assert.deepEqual(Object.values(rows['0']).map(cell => [cell.t, cell.v]),
                [[2, 60.25 + shift], [2, 0.5], [2, 41], [2, 60.75 + shift], [2, 45659.5]]);
            const session = UniverWorkbookSession.open(result.workbook.native);
            try {
                assert.equal(session.readback('sheet_1', {row: 1, column: 2}).display_text, '50%');
                assert.equal(session.readback('sheet_1', {row: 1, column: 3}).display_text, '');
            } finally {
                session.dispose();
            }
        }
    }
});
