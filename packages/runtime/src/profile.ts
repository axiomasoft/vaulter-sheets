/**
 * Production engine: Univer OSS `@univerjs/*@1.5.2` (Apache-2.0), manual Plugin Mode.
 * IronCalc `@ironcalc/nodejs@0.9.1` (MIT OR Apache-2.0) is the calculation cross-check.
 * It does not share a Univer snapshot, so it is not the browser engine.
 * `handsontable` and `hyperformula` stay out of production dependencies.
 */
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
    PROFILE,
    type ProfileRef,
} from './portable/profile.ts';

export {
    BANNED_PRODUCTION_PACKAGES,
    CONDITIONAL_FORMATTING_RESOURCE,
    DEFAULT_LIMITS,
    PROFILE,
    PROFILE_MANIFEST,
    PROFILE_RESOURCES,
    PROFILE_SCHEMA_VERSION,
    RUNTIME_PROCESS,
    SHEET_VISIBILITY_RESOURCE,
    SUPPORTED_COMMANDS,
    WIRE_PROFILE,
    assertCommandAllowed,
    assertProductionDependencies,
    assertProfileMatches,
    gateCommand,
    isBannedProductionPackage,
    type GateDecision,
    type GateReason,
    type ProfilePlugin,
    type ProfileRef,
    type SupportedCommand,
    type WireProfileRef,
} from './portable/profile.ts';

function installedVersion(name: string): string {
    const require = createRequire(import.meta.url);
    let directory = dirname(require.resolve(name));
    for (;;) {
        const candidate = join(directory, 'package.json');
        if (existsSync(candidate)) {
            const manifest = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: string; version?: string };
            if (manifest.name === name && typeof manifest.version === 'string') return manifest.version;
        }
        const parent = dirname(directory);
        if (parent === directory) throw new Error(`package.json of ${name} not found`);
        directory = parent;
    }
}

/** Readiness check: installed packages match the pinned profile. Used once the runtime installs them. */
export function assertInstalledProfile(profile: ProfileRef = PROFILE): void {
    const at = profile.engine.lastIndexOf('@');
    const engineName = profile.engine.slice(0, at);
    const engineVersion = profile.engine.slice(at + 1);
    for (const { name, version } of [{ name: engineName, version: engineVersion }, ...profile.plugins]) {
        const actual = installedVersion(name);
        if (actual !== version) throw new Error(`profile ${profile.id} pins ${name}@${version}, installed ${actual}`);
    }
}
