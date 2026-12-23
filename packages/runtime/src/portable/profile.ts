/**
 * Immutable runtime profile definition (no filesystem or dependency-tree traversal).
 * Portable: zero Node.js built-ins or globals.
 */
import {WireError} from '../wire-error.ts';
import {canonicalize} from './canonical.ts';

export const PROFILE_SCHEMA_VERSION = 1 as const;

export interface ProfilePlugin {
    name: string;
    version: string;
    license: 'Apache-2.0';
}

export interface ProfileRef {
    id: string;
    engine: string;
    plugins: ProfilePlugin[];
}

export interface WireProfileRef {
    id: string;
    engine: string;
    plugins: {name: string; version: string}[];
}

/** Wire profile. `engine` is `name@version` of `@univerjs/core`. */
export const PROFILE: ProfileRef = {
    id: 'univer-oss-basic-1',
    engine: '@univerjs/core@1.5.2',
    plugins: [
        { name: '@univerjs/data-validation', version: '1.5.2', license: 'Apache-2.0' },
        { name: '@univerjs/docs', version: '1.5.2', license: 'Apache-2.0' },
        { name: '@univerjs/engine-formula', version: '1.5.2', license: 'Apache-2.0' },
        { name: '@univerjs/engine-render', version: '1.5.2', license: 'Apache-2.0' },
        { name: '@univerjs/sheets', version: '1.5.2', license: 'Apache-2.0' },
        { name: '@univerjs/sheets-conditional-formatting', version: '1.5.2', license: 'Apache-2.0' },
        { name: '@univerjs/sheets-data-validation', version: '1.5.2', license: 'Apache-2.0' },
        { name: '@univerjs/sheets-filter', version: '1.5.2', license: 'Apache-2.0' },
        { name: '@univerjs/sheets-formula', version: '1.5.2', license: 'Apache-2.0' },
        { name: '@univerjs/sheets-hyper-link', version: '1.5.2', license: 'Apache-2.0' },
        { name: '@univerjs/sheets-numfmt', version: '1.5.2', license: 'Apache-2.0' },
    ],
};

export const WIRE_PROFILE: WireProfileRef = {
    id: PROFILE.id,
    engine: PROFILE.engine,
    plugins: PROFILE.plugins.map(({name, version}) => ({name, version})),
};

export const PROFILE_RESOURCES: readonly string[] = [
    'SHEET_AuthzIoMockService_PLUGIN',
    'SHEET_CONDITIONAL_FORMATTING_PLUGIN',
    'SHEET_DATA_VALIDATION_PLUGIN',
    'SHEET_DEFINED_NAME_PLUGIN',
    'SHEET_FILTER_PLUGIN',
    'SHEET_HYPER_LINK_PLUGIN',
    'SHEET_RANGE_PROTECTION_PLUGIN',
    'SHEET_RANGE_THEME_MODEL_PLUGIN',
    'SHEET_WORKSHEET_PROTECTION_PLUGIN',
    'SHEET_WORKSHEET_PROTECTION_POINT_PLUGIN',
    'VAULTER_SHEET_VISIBILITY_PLUGIN',
];

/** Resource id preserving XLSX sheet visibility states (`visible` | `hidden` | `veryHidden`). */
export const SHEET_VISIBILITY_RESOURCE = 'VAULTER_SHEET_VISIBILITY_PLUGIN';

/** Resource id written by `@univerjs/sheets-conditional-formatting`. */
export const CONDITIONAL_FORMATTING_RESOURCE = 'SHEET_CONDITIONAL_FORMATTING_PLUGIN';

export const SUPPORTED_COMMANDS = [
    'set_number',
    'set_text',
    'set_boolean',
    'set_formula',
    'set_values',
    'insert_row_before',
    'delete_row',
    'insert_column_before',
    'delete_column',
    'add_sheet',
    'rename_sheet',
    'delete_sheet',
    'set_format',
    'merge_cells',
    'unmerge_cells',
    'set_freeze',
    'fill_formula',
    'define_table',
    'append_table_row',
    'sort_table',
] as const;

export type SupportedCommand = (typeof SUPPORTED_COMMANDS)[number];

const PERSISTING_COMMANDS: ReadonlySet<string> = new Set(SUPPORTED_COMMANDS);

const STRUCTURAL_COMMANDS: ReadonlySet<string> = new Set([
    'insert_row_before',
    'delete_row',
    'insert_column_before',
    'delete_column',
    'sort_table',
]);

export const DEFAULT_LIMITS = {
    max_commands: 64,
    max_cells_per_command: 10_000,
    calculation_timeout_ms: 20_000,
} as const;

export const RUNTIME_PROCESS = {
    isolation: 'child_process.fork',
    workerThreads: false,
    maxOldSpaceSizeMb: 640,
    restartAfterTasks: 50,
    formulaMode: 'FORCED',
    calculationBarrier: 'onCalculationResultApplied',
    staleCache: 'unverified_until_recalculation',
} as const;

export const BANNED_PRODUCTION_PACKAGES = [
    'handsontable',
    'hyperformula',
    'dunglas/mercure',
    'minio/minio',
    'exceljs',
    'unzipper',
    'mammoth',
    'xlsx',
    'libclamav',
    '@tiptap-pro',
    '@univerjs-pro',
    '@univer-cli',
] as const;

const BANNED_EXACT = new Set<string>(BANNED_PRODUCTION_PACKAGES);
const BANNED_PREFIXES = ['@univerjs-pro/', '@univer-cli/', '@tiptap-pro/'] as const;

export type GateReason = 'unknown_resource' | 'conditional_formatting_shift' | 'resource_not_preserved';

export type GateDecision =
    | { allowed: true }
    | { allowed: false; code: 'unsupported_content'; reason: GateReason; resources: string[] };

export function isBannedProductionPackage(name: string): boolean {
    if (BANNED_EXACT.has(name)) return true;
    return BANNED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function assertProductionDependencies(dependencies: Readonly<Record<string, string>>): void {
    for (const name of Object.keys(dependencies)) {
        if (isBannedProductionPackage(name)) {
            throw new Error(`unsupported production dependency ${name}`);
        }
    }
}

export function gateCommand(resourceNames: readonly string[], commandKind: string): GateDecision {
    const persisted = PERSISTING_COMMANDS.has(commandKind);
    const structural = STRUCTURAL_COMMANDS.has(commandKind);
    const unknown = resourceNames.filter((name) => !PROFILE_RESOURCES.includes(name) && name !== CONDITIONAL_FORMATTING_RESOURCE);
    if (unknown.length > 0 && persisted) {
        return { allowed: false, code: 'unsupported_content', reason: 'unknown_resource', resources: unknown };
    }
    const hasConditionalFormatting = resourceNames.includes(CONDITIONAL_FORMATTING_RESOURCE);
    if (hasConditionalFormatting && structural) {
        return {
            allowed: false,
            code: 'unsupported_content',
            reason: 'conditional_formatting_shift',
            resources: [CONDITIONAL_FORMATTING_RESOURCE],
        };
    }
    if (hasConditionalFormatting && persisted && !PROFILE_RESOURCES.includes(CONDITIONAL_FORMATTING_RESOURCE)) {
        return {
            allowed: false,
            code: 'unsupported_content',
            reason: 'resource_not_preserved',
            resources: [CONDITIONAL_FORMATTING_RESOURCE],
        };
    }
    return { allowed: true };
}

export function assertCommandAllowed(resourceNames: readonly string[], commandKind: string): void {
    const decision = gateCommand(resourceNames, commandKind);
    if (!decision.allowed) {
        throw new Error(`unsupported_content ${decision.reason}: ${decision.resources.join(', ')}`);
    }
}

export const PROFILE_MANIFEST = {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    id: PROFILE.id,
    engine: PROFILE.engine,
    license: 'Apache-2.0',
    plugins: PROFILE.plugins,
    resources: PROFILE_RESOURCES,
    commands: SUPPORTED_COMMANDS,
    limits: DEFAULT_LIMITS,
    process: RUNTIME_PROCESS,
    bannedProductionPackages: BANNED_PRODUCTION_PACKAGES,
    conditionalFormattingResource: CONDITIONAL_FORMATTING_RESOURCE,
    crossCheck: { name: '@ironcalc/nodejs', version: '0.9.1', license: 'MIT OR Apache-2.0', production: false },
    offlineBenchmark: { name: 'handsontable+hyperformula', production: false },
} as const;

/**
 * Verifies that an incoming profile matches the expected immutable profile
 * (id, engine, and exact ordered list of plugins with identical versions).
 * Throws `WireError('profile_mismatch', ...)` on any discrepancy.
 */
export function assertProfileMatches(expected: WireProfileRef, actual: WireProfileRef, profileId?: string): void {
    if ((profileId !== undefined && profileId !== expected.id) || canonicalize(actual) !== canonicalize(expected)) {
        throw new WireError('profile_mismatch', `runtime serves ${expected.id}`, {
            expected: expected.id,
            actual: actual.id,
        });
    }
}
