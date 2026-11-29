import {WIRE_PROFILE} from './profile.ts';
import {sha256Canonical, type Response} from './protocol.ts';

export function createReadinessProbe(): Buffer {
    const workbook = {
        format_version: 2,
        profile: WIRE_PROFILE,
        tables: [],
        native: {
            id: 'health',
            name: 'Health',
            appVersion: '1.5.2',
            locale: 'enUS',
            styles: {},
            resources: [],
            sheetOrder: ['health'],
            sheets: {
                health: {
                    id: 'health',
                    name: 'Health',
                    rowCount: 5,
                    columnCount: 5,
                    cellData: {0: {0: {f: '=1+1'}}},
                },
            },
        },
    };
    const probe = {
        version: 1,
        request_id: 'readiness',
        operation: 'read',
        profile_id: WIRE_PROFILE.id,
        base: {generation: 0, position: 0, sha256: sha256Canonical(workbook)},
        workbook,
        selector: {ranges: [{sheet_id: 'health', range: 'A1:A1'}]},
    };
    return Buffer.from(JSON.stringify(probe) + '\n', 'utf8');
}

export function isReadinessProbeResult(result: Response): boolean {
    return result.ok && result.operation === 'read' && result.data.ranges[0]?.cells[0]?.value === 2;
}
