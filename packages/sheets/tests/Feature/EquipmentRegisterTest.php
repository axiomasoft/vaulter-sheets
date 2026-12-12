<?php

declare(strict_types=1);

use App\Office\EquipmentRegister;
use Illuminate\Auth\Access\AuthorizationException;
use Illuminate\Foundation\Testing\DatabaseMigrations;
use Illuminate\Support\Facades\Gate;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\Facades\Documents;
use Vaulter\Drive\Access\Roles\RoleRegistry;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\Drive\Vaulter;
use Vaulter\EditorPro\Contracts\EmbeddedSourceResolver;
use Vaulter\EditorPro\Exchange\Data\CreateReleaseInput;
use Vaulter\EditorPro\Exchange\ExchangeManager;
use Vaulter\EditorPro\Exchange\Policies\WorkbookReleaseSources;
use Vaulter\EditorPro\Exchange\Tests\TestCase as ExchangeCase;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Operations\WorkbookReviewSource;
use Vaulter\Sheets\Tests\TestCase;

// Also runnable as a standalone file in Editor Pro's optional office-sheets profile.
$exchange = class_exists(ExchangeCase::class);
uses($exchange ? ExchangeCase::class : TestCase::class, DatabaseMigrations::class);
$examples = ($exchange ? getenv('OFFICE_SHEETS_ROOT') : dirname(__DIR__, 4)).'/docs/guides/examples';
require_once $examples.'/EquipmentRegister.php';

beforeEach(function () use ($examples, $exchange): void {
    (require $examples.'/EquipmentActMigration.php')->up();
    if (!$exchange && config('vaulter-sheets.runtime_command') === ['vaulter-sheets-runtime']) {
        config(['vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts']]);
    }
    $storage = AccessTestHelpers::storage();
    AccessTestHelpers::grant($storage->rootNode, RoleRegistry::OWNER, subjectId: 1);
    $this->user = AccessTestHelpers::user(1);
    $this->actingAs($this->user);
    $this->drive = app(Vaulter::class)->drive($storage)->actingAs($this->user);
    $this->docs = Documents::in($this->drive);
    $this->database = app(VaulterDatabase::class);
    $this->register = new EquipmentRegister($this->database, 'https://office.example');
    Gate::define('draft-equipment-act', fn ($user): bool => $user === $this->user);
    Gate::define('issue-equipment-act', fn ($user): bool => $user === $this->user);
    if ($exchange) {
        app()->instance(EmbeddedSourceResolver::class, new WorkbookReleaseSources(
            app(WorkbookReviewSource::class)->freeze(...), 'https://office.example',
        ));
    }
    $this->seed = function (array $order, bool $duplicate = false): array {
        $book = WorkbookCodec::blank()->toArray();
        $sheet = $book['native']['sheetOrder'][0];
        $columns = ['asset_key', 'position', 'serial', 'private_notes'];
        $cells = [$columns];
        $table = ['table_id' => 'equipment', 'sheet_id' => $sheet, 'header_row' => 1];
        foreach ($columns as $i => $column) {
            $table['columns'][] = ['column_id' => $column, 'column' => $i + 1];
        }
        foreach ($order as $i => $number) {
            $cells[] = [sprintf('%04d', $duplicate && $number === 2 ? 1 : $number), "Pump $number", "SN-$number", 'private'];
            $table['rows'][] = ['row_id' => 'unit-'.$number, 'row' => $i + 2];
        }
        $book['tables'] = [$table];
        $book['native']['sheets'][$sheet]['cellData'] = array_map(static fn (array $row): array => array_map(static fn (string $text): array => ['v' => $text, 't' => 1], $row), $cells);
        $node = $this->docs->create('Equipment '.bin2hex(random_bytes(4)), 'vaulter/spreadsheet', $book);

        return [$node->id, $this->docs->snapshot($node, 'Accepted register')->id, $sheet];
    };
    $this->draft = function (array $source, int $number, ?string $key = null): array {
        [$book, $checkpoint, $sheet] = $source;

        return $this->register->draft(
            $this->drive, 'request-'.$number, $key ?? sprintf('%04d', $number), $book, $checkpoint,
            $sheet, $this->drive->root()->id, 'pilot-1',
            static function (array $values, array $link) use ($number): array {
                expect($values)->toBe(['position' => "Pump $number", 'serial' => "SN-$number"]);

                return ['type' => 'doc', 'content' => [[
                    'type' => 'paragraph', 'attrs' => ['blockId' => 'equipment'], 'content' => [$link],
                ]]];
            },
        );
    };
});

it('binds ten acts exactly once and preserves the pinned row after a reordered intake', function () use ($exchange): void {
    $source = ($this->seed)(range(1, 10));
    $drafts = $issued = [];
    foreach ([...range(1, 10), 2, 7] as $i) {
        $act = ($this->draft)($source, $i);
        expect($act)->toMatchArray(['status' => 'ready', 'row_id' => 'unit-'.$i]);
        $drafts[$i] ??= $act;
        expect($act)->toBe($drafts[$i]);
        $saved = $this->docs->content($act['node'], $act['revision'])->content->toArray();
        expect($saved['content'][0]['content'][0]['text'])->toBe("Pump $i | SN-$i");
        if ($exchange) {
            $release = $this->register->issue($this->drive, 'request-'.$i);
            $issued[$i] ??= $release->id;
            expect($release->id)->toBe($issued[$i])
                ->and($release->sources[0]->displayText)->toBe("Pump $i | SN-$i");
        }
    }
    $next = ($this->seed)(range(10, 1));
    expect(fn () => ($this->draft)($next, 2))->toThrow(LogicException::class, 'different basis');
    expect(($this->draft)($source, 2))->toBe($drafts[2]);
    $rows = $this->database->connection()->table('equipment_acts');
    expect($rows->count())->toBe(10)->and(array_unique(array_column($drafts, 'node')))->toHaveCount(10);
    if ($exchange) {
        expect(array_unique($issued))->toHaveCount(10)->and($rows->whereNotNull('release_id')->count())->toBe(10);
        $download = app(ExchangeManager::class)->releases($this->drive)->download($drafts[2]['node'], $issued[2]);
        try {
            expect(hash('sha256', stream_get_contents($download->stream)))->toBe($download->sha256);
        } finally {
            fclose($download->stream);
        }
    }
    Gate::define('draft-equipment-act', static fn (): false => false);
    expect(fn () => ($this->draft)($source, 2))->toThrow(AuthorizationException::class);
})->group('office-sheets');

it('returns both conflicting identities and never treats leading zeroes as optional', function (): void {
    $source = ($this->seed)([2, 1], true);
    expect(($this->draft)($source, 1))->toBe(['status' => 'conflict', 'rows' => ['unit-2', 'unit-1']])
        ->and(($this->draft)($source, 1, '1'))->toBe(['status' => 'missing', 'rows' => []])
        ->and($this->database->connection()->table('equipment_acts')->count())->toBe(0);
})->group('office-sheets');

if ($exchange) {
    it('rolls back a late refusal and never adopts another export of the same draft', function (): void {
        $act = ($this->draft)(($this->seed)([1]), 1);
        $releases = app(ExchangeManager::class)->releases($this->drive);
        $other = $releases->create(
            $act['node'], $act['revision'], new CreateReleaseInput(title: 'Independent export'),
        );
        $checks = 0;
        Gate::define('issue-equipment-act', static function () use (&$checks): bool {
            return ++$checks === 1;
        });
        expect(fn () => $this->register->issue($this->drive, 'request-1'))->toThrow(AuthorizationException::class)
            ->and($checks)->toBe(2)
            ->and($releases->list($act['node']))->toHaveCount(1)
            ->and($this->database->connection()->table('equipment_acts')->value('release_id'))->toBeNull();

        Gate::define('issue-equipment-act', fn ($user): bool => $user === $this->user);
        $actual = $this->register->issue($this->drive, 'request-1');
        expect($actual->id)->not->toBe($other->id)
            ->and($this->register->issue($this->drive, 'request-1')->id)->toBe($actual->id)
            ->and($releases->list($act['node']))->toHaveCount(2);
    })->group('office-sheets');
}
