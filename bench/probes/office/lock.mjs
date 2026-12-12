import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';

// Separate sample. Hold one row until PG confirms its actual waiter, then delay release.
// Polling is entirely inside this disposable cluster. A statement timeout bounds a missing writer.
export async function underContention(node, write) {
    assert.match(node, /^[0-9]+$/);
    const child = spawn('docker', [
        'exec', '-i', process.env.SHEETS_BENCH_CONTAINER, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
        '-U', process.env.DB_USERNAME, '-d', process.env.DB_DATABASE,
    ], {stdio: ['pipe', 'pipe', 'inherit']});
    const exited = once(child, 'close');
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    child.stdin.end(`
        SET statement_timeout = '10s';
        BEGIN;
        SELECT 'held' FROM v_documents WHERE node_id=${node} FOR UPDATE;
        CREATE TEMP TABLE waiting AS SELECT 0.0::float AS ms;
        DO $probe$
        DECLARE started timestamptz;
        BEGIN
            LOOP
                SELECT min(waitstart) INTO started FROM pg_locks
                    WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid));
                EXIT WHEN started IS NOT NULL;
                PERFORM pg_sleep(0.005);
            END LOOP;
            PERFORM pg_sleep(0.125);
            UPDATE waiting SET ms = EXTRACT(epoch FROM clock_timestamp() - started) * 1000;
        END;
        $probe$;
        COMMIT;
        SELECT ms FROM waiting;
    `);
    assert.equal((await lines.next()).value, 'held', 'Failed to hold fixture row');
    const sample = await write();
    const waitingMs = Number((await lines.next()).value);
    assert.equal((await exited)[0], 0);
    assert.ok(waitingMs >= 125, 'No PostgreSQL lock wait observed');
    return {...sample, pgWaitLowerBoundMs: waitingMs};
}
