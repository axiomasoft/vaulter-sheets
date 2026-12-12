<?php

declare(strict_types=1);

namespace App\Office;

use Closure;
use Illuminate\Database\Connection;
use Illuminate\Support\Facades\Gate;
use LogicException;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\Facades\Documents;
use Vaulter\Drive\Contracts\DriveHandle;
use Vaulter\Drive\Enums\Access\Ability;
use Vaulter\EditorPro\Contracts\EmbeddedSourceResolver;
use Vaulter\EditorPro\Exchange\Data\CreateReleaseInput;
use Vaulter\EditorPro\Exchange\Data\DocumentReleaseData;
use Vaulter\EditorPro\Exchange\ExchangeManager;
use Vaulter\EditorPro\Exchange\Policies\WorkbookReleaseSources;
use Vaulter\Sheets\Operations\DriveWorkbookReviewSource;

/** Host recipe. Keys, request state and assignments are controlled by the application. */
final readonly class EquipmentRegister
{
    private const array FIELDS = ['position', 'serial'];

    public function __construct(private VaulterDatabase $database, private string $origin)
    {
        if (!preg_match('~^https://[a-zA-Z0-9.-]+(?::[0-9]+)?$~D', $origin)) {
            throw new LogicException('Configure the same HTTPS origin as Exchange.');
        }
    }

    /**
     * The server supplies the accepted request, immutable source and versioned template.
     *
     * @param  Closure(array{position: string, serial: string}, array<string, mixed>): array<string, mixed>                                   $render
     * @return array{status: 'conflict'|'missing', rows: list<string>}|array{status: 'ready', node: string, revision: string, row_id: string}
     */
    public function draft(
        DriveHandle $drive,
        string $request,
        string $businessKey,
        string $book,
        string $checkpoint,
        string $sheet,
        string $folder,
        string $template,
        Closure $render,
    ): array {
        if (trim($request) === '' || trim($businessKey) === '' || trim($template) === '' || strlen($template) > 64
            || array_any([$book, $checkpoint, $sheet], static fn (string $id): bool => !preg_match('/^[A-Za-z0-9_-]{1,255}$/D', $id))) {
            throw new LogicException('Invalid equipment selection.');
        }
        $driveId = $drive->snapshot()->id;
        $arguments = [$driveId, $request, $businessKey, $book, $checkpoint, $sheet, $folder, $template];
        $actor = $drive->actor()->authorizable() ?? throw new LogicException('Expected an employee.');
        $gate = Gate::forUser($actor);
        $gate->authorize('draft-equipment-act', $arguments);
        $this->requireDownload($drive, $book);
        $revision = Documents::in($drive)->content($book, $checkpoint);
        if ($revision->nodeId !== $book || $revision->type !== 'vaulter/spreadsheet'
            || $revision->revision?->id !== $checkpoint || !$revision->typeAvailable) {
            throw new LogicException('Register revision unavailable.');
        }

        // Both inline and Media-backed checkpoints carry table bindings. Never take a client-supplied subset.
        $tables = array_filter($revision->content->toArray()['tables'] ?? [], static fn (array $table): bool => $table['table_id'] === 'equipment' && $table['sheet_id'] === $sheet);
        $table = count($tables) === 1 ? reset($tables) : null;
        $rows = array_column($table['rows'] ?? [], 'row_id');
        if (!$table || count($rows) !== count($table['rows']) || count($rows) > 10_000
            || count(array_unique($rows)) !== count($rows)) {
            throw new LogicException('Expected a complete equipment table with at most 10,000 rows.');
        }
        if ($rows === []) {
            return ['status' => 'missing', 'rows' => []];
        }
        $reader = $drive->extension(DriveWorkbookReviewSource::class);
        $keys = $reader->freeze($book, $checkpoint, $sheet, 'equipment', $rows, ['asset_key']);
        $matches = [];
        foreach ($keys['resolvedValue']['cells'] as $i => $cell) {
            if ($cell['row_id'] !== $rows[$i] || $cell['column_id'] !== 'asset_key') {
                throw new LogicException('Incomplete register index.');
            }
            if ($this->text($cell) === $businessKey) {
                $matches[] = $cell['row_id'];
            }
        }
        if (count($matches) !== 1) {
            return ['status' => $matches === [] ? 'missing' : 'conflict', 'rows' => $matches];
        }
        $row = $matches[0];
        if (!preg_match('/^[^,\x00-\x1f]{1,255}$/uD', $row)) {
            throw new LogicException('This row cannot be embedded as a semantic link.');
        }
        $source = $reader->freeze($book, $checkpoint, $sheet, 'equipment', [$row], self::FIELDS);
        $values = [];
        foreach ($source['resolvedValue']['cells'] as $i => $cell) {
            if ($cell['row_id'] !== $row || $cell['column_id'] !== self::FIELDS[$i]) {
                throw new LogicException('Unexpected equipment field.');
            }
            $values[self::FIELDS[$i]] = $this->text($cell);
        }
        $display = implode(' | ', $values);
        if (strlen($display) > 1000) {
            throw new LogicException('Values exceed the Exchange display limit.');
        }
        $href = $this->origin.'/office/workbooks/'.$book.'/tables/equipment?'.http_build_query([
            'rows' => $row, 'cols' => implode(',', self::FIELDS), 'sheet' => $sheet, 'rev' => $checkpoint,
        ], '', '&', PHP_QUERY_RFC3986);
        $link = ['type' => 'text', 'text' => $display, 'marks' => [['type' => 'link', 'attrs' => ['href' => $href]]]];
        $identity = ['drive' => $driveId, 'request_hash' => hash('sha256', $request)];
        $binding = [
            'intent' => hash('sha256', json_encode([$arguments, $this->origin], JSON_THROW_ON_ERROR)),
            'template' => $template, 'workbook' => $book, 'checkpoint' => $checkpoint, 'sheet' => $sheet,
            'row_id' => $row, 'digest' => $source['valueSha256'],
            'calculated_position' => $source['resolvedValue']['calculated_position'],
        ];

        return $this->database->transaction(function (Connection $db) use (
            $identity, $binding, $gate, $arguments, $drive, $book, $render, $values, $link, $folder, $row,
        ): array {
            $db->table('equipment_acts')->insertOrIgnore($identity + $binding);
            $query = $db->table('equipment_acts')->where($identity);
            $act = (clone $query)->lockForUpdate()->first();
            if (!$act || $act->intent !== $binding['intent'] || $act->digest !== $binding['digest'] || $act->row_id !== $row
                || (int) $act->calculated_position !== $binding['calculated_position']) {
                throw new LogicException('This request already has a different basis.');
            }
            $gate->authorize('draft-equipment-act', $arguments);
            $this->requireDownload($drive, $book);
            $docs = Documents::in($drive);
            if ($act->node === null) {
                $content = $render($values, $link);
                if (self::links($content) !== [$link['marks'][0]['attrs']['href']]) {
                    throw new LogicException('Keep exactly one link to the selected equipment.');
                }
                $name = 'Equipment act '.$identity['request_hash'];
                $act->node = $docs->create($name, 'vaulter/rich-text', $content, $folder)->id;
                $act->revision = $docs->snapshot($act->node, 'For issue')->id;
                $query->update(['node' => $act->node, 'revision' => $act->revision]);
            }
            $this->requireDownload($drive, $act->node);
            $saved = $docs->content($act->node, $act->revision);
            if ($saved->revision?->id !== $act->revision || self::links($saved->content->toArray()) !== [$link['marks'][0]['attrs']['href']]) {
                throw new LogicException('The saved act lost its source.');
            }

            return ['status' => 'ready', 'node' => $act->node, 'revision' => $act->revision, 'row_id' => $row];
        });
    }

    /** One transaction covers the host receipt and the ordinary Exchange DOCX on the same connection. */
    public function issue(DriveHandle $drive, string $request): DocumentReleaseData
    {
        if ($this->database->connection()->transactionLevel() !== 0) {
            throw new LogicException('Issue the act from the host worker outside a transaction.');
        }

        return $this->database->transaction(
            fn (Connection $db): DocumentReleaseData => $this->issueLocked($db, $drive, $request),
            attempts: 1,
        );
    }

    private function issueLocked(Connection $db, DriveHandle $drive, string $request): DocumentReleaseData
    {
        $identity = ['drive' => $drive->snapshot()->id, 'request_hash' => hash('sha256', $request)];
        $query = $db->table('equipment_acts')->where($identity)->useWritePdo();
        $act = (clone $query)->lockForUpdate()->first() ?? throw new LogicException('No draft.');
        $actor = $drive->actor()->authorizable() ?? throw new LogicException('Expected an employee.');
        Gate::forUser($actor)->authorize('issue-equipment-act', [$request, $act]);
        $this->requireDownload($drive, $act->workbook);
        $this->requireDownload($drive, $act->node);
        $exchange = app(ExchangeManager::class);
        if ($act->release_id !== null) {
            $release = $exchange->releases($drive)->find($act->node, $act->release_id);
        } else {
            $ref = $drive->actor()->ref();
            $subject = $ref->type.':'.$ref->id;
            if ($act->publisher !== null || $ref->type === null || $ref->id === null || strlen($subject) > 255
                || !(app(EmbeddedSourceResolver::class) instanceof WorkbookReleaseSources)) {
                throw new LogicException('Check the publisher and source resolver before issuing.');
            }
            $act->publisher = $subject;
            $release = $exchange->releases($drive->withIdempotencyKey($act->intent))->create(
                $act->node, $act->revision, new CreateReleaseInput(options: ['sections' => [], 'discussions' => []]),
            );
        }
        $source = $release->sources[0] ?? null;
        $selector = ['sheet_id' => $act->sheet, 'table_id' => 'equipment', 'row_ids' => [$act->row_id], 'column_ids' => self::FIELDS];
        $actual = $source?->sourceSelector ?? [];
        ksort($actual);
        ksort($selector);
        if ($release->createdBySubject !== $act->publisher || $release->revisionId !== $act->revision
            || $release->recipientSubject !== null || $release->format->value !== 'docx' || $release->revokedAt !== null
            || ($release->expiresAt !== null && $release->expiresAt <= now()) || count($release->sources) !== 1
            || $source?->sourceKind !== 'sheets.workbook_revision' || $source->sourceNodeId !== $act->workbook
            || $source->sourceRevisionId !== $act->checkpoint || $actual !== $selector || $source->valueSha256 !== $act->digest
            || ($source->resolvedPayload['calculated_position'] ?? null) !== (int) $act->calculated_position) {
            throw new LogicException('Release does not match the accepted request.');
        }
        Gate::forUser($actor)->authorize('issue-equipment-act', [$request, $act]);
        if ($act->release_id === null) {
            if ($query->whereNull('release_id')->update([
                'publisher' => $act->publisher, 'release_id' => $release->id, 'artifact_sha256' => $release->artifactSha256,
            ]) !== 1) {
                throw new LogicException('Could not link the release.');
            }
        } elseif ($act->release_id !== $release->id || $act->artifact_sha256 !== $release->artifactSha256) {
            throw new LogicException('Conflicting receipt.');
        }

        return $release;
    }

    private function requireDownload(DriveHandle $drive, string $id): void
    {
        $node = $drive->nodes()->find($id);
        if ($node->trashedAt !== null || !($drive->nodes()->abilities($node)->flags[Ability::Download->value] ?? false)) {
            throw new LogicException('Material unavailable.');
        }
    }

    /** @param array<string, mixed> $cell */
    private function text(array $cell): string
    {
        $value = $cell['value'] ?? null;
        if ($cell['calc_error'] !== null || !is_string($value) || trim($value) === '' || $cell['display_text'] !== $value) {
            throw new LogicException('Use unambiguous text values in the register.');
        }

        return $value;
    }

    /** @return list<string> */
    private static function links(array $node): array
    {
        $urls = [];
        foreach ($node['marks'] ?? [] as $mark) {
            if (($mark['type'] ?? null) === 'link') {
                $urls[] = $mark['attrs']['href'] ?? '';
            }
        }
        foreach ($node['content'] ?? [] as $child) {
            array_push($urls, ...self::links($child));
        }

        return $urls;
    }
}
