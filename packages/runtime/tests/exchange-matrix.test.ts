import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {basename, join} from 'node:path';
import {test} from 'node:test';
import {unzipSync} from 'fflate';
import {exportCsv, importCsv} from '../src/exchange/csv.ts';
import {ExchangeError, type ExchangeReport} from '../src/exchange/types.ts';
import {exportXlsx, importXlsx} from '../src/exchange/xlsx.ts';
import {runOperation} from '../src/operation.ts';
import {WIRE_PROFILE} from '../src/profile.ts';
import {sha256Canonical, type JsonObject, type WorkbookV2} from '../src/protocol.ts';

interface Fixture {
    name: string;
    sha256: string;
    format: 'xlsx' | 'csv';
    sheets: string[];
    sheet?: string;
    date_system?: '1900' | '1904';
    defined_names?: number;
    strict?: 'accepted' | 'refused';
    dialect?: JsonObject;
    rows?: number;
    values: Record<string, number | boolean | string>;
    formulas?: Record<string, string>;
    edit: {address: string; before: number; after: number};
    recalculated?: Record<string, number>;
    transformed?: Record<string, string>;
    import_diagnostics: string[];
    export_diagnostics: string[];
    reopen_diagnostics: string[];
    losses?: string[];
    unknown_parts?: string[];
}

const dir = new URL('../../../tests/fixtures/exchange/', import.meta.url);
const {fixtures}: {fixtures: Fixture[]} = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'));
const {files}: {files: JsonObject[]} = JSON.parse(readFileSync(new URL('provenance.json', dir), 'utf8'));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const evidence = process.env.SHEETS_EXCHANGE_EVIDENCE_DIR;

test('every exchange fixture has one test case and one producer record', () => {
    const names = readdirSync(dir, {recursive: true, encoding: 'utf8'}).filter(f => /\.(xlsx|csv)$/.test(f)).map(f => f.replaceAll('\\', '/')).sort();
    assert.deepEqual(fixtures.map(f => f.name).sort(), names);
    assert.deepEqual(files.map(f => f.name).sort(), names);
    for (const f of files) {
        assert.ok(f.source && f.license && f.version && f.producer && 'locale' in f);
        const bytes = readFileSync(new URL(String(f.name), dir));
        assert.equal(sha256(bytes), f.sha256);
        if (f.producer === 'Microsoft Excel') {
            const zip = unzipSync(bytes);
            const props = Buffer.from(zip['docProps/app.xml']).toString();
            assert.ok(props.includes('<Application>Microsoft Excel</Application>'));
            assert.ok(props.includes(`<AppVersion>${f.version}</AppVersion>`));
            assert.ok(Buffer.from(zip['xl/workbook.xml']).toString().includes(`rupBuild="${f.rupBuild}"`));
        }
    }
});

function coordinates(address: string) {
    assert.match(address, /^[A-Z][1-9]\d*$/);
    return {row: Number(address.slice(1)), column: address.charCodeAt(0) - 64};
}

function cell(book: WorkbookV2, id: string, address: string): JsonObject {
    const sheet = (book.native.sheets as Record<string, JsonObject>)[id];
    const {row, column} = coordinates(address);
    const data = sheet.cellData as Record<string, Record<string, JsonObject>>;
    assert.ok(data[row - 1]?.[column - 1], `${id}!${address} is missing`);
    return data[row - 1][column - 1];
}

function assertValue(actual: JsonObject, expected: number | boolean | string) {
    if (typeof expected === 'number') {
        assert.equal(actual.t, 2);
        // Only computed numbers may differ by a rounding error. Literal input is exact.
        if (actual.f) assert.ok(typeof actual.v === 'number' && Math.abs(actual.v - expected) < 1e-10);
        else assert.equal(actual.v, expected);
    } else {
        assert.equal(actual.t, typeof expected === 'boolean' ? 3 : 1);
        assert.equal(actual.v, typeof expected === 'boolean' ? Number(expected) : expected);
        assert.equal(actual.f, undefined);
    }
}

// Compare the entire persisted workbook, including styles, sheet order, rules, references and tables.
// Imports allocate fresh workbook/rule ids. Resolve those ids without removing the references.
function model(book: WorkbookV2) {
    const native = structuredClone(book.native);
    native.id = 'workbook';
    for (const resource of native.resources as JsonObject[]) {
        const data = JSON.parse(String(resource.data || '{}'));
        if (['SHEET_CONDITIONAL_FORMATTING_PLUGIN', 'SHEET_DATA_VALIDATION_PLUGIN'].includes(String(resource.name))) {
            for (const rules of Object.values(data) as JsonObject[][]) {
                for (const rule of rules) {
                    delete rule.uid;
                    delete rule.cfId;
                }
            }
        }
        resource.data = data;
    }
    return JSON.parse(JSON.stringify({...book, native}, (key, value) => {
        if (key !== 'unitId') return value;
        assert.equal(value, book.native.id);
        return 'workbook';
    }));
}

function diagnostics(report: ExchangeReport) {
    return report.diagnostics.map(d => d.target ? `${d.code}@${d.target}` : d.code).sort();
}

function checkFeatures(f: Fixture, book: WorkbookV2) {
    const sheet = (book.native.sheets as Record<string, JsonObject>).sheet_1;
    const style = (address: string) => (book.native.styles as Record<string, JsonObject>)[String(cell(book, 'sheet_1', address).s)];
    if (f.name.startsWith('budget-')) {
        assert.deepEqual(style('A2').n, {pattern: 'yyyy-mm-dd'});
        assert.equal((sheet.freeze as JsonObject).ySplit, 1);
        assert.equal((sheet.mergeData as JsonObject[]).length, 1);
        assert.equal(cell(book, 'sheet_1', 'E1').v, f.name === 'budget-1900.xlsx' ? 0.2 : 0.1);
        const resources = book.native.resources as JsonObject[];
        const data = (name: string) => JSON.parse(String(resources.find(r => r.name === name)?.data));
        assert.equal(data('SHEET_DEFINED_NAME_PLUGIN').dn_1.formulaOrRefString, '=Budget!$E$1');
        assert.equal(data('SHEET_DATA_VALIDATION_PLUGIN').sheet_1[0].formula1, '["approved","pending"]');
        assert.equal(data('SHEET_FILTER_PLUGIN').sheet_1.ref.endColumn, 3);
        if (f.name === 'budget-1900.xlsx') {
            assert.equal(data('SHEET_CONDITIONAL_FORMATTING_PLUGIN').sheet_1[0].rule.value, 100);
        }
    } else if (f.name.startsWith('libreoffice/')) {
        const rows = sheet.rowData as Record<string, JsonObject>;
        assert.equal(rows[2].hd, 1);
        assert.equal(rows[5].hd, 1); // The entire row is empty.
        assert.equal((sheet.columnData as Record<string, JsonObject>)[0].w, 212);
        assert.equal(style('A1').tb, 3);
        assert.equal(style('A1').bl, 1);
        assert.ok((style('A1').bd as JsonObject).b);
        assert.match(String((style('B3').n as JsonObject).pattern), /;;@$/);
        assert.match(String((style('C2').n as JsonObject).pattern), /0\.00%$/);
        assert.match(String((style('D2').n as JsonObject).pattern), /hh:mm$/);
        const resources = book.native.resources as JsonObject[];
        const rule = JSON.parse(String(resources.find(r => r.name === 'SHEET_DATA_VALIDATION_PLUGIN')?.data)).sheet_1[0];
        assert.deepEqual([rule.type, rule.operator, rule.formula1, rule.formula2], ['decimal', 'between', '-50', '50']);
        assert.ok(resources.some(r => String(r.data).includes('_xlnm.Print_Area')));
    } else if (f.name.includes('LocalePrefix')) {
        const patterns = ['A1', 'A2', 'A3', 'A4'].map(a => String((style(a).n as JsonObject).pattern));
        assert.deepEqual(patterns.map(p => p.match(/^\[\$-([\w]+)\]/)?.[1]).sort(), ['409', '809', 'C09', 'F800']);
    } else if (f.name.includes('PivotTables')) {
        assert.equal(book.tables[0].table_id, 'PastrySalesData');
        assertValue(cell(book, 'sheet_1', 'E8'), 2966); // Static value, no pivot recalculation.
    } else if (f.name === 'sheet-visibility.xlsx') {
        const hidden = (book.native.sheets as Record<string, JsonObject>).sheet_2;
        assert.equal(hidden.hidden, 1);
    } else if (f.name === 'shared-column-formula.xlsx') {
        assert.equal(cell(book, 'sheet_1', 'B2').f, '=A2*2');
        assert.equal(cell(book, 'sheet_1', 'B3').f, '=A3*2');
        assert.equal(cell(book, 'sheet_1', 'B4').f, '=A4*2');
    }
}

for (const f of fixtures) {
    test(`source → import → edit → export → reopen: ${f.name}`, async () => {
        const bytes = readFileSync(new URL(f.name, dir));
        assert.equal(sha256(bytes), f.sha256);
        const xlsx = f.format === 'xlsx';
        const options: JsonObject = xlsx ? {date_system: f.date_system!} : f.dialect!;
        const load = xlsx ? importXlsx : importCsv;
        const {workbook, report} = await load(bytes, options);
        assert.equal(report.source_sha256, f.sha256);
        assert.equal(report.output_sha256, sha256Canonical(workbook));
        assert.deepEqual(report.sheets.map(s => s.name), f.sheets);
        assert.deepEqual(diagnostics(report), [...f.import_diagnostics].sort());
        const unknown = f.unknown_parts ?? [];
        assert.deepEqual(report.unknown_parts, unknown);
        assert.deepEqual(report.losses.map(l => `${l.reason}@${l.target}`).sort(), [
            ...f.losses ?? [], ...unknown.map(part => `unsupported_ooxml_part@${part}`),
        ].sort());
        if (xlsx) {
            assert.equal(report.date_system, f.date_system);
            assert.deepEqual(report.defined_names, {preserved: f.defined_names, lost: 0});
            if (f.strict === 'refused') {
                await assert.rejects(() => importXlsx(bytes, {strict_profile: true}), err => {
                    assert.ok(err instanceof ExchangeError);
                    assert.equal(err.code, 'unsupported_content');
                    assert.equal(err.detail?.reason, 'strict_profile_loss');
                    const strict = err.detail?.report as JsonObject;
                    assert.equal(strict.editable_published, false);
                    assert.equal(strict.source_sha256, f.sha256);
                    assert.deepEqual(strict.losses, report.losses);
                    return true;
                });
            } else {
                assert.equal(f.strict, 'accepted');
                assert.deepEqual(model((await importXlsx(bytes, {strict_profile: true})).workbook), model(workbook));
            }
        } else {
            assert.equal(report.sheets[0].rows, f.rows);
            assert.equal(report.dialect?.delimiter, options.delimiter);
            assert.equal(report.dialect?.encoding, 'utf-8');
        }
        const id = f.sheet ?? 'sheet_1';
        const {address, before, after} = f.edit;
        for (const [a, value] of Object.entries(f.values)) assertValue(cell(workbook, id, a), value);
        for (const [a, formula] of Object.entries(f.formulas ?? {})) assert.equal(cell(workbook, id, a).f, formula);
        checkFeatures(f, workbook);
        assertValue(cell(workbook, id, address), before);
        const result = await runOperation({
            version: 1, request_id: 'exchange-edit', operation: 'apply', profile_id: WIRE_PROFILE.id,
            base: {generation: 0, position: 1, sha256: report.output_sha256},
            workbook: workbook as unknown as JsonObject,
            commands: [{kind: 'set_number', sheet_id: id, ...coordinates(address), expected: {number: before}, value: after}],
        });
        assert.ok(result.ok && 'workbook' in result);
        const edited = result.workbook;
        assertValue(cell(edited, id, address), after);
        for (const [a, value] of Object.entries(f.recalculated ?? {})) {
            assertValue(cell(edited, id, a), value);
            assert.equal(cell(edited, id, a).f, f.formulas?.[a]);
        }

        const output = await (xlsx ? exportXlsx : exportCsv)(edited, options);
        assert.equal(output.report.source_sha256, sha256Canonical(edited));
        assert.equal(output.report.output_sha256, sha256(output.bytes));
        assert.deepEqual(diagnostics(output.report), [...f.export_diagnostics].sort());
        assert.deepEqual(output.report.losses, []);
        if (f.name.startsWith('budget-')) {
            const zip = unzipSync(output.bytes);
            assert.match(Buffer.from(zip['xl/styles.xml']).toString(), /formatCode="yyyy-mm-dd"/);
            if (f.date_system === '1904') {
                assert.match(Buffer.from(zip['xl/worksheets/sheet1.xml']).toString(), /<c r="A2" s="\d+"><v>44197<\/v>/);
            }
        } else if (!xlsx) {
            assert.equal(output.bytes.toString().startsWith('\uFEFF'), options.bom);
            assert.ok(output.bytes.toString().endsWith(String(options.line_ending)));
        }
        const reopened = await load(output.bytes, {...options, strict_profile: true});
        assert.equal(reopened.report.source_sha256, output.report.output_sha256);
        assert.equal(reopened.report.date_system, f.date_system);
        assert.deepEqual(reopened.report.losses, []);
        assert.deepEqual(diagnostics(reopened.report), [...f.reopen_diagnostics].sort());
        checkFeatures(f, reopened.workbook);
        const expected = structuredClone(edited);
        for (const [a, value] of Object.entries(f.transformed ?? {})) cell(expected, id, a).v = value;
        assert.deepEqual(model(reopened.workbook), model(expected));
        if (evidence) {
            mkdirSync(evidence, {recursive: true});
            const path = join(evidence, basename(f.name));
            writeFileSync(path, output.bytes);
            writeFileSync(path + '.json', JSON.stringify({source: report, export: output.report, reopen: reopened.report}, null, 2));
        }
    });
}
