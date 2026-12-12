# Equipment register and acceptance acts

This opt-in PHP recipe belongs in the **host**. It uses a synthetic example
until the owner supplies an anonymized register and the actual act layout.
Keep request numbers, status, assignee, acceptance and template versions in
the application. Store only the join and the receipt in the sample migration.

1. Copy [EquipmentRegister](examples/EquipmentRegister.php) into the app and
   install [the host migration](examples/EquipmentActMigration.php) on the
   Vaulter connection. Use a dedicated private folder for equipment staff.
   A draft includes position and serial as plain text. Restrict its grants,
   search and previews accordingly. Exchange checks source access separately.
2. Import a table called `equipment` with stable row IDs and **text**
   columns `asset_key`, `position`, `serial`. Reconcile by the exact key
   when a new register arrives. Keep leading zeroes. Pin the accepted
   Documents revision and protect it and the resulting draft revision from
   pruning until issuance, including while a worker is offline. The recipe
   indexes the entire key column up to 10,000 rows, then reads two cells.
3. Define `draft-equipment-act` to validate the employee, drive, accepted
   request ID, exact key, pinned register node and revision, sheet, restricted
   destination folder and template version. For `issue-equipment-act`,
   recheck the accepted request, publisher, valid register checkpoint and act
   binding. Resolve all inputs on the server. If policy requires the newest
   import, stop issuance after a replacement until the owner reconciles it.
   Never replace the basis of an existing request in place.
4. Configure Exchange with `WorkbookReleaseSources` and the same HTTPS
   origin. Register it before resolving the release service. Require
   Download on both materials and use the standard source access policy.
   Use one trusted template for each immutable version.

```php
use App\Office\EquipmentRegister;
use Vaulter\EditorPro\Contracts\EmbeddedSourceResolver;
use Vaulter\EditorPro\Exchange\Policies\WorkbookReleaseSources;
use Vaulter\Sheets\Operations\WorkbookReviewSource;

$app->singleton(EmbeddedSourceResolver::class, fn ($app) => new WorkbookReleaseSources(
    $app->make(WorkbookReviewSource::class)->freeze(...), 'https://office.example',
));

$register = new EquipmentRegister($database, 'https://office.example');
$draft = $register->draft(
    $employeeDrive, $accepted->id, $accepted->asset_key, $book, $checkpoint,
    $sheet, $privateFolder, 'pilot-1',
    static fn (array $fields, array $link): array => [
        'type' => 'doc', 'content' => [[
            'type' => 'paragraph', 'attrs' => ['blockId' => 'equipment'],
            'content' => [['type' => 'text', 'text' => 'Position and serial — '], $link],
        ]],
    ],
);
if ($draft['status'] === 'ready') {
    $receipt = $register->issue($publisherDrive, $accepted->id);
}
```

Show the employee all matching row IDs from `conflict` with links to the
pinned register. A missing key requires correction. Neither result creates
an act. The renderer receives only the two allowlisted fields and one
semantic link. Preserve that link so Exchange can reproduce the values.

This example issues DOCX after host acceptance. For a separate formal
review use the Review binding and approved-release flow instead. Run the
publisher outside a transaction. The worker locks just the host request
during bounded conversion and commits its receipt with the Exchange record
on the same Vaulter connection. A failed operation rolls back both records.
After an unknown outcome, repeat `issue` with the original request. A
completed request reads its linked release, even if the same revision has
other exports. Never attach a caller-supplied release ID. To disable the automation block both gates and
retain the historical bindings, releases and source holds.

[EquipmentRegisterTest](../../packages/sheets/tests/Feature/EquipmentRegisterTest.php)
exercises draft creation in Sheets. For real DOCX run that file in Editor
Pro's isolated `office-sheets` profile with the test-only Exchange case,
both runtimes, the matching Sheets packages, and `OFFICE_SHEETS_ROOT`
set to the Sheets checkout. Check ten distinct releases, two retries, a
reordered intake and duplicate keys. Repeat with the approved host layout
and inspect the resulting files before enabling this route.
