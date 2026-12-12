// Instrument the production CLI in its own short-lived child. Its stdin/stdout protocol is unchanged.
import {appendFileSync} from 'node:fs';
import {UniverWorkbookSession} from '../../../packages/runtime/dist/engine/univer.js';

const stats = {engineMs: 0, calculateMs: 0, calculations: 0, opened: 0, disposed: 0};
const Session = UniverWorkbookSession;
const {open} = Session;
const {settle, dispose} = Session.prototype;
Session.open = function (...args) {
    const start = performance.now();
    const session = open.apply(this, args);
    stats.engineMs += performance.now() - start;
    stats.opened++;
    return session;
};
Session.prototype.settle = async function (...args) {
    const start = performance.now();
    await settle.apply(this, args);
    stats.calculateMs += performance.now() - start;
    stats.calculations++;
};
Session.prototype.dispose = function (...args) {
    dispose.apply(this, args);
    stats.disposed++;
};
process.on('exit', code => {
    appendFileSync(process.argv[2], JSON.stringify({
        ...stats, code, runtimePeakBytes: process.resourceUsage().maxRSS * 1024,
    }) + '\n');
});
await import('../../../packages/runtime/dist/cli.js');
