/**
 * Portable formula dependency graph, cycle detection, opaque/volatile detection,
 * and minimal expression evaluator for MG04 workbook merge.
 * Zero Node.js built-ins allowed.
 */
import type {CellValue} from './axes.ts';
import {parseCellAddress} from './axes.ts';

const OPAQUE_OR_VOLATILE_FUNCTIONS = new Set([
    'INDIRECT',
    'OFFSET',
    'RAND',
    'RANDBETWEEN',
    'NOW',
    'TODAY',
]);

/**
 * Returns true if the formula calls an opaque or volatile function
 * whose dependencies cannot be statically proven.
 */
export function hasOpaqueOrVolatileFunction(formula: string): boolean {
    const fnPattern = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
    let match: RegExpExecArray | null;
    while ((match = fnPattern.exec(formula)) !== null) {
        if (OPAQUE_OR_VOLATILE_FUNCTIONS.has(match[1].toUpperCase())) {
            return true;
        }
    }
    return false;
}

/**
 * Extracts direct cell references from a formula, resolved against `ownerSheet`.
 */
export function extractReferences(formula: string, ownerSheet: string): string[] {
    const refs = new Set<string>();
    const refPattern = /(?:([A-Za-z0-9_]+)!)?\$?([A-Za-z]+)\$?(\d+)/g;
    let match: RegExpExecArray | null;
    while ((match = refPattern.exec(formula)) !== null) {
        // Ignore function names followed immediately by '('
        const after = formula[match.index + match[0].length];
        if (after === '(') continue;
        const sheet = match[1] ?? ownerSheet;
        const col = match[2].toUpperCase();
        const row = Number(match[3]);
        refs.add(`${sheet}!${col}${row}`);
    }
    return [...refs].sort();
}

export interface DependencyGraph {
    /** formula cell -> direct referenced cells */
    reads: Map<string, string[]>;
    /** referenced cell -> dependent formula cells */
    dependents: Map<string, string[]>;
}

export function buildDependencyGraph(cells: Record<string, CellValue>): DependencyGraph {
    const reads = new Map<string, string[]>();
    const dependents = new Map<string, string[]>();
    for (const [addr, content] of Object.entries(cells)) {
        if (!content || typeof content !== 'object' || !('formula' in content)) continue;
        const parsed = parseCellAddress(addr);
        if (!parsed) continue;
        const directRefs = extractReferences(content.formula, parsed.sheet);
        reads.set(addr, directRefs);
        for (const ref of directRefs) {
            let list = dependents.get(ref);
            if (!list) {
                list = [];
                dependents.set(ref, list);
            }
            list.push(addr);
        }
    }
    for (const list of dependents.values()) {
        list.sort();
    }
    return {reads, dependents};
}

/**
 * Finds the shortest dependency path from `formulaAddr` to any address in `targets`.
 * Returns the path excluding `formulaAddr` itself (e.g. `["E!D2", "E!B2"]` or `["E!C2"]`).
 */
export function findReadPath(
    graph: DependencyGraph,
    formulaAddr: string,
    targets: Set<string>,
): string[] | null {
    const queue: Array<{node: string; path: string[]}> = [];
    const visited = new Set<string>([formulaAddr]);
    for (const next of graph.reads.get(formulaAddr) ?? []) {
        if (targets.has(next)) return [next];
        if (!visited.has(next)) {
            visited.add(next);
            queue.push({node: next, path: [next]});
        }
    }
    while (queue.length > 0) {
        const current = queue.shift()!;
        for (const next of graph.reads.get(current.node) ?? []) {
            const nextPath = [...current.path, next];
            if (targets.has(next)) return nextPath;
            if (!visited.has(next)) {
                visited.add(next);
                queue.push({node: next, path: nextPath});
            }
        }
    }
    return null;
}

/**
 * Detects cycles in the dependency graph and returns the lexicographically minimal
 * node of each cycle found (sorted).
 */
export function detectCycles(graph: DependencyGraph): string[] {
    const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
    const stack: string[] = [];
    const cycleRoots = new Set<string>();

    const dfs = (node: string): void => {
        state.set(node, 1);
        stack.push(node);
        for (const next of graph.reads.get(node) ?? []) {
            const nextState = state.get(next) ?? 0;
            if (nextState === 1) {
                const startIdx = stack.indexOf(next);
                if (startIdx >= 0) {
                    const members = stack.slice(startIdx).sort();
                    cycleRoots.add(members[0]);
                }
            } else if (nextState === 0 && graph.reads.has(next)) {
                dfs(next);
            }
        }
        stack.pop();
        state.set(node, 2);
    };

    for (const node of [...graph.reads.keys()].sort()) {
        if ((state.get(node) ?? 0) === 0) {
            dfs(node);
        }
    }
    return [...cycleRoots].sort();
}

/**
 * Minimal recursive descent evaluator for arithmetic formulas (`+`, `-`, `*`, `/`, parens, cell refs).
 * Used by the portable merge planner to verify recalculated results without mutating inputs.
 */
export function evaluateCells(cells: Record<string, CellValue>): Record<string, CellValue> {
    const results: Record<string, CellValue> = {};
    const memo = new Map<string, number | null>();
    const active = new Set<string>();

    const evalAddr = (addr: string): number | null => {
        if (memo.has(addr)) return memo.get(addr)!;
        if (active.has(addr)) return null;
        const content = cells[addr];
        if (content === undefined || content === null) {
            memo.set(addr, 0);
            return 0;
        }
        if ('number' in content) {
            memo.set(addr, content.number);
            return content.number;
        }
        if ('formula' in content) {
            const parsed = parseCellAddress(addr);
            if (!parsed) return null;
            if (hasOpaqueOrVolatileFunction(content.formula)) return null;
            active.add(addr);
            const value = evalExpression(content.formula.replace(/^=/, ''), parsed.sheet);
            active.delete(addr);
            memo.set(addr, value);
            if (value !== null) {
                results[addr] = {number: value};
            }
            return value;
        }
        return null;
    };

    const evalExpression = (expr: string, ownerSheet: string): number | null => {
        let pos = 0;
        const skipWs = (): void => {
            while (pos < expr.length && /\s/.test(expr[pos])) pos++;
        };
        const parseAddSub = (): number | null => {
            let left = parseMulDiv();
            if (left === null) return null;
            for (;;) {
                skipWs();
                const ch = expr[pos];
                if (ch !== '+' && ch !== '-') break;
                pos++;
                const right = parseMulDiv();
                if (right === null) return null;
                left = ch === '+' ? left + right : left - right;
            }
            return left;
        };
        const parseMulDiv = (): number | null => {
            let left = parsePrimary();
            if (left === null) return null;
            for (;;) {
                skipWs();
                const ch = expr[pos];
                if (ch !== '*' && ch !== '/') break;
                pos++;
                const right = parsePrimary();
                if (right === null) return null;
                if (ch === '/' && right === 0) return null;
                left = ch === '*' ? left * right : left / right;
            }
            return left;
        };
        const parsePrimary = (): number | null => {
            skipWs();
            if (expr[pos] === '(') {
                pos++;
                const val = parseAddSub();
                skipWs();
                if (expr[pos] !== ')') return null;
                pos++;
                return val;
            }
            if (expr[pos] === '-') {
                pos++;
                const val = parsePrimary();
                return val === null ? null : -val;
            }
            const numMatch = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(expr.slice(pos));
            if (numMatch) {
                pos += numMatch[0].length;
                return Number(numMatch[0]);
            }
            const refMatch = /^(?:([A-Za-z0-9_]+)!)?\$?([A-Za-z]+)\$?(\d+)/.exec(expr.slice(pos));
            if (refMatch) {
                pos += refMatch[0].length;
                const sheet = refMatch[1] ?? ownerSheet;
                const addr = `${sheet}!${refMatch[2].toUpperCase()}${Number(refMatch[3])}`;
                return evalAddr(addr);
            }
            return null;
        };

        const out = parseAddSub();
        skipWs();
        return pos === expr.length ? out : null;
    };

    for (const addr of Object.keys(cells).sort()) {
        const content = cells[addr];
        if (content && typeof content === 'object' && 'formula' in content) {
            evalAddr(addr);
        }
    }
    return results;
}
