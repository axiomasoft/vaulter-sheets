/** Offline adapter for approved v2 workbooks or the synthetic Excel recalculation vector. */
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {SaxesParser} from 'saxes';
import {WIRE_PROFILE} from '../../packages/runtime/src/profile.ts';
import {UniverWorkbookSession} from '../../packages/runtime/src/engine/univer.ts';
import {verifyWorkbookWithIronCalc} from '../../packages/runtime/src/engine/ironcalc.ts';
import {exportXlsx} from '../../packages/runtime/src/exchange/xlsx.ts';
import {inspectAndReadXlsxZip} from '../../packages/runtime/src/exchange/zip-guard.ts';
import {countFormulaUsage, formulaCases} from './corpus.mjs';

const vector = formulaCases();

function synthetic(probe = 0) {
    const rows = {};
    for (const [index, [a, b]] of vector.inputs.entries()) rows[index] = {0: {v: a, t: 2}, 1: {v: b, t: 2}};
    for (const [index, [, , f]] of vector.cases.entries()) (rows[index] ??= {})[2] = {f};
    // A changed input and dependent probe distinguish an unchanged export from recalculated caches.
    rows[0][3] = {v: probe, t: 2};
    rows[0][4] = {f: '=D1+1'};
    rows[0][5] = {f: '=SUM(B1:B2,D1)'};
    rows[0][6] = {f: '=SUM(PilotInput)'};
    rows[0][7] = {f: '=IF(G1>0,F1,0)'};
    const names = {probe: {name: 'PilotInput', id: 'probe', localSheetId: 'AllDefaultWorkbook', formulaOrRefString: '=Pilot!$D$1'}};
    return {format_version: 2, profile: WIRE_PROFILE, tables: [], native: {
        id: 'vectors', name: 'Vectors', appVersion: '1.5.2', locale: 'enUS', sheetOrder: ['pilot'],
        styles: {}, resources: [{name: 'SHEET_DEFINED_NAME_PLUGIN', data: JSON.stringify(names)}], sheets: {pilot: {
            id: 'pilot', name: 'Pilot', rowCount: 30, columnCount: 10, cellData: rows,
        }},
    }};
}

async function compare(file) {
    const bytes = readFileSync(file);
    const {xmlTexts} = await inspectAndReadXlsxZip(bytes);
    const xml = xmlTexts.get('xl/worksheets/sheet1.xml');
    if (!xml) throw Error('Missing first worksheet');
    // Read OOXML caches directly. Reopening via Univer here would replace the Excel evidence.
    const cells = new Map();
    const parser = new SaxesParser({xmlns: true});
    let current, field;
    parser.on('opentag', tag => {
        if (tag.local === 'c') {
            current = {type: tag.attributes.t?.value ?? 'n', f: '', v: ''};
            cells.set(tag.attributes.r?.value, current);
        } else if (tag.local === 'v' || tag.local === 'f') field = tag.local;
    });
    parser.on('text', text => { if (current && field) current[field] += text; });
    parser.on('closetag', tag => {
        if (tag.local === field) field = undefined;
        if (tag.local === 'c') current = undefined;
    });
    parser.write(xml).close();
    if (cells.get('D1')?.v !== '12345' || cells.get('E1')?.v !== '12346' || cells.get('E1')?.f !== 'D1+1') {
        throw Error('Change D1 to 12345, force a full Excel recalculation and save a separate copy.');
    }
    for (const [row, inputs] of vector.inputs.entries()) {
        for (const [col, input] of inputs.entries()) {
            const cell = cells.get('AB'[col] + (row + 1));
            if (cell?.type !== 'n' || cell.f || Number(cell.v) !== input) throw Error('Input changed');
        }
    }
    const book = synthetic(12345);
    const session = UniverWorkbookSession.open(book.native);
    try {
        await session.settle(20_000);
        book.native = session.save();
        const independent = await verifyWorkbookWithIronCalc(book);
        const checks = vector.cases.map(([name, variant, formula, expected], index) => {
            const cell = cells.get('C' + (index + 1));
            const univer = session.readback('pilot', {row: index + 1, column: 3});
            const error = typeof expected === 'string';
            const formulaMatches = cell?.f === formula.slice(1);
            const excelMatches = formulaMatches && cell.v !== '' && (error
                ? cell.type === 'e' && cell.v === expected
                : cell.type === 'n' && Number(cell.v) === expected);
            const univerMatches = error ? univer.calc_error === expected : univer.calc_error === null && univer.value === expected;
            return {name, variant, formulaMatches, excelMatches, univerMatches};
        });
        for (const [col, formula, expected] of [['F', 'SUM(B1:B2,D1)', 12395], ['G', 'SUM(PilotInput)', 12345], ['H', 'IF(G1>0,F1,0)', 12395]]) {
            const cell = cells.get(col + '1');
            const univer = session.readback('pilot', {row: 1, column: col.charCodeAt(0) - 64});
            const formulaMatches = cell?.f === formula;
            checks.push({name: col + '1', variant: 'dependency', formulaMatches,
                excelMatches: formulaMatches && cell.type === 'n' && Number(cell.v) === expected,
                univerMatches: univer.calc_error === null && univer.value === expected});
        }
        if (checks.some(c => !c.excelMatches || !c.univerMatches) || independent.mismatched || independent.skipped_unsupported) {
            process.exitCode = 1;
        }
        return {sha256: createHash('sha256').update(bytes).digest('hex'), profile: WIRE_PROFILE.id, checks, independent};
    } finally {
        session.dispose();
    }
}

const [mode, ...files] = process.argv.slice(2);
if (mode === 'inventory' && files.length) {
    function* books() {
        for (const file of files) yield JSON.parse(readFileSync(file, 'utf8'));
    }
    console.log(JSON.stringify(countFormulaUsage(books())));
} else if (mode === 'prepare' && files.length === 1) {
    writeFileSync(files[0], (await exportXlsx(synthetic(), {})).bytes, {flag: 'wx'});
} else if (mode === 'compare' && files.length === 1) {
    console.log(JSON.stringify(await compare(files[0]), null, 2));
} else {
    throw Error('Use inventory <approved v2 JSON files>, prepare <new synthetic.xlsx> or compare <recalculated.xlsx>');
}
