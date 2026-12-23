export type PrintOrder = 'down-then-across' | 'across-then-down';

export interface PrintArea {
    startRow: number;
    endRow: number;
    startCol: number;
    endCol: number;
}

export interface MergedCellSpan {
    startRow: number;
    endRow: number;
    startCol: number;
    endCol: number;
}

export interface PrintPlanInput {
    marker: string;
    fontSetId: string;
    pageWidthPt: number;
    pageHeightPt: number;
    marginTopPt?: number;
    marginBottomPt?: number;
    marginLeftPt?: number;
    marginRightPt?: number;
    rowHeightsPt: readonly number[];
    colWidthsPt: readonly number[];
    hiddenRows?: readonly number[];
    hiddenCols?: readonly number[];
    repeatHeaderRows?: number;
    manualRowBreaks?: readonly number[];
    manualColBreaks?: readonly number[];
    printArea?: PrintArea;
    mergedCells?: readonly MergedCellSpan[];
    order?: PrintOrder;
}

export interface PlannedPage {
    pageNumber: number;
    rowSlice: { start: number; end: number };
    colSlice: { start: number; end: number };
    headerRows: number[];
    widthPt: number;
    heightPt: number;
    fontSetId: string;
    marker: string;
}

export type PrintPlanResult =
    | {
          ok: true;
          unit: 'pt';
          fontSetId: string;
          marker: string;
          order: PrintOrder;
          pages: PlannedPage[];
          warnings: string[];
      }
    | {
          ok: false;
          unit: 'pt';
          fontSetId: string;
          marker: string;
          error: 'HEADER_EXCEEDS_PAGE' | 'INVALID_PAGE_SIZE' | 'EMPTY_PRINT_AREA';
          message: string;
      };

export function planPrintPages(input: PrintPlanInput): PrintPlanResult {
    const order: PrintOrder = input.order ?? 'down-then-across';
    const marginTop = input.marginTopPt ?? 0;
    const marginBottom = input.marginBottomPt ?? 0;
    const marginLeft = input.marginLeftPt ?? 0;
    const marginRight = input.marginRightPt ?? 0;

    const usableWidth = input.pageWidthPt - marginLeft - marginRight;
    const usableHeight = input.pageHeightPt - marginTop - marginBottom;

    if (usableWidth <= 0 || usableHeight <= 0) {
        return {
            ok: false,
            unit: 'pt',
            fontSetId: input.fontSetId,
            marker: input.marker,
            error: 'INVALID_PAGE_SIZE',
            message: `Usable page size must be positive (got ${usableWidth}x${usableHeight} pt)`,
        };
    }

    const hiddenRowSet = new Set(input.hiddenRows ?? []);
    const hiddenColSet = new Set(input.hiddenCols ?? []);
    const manualRowBreakSet = new Set(input.manualRowBreaks ?? []);
    const manualColBreakSet = new Set(input.manualColBreaks ?? []);

    const startRow = input.printArea?.startRow ?? 0;
    const endRow = input.printArea?.endRow ?? input.rowHeightsPt.length - 1;
    const startCol = input.printArea?.startCol ?? 0;
    const endCol = input.printArea?.endCol ?? input.colWidthsPt.length - 1;

    if (endRow < startRow || endCol < startCol) {
        return {
            ok: false,
            unit: 'pt',
            fontSetId: input.fontSetId,
            marker: input.marker,
            error: 'EMPTY_PRINT_AREA',
            message: 'Print area contains no rows or columns',
        };
    }

    const headerRowCount = Math.max(0, input.repeatHeaderRows ?? 0);
    const headerRows: number[] = [];
    let headerHeightPt = 0;

    for (let r = startRow; r < Math.min(startRow + headerRowCount, endRow + 1); r += 1) {
        if (!hiddenRowSet.has(r)) {
            headerRows.push(r);
            headerHeightPt += input.rowHeightsPt[r] ?? 0;
        }
    }

    const bodyAvailableHeight = usableHeight - headerHeightPt;
    if (bodyAvailableHeight <= 0) {
        return {
            ok: false,
            unit: 'pt',
            fontSetId: input.fontSetId,
            marker: input.marker,
            error: 'HEADER_EXCEEDS_PAGE',
            message: `Repeating header height (${headerHeightPt} pt) exceeds or equals usable page height (${usableHeight} pt)`,
        };
    }

    // Partition rows into vertical bands respecting bodyAvailableHeight and manual breaks.
    const bodyStartRow = startRow + headerRowCount;
    const rowBands: Array<{ start: number; end: number; heightPt: number }> = [];
    let bandStart = bodyStartRow;
    let bandHeight = 0;
    const warnings: string[] = [];

    for (let r = bodyStartRow; r <= endRow; r += 1) {
        if (hiddenRowSet.has(r)) {
            continue;
        }
        const rowH = input.rowHeightsPt[r] ?? 0;
        const hitsBreak = manualRowBreakSet.has(r) && bandHeight > 0;
        const overflows = bandHeight > 0 && bandHeight + rowH > bodyAvailableHeight;

        if (hitsBreak || overflows) {
            rowBands.push({ start: bandStart, end: r - 1, heightPt: bandHeight });
            bandStart = r;
            bandHeight = 0;
        }
        bandHeight += rowH;
    }

    if (bodyStartRow <= endRow && (bandHeight > 0 || rowBands.length === 0)) {
        rowBands.push({ start: bandStart, end: endRow, heightPt: bandHeight });
    } else if (rowBands.length === 0) {
        // Header-only print area
        rowBands.push({ start: startRow, end: endRow, heightPt: 0 });
    }

    // Check merged cell splits across page boundaries.
    if (input.mergedCells && input.mergedCells.length > 0) {
        for (const span of input.mergedCells) {
            const firstBand = rowBands.findIndex(
                (b) => span.startRow >= b.start && span.startRow <= b.end,
            );
            const lastBand = rowBands.findIndex(
                (b) => span.endRow >= b.start && span.endRow <= b.end,
            );
            if (firstBand !== -1 && lastBand !== -1 && firstBand !== lastBand) {
                warnings.push(
                    `Merged cell (${span.startRow}:${span.endRow}) spans across page bands ${firstBand + 1} and ${lastBand + 1}`,
                );
            }
        }
    }

    // Partition columns into horizontal bands respecting usableWidth and manual breaks.
    const colBands: Array<{ start: number; end: number; widthPt: number }> = [];
    let colStart = startCol;
    let colWidth = 0;

    for (let c = startCol; c <= endCol; c += 1) {
        if (hiddenColSet.has(c)) {
            continue;
        }
        const cw = input.colWidthsPt[c] ?? 0;
        const hitsBreak = manualColBreakSet.has(c) && colWidth > 0;
        const overflows = colWidth > 0 && colWidth + cw > usableWidth;

        if (hitsBreak || overflows) {
            colBands.push({ start: colStart, end: c - 1, widthPt: colWidth });
            colStart = c;
            colWidth = 0;
        }
        colWidth += cw;
    }

    if (colWidth > 0 || colBands.length === 0) {
        colBands.push({ start: colStart, end: endCol, widthPt: colWidth });
    }

    const pages: PlannedPage[] = [];
    let pageNumber = 1;

    if (order === 'down-then-across') {
        for (const cb of colBands) {
            for (const rb of rowBands) {
                pages.push({
                    pageNumber,
                    rowSlice: { start: rb.start, end: rb.end },
                    colSlice: { start: cb.start, end: cb.end },
                    headerRows: [...headerRows],
                    widthPt: cb.widthPt,
                    heightPt: headerHeightPt + rb.heightPt,
                    fontSetId: input.fontSetId,
                    marker: input.marker,
                });
                pageNumber += 1;
            }
        }
    } else {
        for (const rb of rowBands) {
            for (const cb of colBands) {
                pages.push({
                    pageNumber,
                    rowSlice: { start: rb.start, end: rb.end },
                    colSlice: { start: cb.start, end: cb.end },
                    headerRows: [...headerRows],
                    widthPt: cb.widthPt,
                    heightPt: headerHeightPt + rb.heightPt,
                    fontSetId: input.fontSetId,
                    marker: input.marker,
                });
                pageNumber += 1;
            }
        }
    }

    return {
        ok: true,
        unit: 'pt',
        fontSetId: input.fontSetId,
        marker: input.marker,
        order,
        pages,
        warnings,
    };
}

export class PrintRevisionGuard {
    private readonly pinnedMarker: string;
    private cancelled = false;

    constructor(pinnedMarker: string) {
        this.pinnedMarker = pinnedMarker;
    }

    get marker(): string {
        return this.pinnedMarker;
    }

    get isCancelled(): boolean {
        return this.cancelled;
    }

    assertMarker(currentMarker: string): void {
        if (this.cancelled) {
            throw new Error('Print job was cancelled due to revision change');
        }
        if (currentMarker !== this.pinnedMarker) {
            this.cancelled = true;
            throw new Error(
                `Print revision mismatch: pinned ${this.pinnedMarker}, current ${currentMarker}`,
            );
        }
    }
}
