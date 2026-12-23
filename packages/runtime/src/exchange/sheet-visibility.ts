import {ExchangeError, type JsonObject} from './types.ts';

export type SheetVisibilityState = 'visible' | 'hidden' | 'veryHidden';

export const SHEET_VISIBILITY_RESOURCE = 'VAULTER_SHEET_VISIBILITY_PLUGIN' as const;

export function parseSheetVisibilityState(raw: string | undefined): SheetVisibilityState {
    if (raw === undefined || raw === '' || raw === 'visible') {
        return 'visible';
    }
    if (raw === 'hidden' || raw === 'veryHidden') {
        return raw;
    }
    throw new ExchangeError('unsupported_content', `Unsupported sheet visibility state: ${raw}`, {
        reason: 'unknown_sheet_visibility_state',
        state: raw,
    });
}

export function hiddenFlagForVisibility(state: SheetVisibilityState): 0 | 1 {
    return state === 'visible' ? 0 : 1;
}

export function isVisibilityState(value: unknown): value is SheetVisibilityState {
    return value === 'visible' || value === 'hidden' || value === 'veryHidden';
}

export function validateVisibilityStateMap(
    map: Readonly<Record<string, SheetVisibilityState>>,
    sheetOrder: readonly string[],
    sheets: Readonly<Record<string, {hidden?: unknown} | undefined>>,
): void {
    let visibleCount = 0;
    for (const sheetId of sheetOrder) {
        const sheet = sheets[sheetId];
        const state = map[sheetId];
        if (state !== undefined) {
            if (!isVisibilityState(state)) {
                throw new ExchangeError('unsupported_content', `Invalid sheet visibility state for ${sheetId}`, {
                    reason: 'unknown_sheet_visibility_state',
                    sheet_id: sheetId,
                });
            }
            const expectedHidden = hiddenFlagForVisibility(state);
            if (sheet?.hidden !== undefined && sheet.hidden !== expectedHidden) {
                throw new ExchangeError(
                    'unsupported_content',
                    `Sheet visibility metadata (${state}) disagrees with engine hidden flag (${String(sheet.hidden)}) for ${sheetId}`,
                    {
                        reason: 'visibility_state_mismatch',
                        sheet_id: sheetId,
                        state,
                    },
                );
            }
            if (state === 'visible') visibleCount++;
        } else if (sheet?.hidden !== 1) {
            visibleCount++;
        }
    }
    if (sheetOrder.length > 0 && visibleCount === 0) {
        throw new ExchangeError('unsupported_content', 'Workbook must have at least one visible sheet', {
            reason: 'no_visible_sheets',
        });
    }
}

export function selectFirstVisibleTabIndex(
    sheetOrder: readonly string[],
    visibility: Readonly<Record<string, SheetVisibilityState>>,
    activeTab?: number,
): number {
    if (
        typeof activeTab === 'number' &&
        Number.isSafeInteger(activeTab) &&
        activeTab >= 0 &&
        activeTab < sheetOrder.length
    ) {
        const id = sheetOrder[activeTab];
        const state = visibility[id] ?? 'visible';
        if (state === 'visible') {
            return activeTab;
        }
    }
    const idx = sheetOrder.findIndex(id => (visibility[id] ?? 'visible') === 'visible');
    if (idx === -1) {
        throw new ExchangeError('unsupported_content', 'Workbook must have at least one visible sheet', {
            reason: 'no_visible_sheets',
        });
    }
    return idx;
}

export function assertDeletingSheetLeavesVisible(
    sheetOrder: readonly string[],
    visibility: Readonly<Record<string, SheetVisibilityState>>,
    deletingSheetId: string,
): void {
    const remaining = sheetOrder.filter(id => id !== deletingSheetId);
    const hasVisible = remaining.some(id => (visibility[id] ?? 'visible') === 'visible');
    if (!hasVisible) {
        throw new ExchangeError('unsupported_content', 'Cannot delete the last visible sheet', {
            reason: 'last_visible_sheet',
            sheet_id: deletingSheetId,
        });
    }
}

export function extractVisibilityResource(
    resources: readonly JsonObject[] | undefined,
): Record<string, SheetVisibilityState> {
    if (!Array.isArray(resources)) return {};
    const entry = resources.find(
        r => r && typeof r === 'object' && r.name === SHEET_VISIBILITY_RESOURCE && typeof r.data === 'string',
    );
    if (!entry || typeof entry.data !== 'string') return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(entry.data);
    } catch {
        throw new ExchangeError('unsupported_content', 'Malformed sheet visibility resource JSON', {
            reason: 'visibility_state_mismatch',
        });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ExchangeError('unsupported_content', 'Sheet visibility resource must be an object map', {
            reason: 'visibility_state_mismatch',
        });
    }
    const result: Record<string, SheetVisibilityState> = {};
    for (const [sheetId, value] of Object.entries(parsed)) {
        if (!isVisibilityState(value)) {
            throw new ExchangeError('unsupported_content', `Invalid sheet visibility state for ${sheetId}`, {
                reason: 'unknown_sheet_visibility_state',
                sheet_id: sheetId,
            });
        }
        result[sheetId] = value;
    }
    return result;
}

export function buildVisibilityResource(
    map: Readonly<Record<string, SheetVisibilityState>>,
): JsonObject {
    const sorted: Record<string, SheetVisibilityState> = {};
    for (const key of Object.keys(map).sort()) {
        sorted[key] = map[key];
    }
    return {
        name: SHEET_VISIBILITY_RESOURCE,
        data: JSON.stringify(sorted),
    };
}

export function mergeVisibilityResource(
    resources: readonly JsonObject[] | undefined,
    map: Readonly<Record<string, SheetVisibilityState>>,
): JsonObject[] {
    const next = Array.isArray(resources)
        ? resources.filter(r => !(r && typeof r === 'object' && r.name === SHEET_VISIBILITY_RESOURCE))
        : [];
    if (Object.values(map).some(state => state !== 'visible')) {
        next.push(buildVisibilityResource(map));
    }
    return next;
}
