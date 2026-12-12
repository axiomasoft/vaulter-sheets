# Following a workbook edit

In the sample workbook, changing `Detail!C3` from 5 to 7 increases `Detail!D3` from 15 to 21 and `Summary!B2` from 35 to 41. The browser probe checks the displayed values and the row-shift formulas. [Browser probe](../bench/probes/sheets-browser/README.md)

1. Open the workbook by Drive node ID. PHP checks access, document type, schema version and write mode. It reads the current inline snapshot or its pinned Media blob and returns the workbook, profile, head marker and ETag.
2. Send a `set_number` command with the observed content, command ID, expected generation, policy and ETag. The runtime receives the snapshot and base digest and evaluates formulas outside the owner's database transaction.
3. PHP verifies the candidate digest and calculation result. Under a lock, it rechecks permissions, lease and head and atomically commits the payload and receipt. A conflicting write using a stale ETag follows the chosen policy.
4. If the HTTP response is lost, query `GET /workbooks/{node}/commands/{command}` or retry the original request. With continued access and a live replay window, the recorded receipt gives the original generation and position even if later work has moved the head. A different request under the same ID conflicts.
5. Insert a row before the data row, save and reopen. The native workbook updates the addresses and formulas. Stable table row IDs continue to identify the intended members across supported structural edits. A restore advances generation, invalidating reads and pending work tied to the former generation.

Journal-mode clients submit edits through the room owner and recover from the confirmed journal head. The CLI and HTTP calculation runtimes require no database credentials. [Calculation wire](runtime-wire-v1.md) · [Storage](database.md) · [Package architecture](concepts/architecture.md)

## Realtime edits across structural changes

Use the `univer-sheets/1` room and WebSocket subprotocol `univer-sheets.v1`.
Send one-based coordinates and the original ETag. Retry a lost response with
the same intent, ID and ETag, or read `GET .../commands/{command_id}` during
the configured replay period. The receipt acknowledges its original version.
It never moves the current room position backwards.

For an edit covering an inclusive interval `[start, end]`, the owner applies
each committed operation in journal order, independently on each axis of
the same sheet. A cell has `start = end`. The table also applies to a rectangular
paste or format change.

| Prior operation at p, length n | When | Result |
| --- | --- | --- |
| Insert row or column | p ≤ start | Shift both ends by +n |
| Insert row or column | start < p ≤ end | Conflict |
| Delete row or column | p + n ≤ start | Shift both ends by −n |
| Delete row or column | p ≤ end and p + n > start | Conflict |
| Either | p > end | Keep coordinates |

Formula edits require review across axis changes, including changes to another
sheet. Sorts, replaced sheets, different generations, missing or contradictory
records, and gaps over 64 operations require fresh review. The mounted editor
keeps a local copy of a conflicting input when available. Copy it, reload the
room, inspect the target and enter a fresh change. Disconnects retain pending
IDs and never switch the editor to snapshot writes.

## Current and approved values

The Vue selection supplies the sheet, table, row and column IDs. Keep this
selector in an ordinary link mark. An optional Documents revision pins the
link to a workbook checkpoint. Existing links without a sheet ID still
resolve by table. New semantic links include the sheet and cannot silently
switch to a table on another sheet.

```ts
const total = {
  kind: 'semantic' as const, nodeId, sheetId: 'summary', tableId: 'budget',
  rowIds: ['total'], columnIds: ['amount'],
}
editor.commands.insertWorkbookReference(total, 'Working total')
editor.commands.insertWorkbookReference({...total, revisionId}, 'Reviewed total')
```

Configure `WorkbookReference` with `createWorkbookRangeReader()` and an
`onOpenReference(target, focus)` callback. The callback receives the live
or pinned target and current A1 address only after another successful
read. The host opens the matching revision and checks access again. Send
`vaulter-sheets:reference-access-changed` on permission changes with just
`{nodeId}` in the event detail. The preview clears immediately for live and
pinned links. Never persist preview values in the link label or event.

Bind Review on the server under the acting subject. The following example
uses Editor Pro's optional Review package and its named constructor arguments.

```php
$frozen = $drive->extension(\Vaulter\Sheets\Operations\DriveWorkbookReviewSource::class)->freeze(
    $nodeId, $revisionId, 'summary', 'budget', ['total'], ['amount'],
);
$source = new \Vaulter\EditorPro\Review\Data\ApprovalSourceInput(...$frozen);
```

`freeze` requires View and Download, an exact sheet and revision, and a
calculated result. Retain the checkpoint with the assignment or release.
Use `WorkbookSemanticReferenceReader::snapshotReference` to recheck the
revision, selector, calculated position and `value_digest` on every release.
The latter hashes the canonical selector and ordered cells including display
text, number format and calculation error. It excludes coordinates. Keep the
original `digest` for existing consumers. An unavailable source, a changed
sheet, a missing member or a calculation error must stop approval. Existing
physical A1 links continue to refer to their original coordinates.
