<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Exchange;

use Illuminate\Database\Connection;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Str;
use JsonException;
use stdClass;
use Throwable;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\Data\Snapshots\DocumentSnapshot;
use Vaulter\Documents\DocumentsManager;
use Vaulter\Documents\Exceptions\DocumentRevisionNotFoundException;
use Vaulter\Documents\Exceptions\InvalidDocumentContentException;
use Vaulter\Documents\Exceptions\NotADocumentException;
use Vaulter\Documents\Exceptions\UnknownDocumentTypeException;
use Vaulter\Drive\Contracts\DriveHandle;
use Vaulter\Drive\Data\Snapshots\NodeSnapshot;
use Vaulter\Drive\Enums\Access\Ability;
use Vaulter\Drive\Enums\NodeKind;
use Vaulter\Drive\Exceptions\Access\PermissionDeniedException;
use Vaulter\Drive\Exceptions\Nodes\InvalidNodeNameException;
use Vaulter\Drive\Exceptions\Nodes\NodeNameConflictException;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Drive\Exceptions\Nodes\NotAFileException;
use Vaulter\Drive\Exceptions\Profiles\ProfileRestrictionException;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Vaulter;
use Vaulter\Media\Contracts\Cas\BlobPins;
use Vaulter\Media\Contracts\Cas\BlobStore;
use Vaulter\Media\Contracts\Cas\ContentStore;
use Vaulter\Media\Contracts\Cas\StagedObject;
use Vaulter\Media\ValueObjects\Cas\BlobScope;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Sheets\Configuration\WorkbookLimits;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Content\WorkbookContent;
use Vaulter\Sheets\Contracts\WorkbookExchangeRuntime;
use Vaulter\Sheets\Contracts\WorkbookProvisioner;
use Vaulter\Sheets\Data\WorkbookMarker;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Runtime\CanonicalJson;
use Vaulter\Sheets\Runtime\StrictJson;
use Vaulter\Sheets\Runtime\WireException;
use Vaulter\Sheets\Support\WorkbookClock;
use Vaulter\Sheets\Types\SpreadsheetDocumentType;

final readonly class LaravelWorkbookProvisioner implements WorkbookProvisioner
{
    public const string SOURCE_PIN_OWNER = 'sheets.provision_source';

    public function __construct(
        private VaulterDatabase $database,
        private DocumentsManager $documents,
        private Vaulter $vaulter,
        private BlobStore $blobs,
        private ContentStore $contentStore,
        private BlobPins $pins,
        private WorkbookCodec $codec,
        private SchemaHelpers $schema,
        private WorkbookExchangeRuntime $runtime,
        private ZipArchiveGuard $zipGuard,
    ) {}

    public function createFromImport(
        DriveContext $target,
        string $requestKey,
        string $name,
        string|int|null $parentId,
        string $format,
        string $sourceNodeId,
        ?string $sourceRevisionId = null,
        array $options = [],
        ?DriveContext $sourceContext = null,
    ): array {
        $this->validateRequestKey($requestKey);
        $this->validateName($name);
        $parentKey = $this->normalizeParent($parentId);

        $limits = WorkbookLimits::fromConfig();
        if ($format !== 'csv' && $format !== 'xlsx') {
            throw new WorkbookProblem('invalid_command', 422);
        }
        if (!in_array($format, $limits->formats, true)) {
            throw new WorkbookProblem('format_disabled', 422, ['format' => $format]);
        }
        $optionsObj = $this->normalizeOptions($options);
        if ($sourceNodeId === '') {
            throw new WorkbookProblem('invalid_command', 422);
        }

        // Pre-flight authorization on destination folder and source file before any write or conversion.
        $targetHandle = $this->authorizeTargetFolder($target, $parentKey);
        $sourceCtx = $sourceContext ?? $target;
        $sourceHandle = $this->driveHandle($sourceCtx, $sourceCtx->operation->scope->id);

        try {
            $file = $sourceHandle->files()->read($sourceNodeId, $sourceRevisionId);
        } catch (NodeNotFoundException) {
            throw new WorkbookProblem('resource_unavailable', 404);
        } catch (PermissionDeniedException|ProfileRestrictionException) {
            throw new WorkbookProblem('permission_denied', 403);
        } catch (NotAFileException) {
            throw new WorkbookProblem('unsupported_content', 422);
        }

        try {
            if ($file->size > $limits->importBytes) {
                throw new WorkbookProblem('limit_exceeded', 413);
            }
            $resolvedRevisionId = $sourceRevisionId ?? $file->revision->id;
            $fingerprint = CanonicalJson::sha256((object) [
                'kind' => 'import',
                'target_drive_id' => $target->operation->scope->id,
                'parent_node_id' => $parentKey,
                'name' => $name,
                'format' => $format,
                'source' => (object) [
                    'node_id' => $sourceNodeId,
                    'revision_id' => $resolvedRevisionId,
                    'source_sha256' => $file->sha256,
                ],
                'options' => $optionsObj,
            ]);

            $actor = ExchangeActorScope::from($target);
            $scope = $actor->columns() + ['request_key' => $requestKey];
            $existing = $this->checkExisting($target, $targetHandle, $scope, $fingerprint);
            if ($existing !== null) {
                return $existing;
            }

            $sourceBytes = stream_get_contents($file->stream, $limits->importBytes + 1);
            if ($sourceBytes === false) {
                throw new WorkbookProblem('runtime_failed', 503);
            }
            if (strlen($sourceBytes) > $limits->importBytes) {
                throw new WorkbookProblem('limit_exceeded', 413);
            }
            if (!hash_equals($file->sha256, hash('sha256', $sourceBytes))) {
                throw new WorkbookProblem('runtime_failed', 503);
            }
        } finally {
            fclose($file->stream);
        }

        if ($format === 'xlsx') {
            $this->zipGuard->assertSafe($sourceBytes);
        }

        // Convert and decode in memory before creating any Drive node (zero orphans on failure).
        $response = $this->runtime->exchange((object) [
            'version' => 1,
            'request_id' => (string) Str::uuid(),
            'operation' => 'import',
            'format' => $format,
            'profile_id' => WorkbookCodec::PROFILE,
            'input_b64' => base64_encode($sourceBytes),
            'input_sha256' => hash('sha256', $sourceBytes),
            'options' => $optionsObj,
        ]);

        try {
            $workbookJson = ExchangeWire::decodeOutput($response);
            $decodedObj = StrictJson::decode($workbookJson);
        } catch (WireException) {
            throw new WorkbookProblem('runtime_failed', 503);
        }
        if (!$decodedObj instanceof stdClass) {
            throw new WorkbookProblem('runtime_failed', 503);
        }
        ExchangeShape::assertWorkbook($decodedObj);
        $content = $this->decodeObject($decodedObj);
        $report = ($response->report ?? null) instanceof stdClass ? $response->report : null;

        return $this->claimAndCreateNode(
            target: $target,
            targetHandle: $targetHandle,
            scope: $scope,
            fingerprint: $fingerprint,
            kind: 'import',
            parentKey: $parentKey,
            name: $name,
            sourceNodeId: $sourceNodeId,
            templateRevisionId: $sourceRevisionId,
            content: $content,
            report: $report,
            sourceBytes: $sourceBytes,
        );
    }

    public function createFromTemplate(
        DriveContext $target,
        string $requestKey,
        string $name,
        string|int|null $parentId,
        string $templateNodeId,
        ?string $templateRevisionId = null,
        ?DriveContext $sourceContext = null,
    ): array {
        $this->validateRequestKey($requestKey);
        $this->validateName($name);
        $parentKey = $this->normalizeParent($parentId);
        if ($templateNodeId === '') {
            throw new WorkbookProblem('invalid_command', 422);
        }
        if ($templateRevisionId !== null && $templateRevisionId === '') {
            throw new WorkbookProblem('invalid_command', 422);
        }

        $targetHandle = $this->authorizeTargetFolder($target, $parentKey);
        $sourceCtx = $sourceContext ?? $target;

        try {
            $templateState = $this->documents->forContext($sourceCtx)->content($templateNodeId, $templateRevisionId);
        } catch (NodeNotFoundException|DocumentRevisionNotFoundException) {
            throw new WorkbookProblem('resource_unavailable', 404);
        } catch (PermissionDeniedException|ProfileRestrictionException) {
            throw new WorkbookProblem('permission_denied', 403);
        } catch (NotADocumentException) {
            throw new WorkbookProblem('unsupported_content', 422);
        }

        if ($templateState->type !== SpreadsheetDocumentType::KEY || !$templateState->content instanceof WorkbookContent) {
            throw new WorkbookProblem('unsupported_content', 422);
        }

        $resolvedRevisionId = $templateRevisionId ?? $templateState->revision->id ?? $templateState->headRevisionId;
        $fingerprint = CanonicalJson::sha256((object) [
            'kind' => 'template',
            'target_drive_id' => $target->operation->scope->id,
            'parent_node_id' => $parentKey,
            'name' => $name,
            'source' => (object) [
                'node_id' => $templateNodeId,
                'revision_id' => $resolvedRevisionId,
                'content_sha256' => $templateState->content->contentHash(),
            ],
        ]);

        $actor = ExchangeActorScope::from($target);
        $scope = $actor->columns() + ['request_key' => $requestKey];
        $existing = $this->checkExisting($target, $targetHandle, $scope, $fingerprint);
        if ($existing !== null) {
            return $existing;
        }

        $cloned = StrictJson::decode(CanonicalJson::encode($templateState->content->value()));
        if (!$cloned instanceof stdClass) {
            throw new WorkbookProblem('unsupported_content', 422);
        }
        if (($cloned->native ?? null) instanceof stdClass) {
            $cloned->native->id = (string) Str::uuid();
        }
        $content = $this->decodeObject($cloned);

        return $this->claimAndCreateNode(
            target: $target,
            targetHandle: $targetHandle,
            scope: $scope,
            fingerprint: $fingerprint,
            kind: 'template',
            parentKey: $parentKey,
            name: $name,
            sourceNodeId: $templateNodeId,
            templateRevisionId: $resolvedRevisionId,
            content: $content,
            report: null,
            sourceBytes: null,
        );
    }

    /**
     * @param  array<string, int|string> $scope
     * @return array<string, mixed>|null
     */
    private function checkExisting(DriveContext $target, DriveHandle $targetHandle, array $scope, string $fingerprint): ?array
    {
        $row = $this->records($this->database->connection())->where($scope)->first();
        if (!$row instanceof stdClass) {
            return null;
        }

        return $this->replayRow($target, $targetHandle, $row, $fingerprint);
    }

    /**
     * @param  array<string, int|string> $scope
     * @return array<string, mixed>
     */
    private function claimAndCreateNode(
        DriveContext $target,
        DriveHandle $targetHandle,
        array $scope,
        string $fingerprint,
        string $kind,
        ?string $parentKey,
        string $name,
        string $sourceNodeId,
        ?string $templateRevisionId,
        WorkbookContent $content,
        ?stdClass $report,
        ?string $sourceBytes,
    ): array {
        $provisionId = (string) Str::uuid7();
        $keepSeconds = $this->intConfig('vaulter-sheets.exchange.keep_seconds', 7 * 86_400);
        $leaseSeconds = $this->intConfig('vaulter-sheets.exchange.lease_seconds', 60);

        $staged = $sourceBytes !== null ? $this->stageBlobBytes($sourceBytes) : null;
        $sourceBlobId = null;

        try {
            $claimed = $this->database->transaction(function (Connection $db) use (
                $target,
                $targetHandle,
                $scope,
                $provisionId,
                $fingerprint,
                $kind,
                $parentKey,
                $name,
                $sourceNodeId,
                $templateRevisionId,
                $keepSeconds,
                $leaseSeconds,
                $staged,
                &$sourceBlobId,
            ): array {
                $existing = $this->records($db)->where($scope)->lockForUpdate()->first();
                if ($existing instanceof stdClass) {
                    return ['replay' => $this->replayRow($target, $targetHandle, $existing, $fingerprint)];
                }

                if ($staged !== null) {
                    $sourceBlobId = $this->blobs->commitStaged(
                        $staged,
                        BlobScope::forUpload('tenant', $target->operation->tenant->id, $target->operation->scope->id),
                    )->id;
                }

                $this->records($db)->insert($scope + [
                    'id' => $provisionId,
                    'fingerprint' => $fingerprint,
                    'kind' => $kind,
                    'target_drive_id' => $target->operation->scope->id,
                    'parent_node_id' => $parentKey,
                    'name' => $name,
                    'source_node_id' => $sourceNodeId,
                    'template_revision_id' => $templateRevisionId,
                    'source_blob_id' => $sourceBlobId,
                    'state' => 'processing',
                    'created_node_id' => null,
                    'created_document_id' => null,
                    'report' => null,
                    'error_code' => null,
                    'lease_until' => WorkbookClock::futureTimestamp($db, $leaseSeconds),
                    'finished_at' => null,
                    'keep_until' => WorkbookClock::futureTimestamp($db, $keepSeconds),
                ]);

                if ($sourceBlobId !== null) {
                    $this->pins->pin($sourceBlobId, self::SOURCE_PIN_OWNER, $provisionId);
                }

                return ['claimed' => true];
            });
        } finally {
            $staged?->discard();
        }

        if (isset($claimed['replay'])) {
            /** @var array<string, mixed> $replayResult */
            $replayResult = $claimed['replay'];

            return $replayResult;
        }

        $reportJson = $report instanceof stdClass ? CanonicalJson::encode($report) : null;
        $reportArray = $report instanceof stdClass ? $this->decodeAssoc($report) : null;

        try {
            $createdNode = $this->documents->forContext($target)->create(
                name: $name,
                type: SpreadsheetDocumentType::KEY,
                content: $content->toArray(),
                parent: $parentKey,
            );
            $docState = $this->documents->forContext($target)->content($createdNode->id);
        } catch (NodeNameConflictException $error) {
            $this->markFailed($provisionId, 'name_conflict', $sourceBlobId);
            throw new WorkbookProblem('name_conflict', 409, ['reason' => $error->getMessage()]);
        } catch (PermissionDeniedException|ProfileRestrictionException) {
            $this->markFailed($provisionId, 'permission_denied', $sourceBlobId);
            throw new WorkbookProblem('permission_denied', 403);
        } catch (NodeNotFoundException) {
            $this->markFailed($provisionId, 'resource_unavailable', $sourceBlobId);
            throw new WorkbookProblem('resource_unavailable', 404);
        } catch (InvalidNodeNameException|InvalidDocumentContentException|UnknownDocumentTypeException) {
            $this->markFailed($provisionId, 'invalid_command', $sourceBlobId);
            throw new WorkbookProblem('invalid_command', 422);
        } catch (Throwable $error) {
            $this->markFailed($provisionId, 'runtime_failed', $sourceBlobId);
            throw $error;
        }

        $this->database->transaction(function (Connection $db) use ($provisionId, $createdNode, $docState, $reportJson): void {
            $this->records($db)->where('id', $provisionId)->update([
                'state' => 'succeeded',
                'created_node_id' => $createdNode->id,
                'created_document_id' => $docState->documentId,
                'report' => $reportJson,
                'error_code' => null,
                'lease_until' => null,
                'finished_at' => WorkbookClock::nowExpr($db),
            ]);
        });

        return $this->presentResult(
            provisionId: $provisionId,
            requestKey: (string) $scope['request_key'],
            kind: $kind,
            created: true,
            node: $createdNode,
            docState: $docState,
            report: $reportArray,
        );
    }

    /**
     * @return array<string, mixed>
     */
    private function replayRow(DriveContext $target, DriveHandle $targetHandle, stdClass $row, string $fingerprint): array
    {
        if (!hash_equals(self::str($row->fingerprint ?? null), $fingerprint)) {
            throw new WorkbookProblem('idempotency_conflict', 409);
        }

        $state = self::str($row->state ?? null);
        if ($state === 'processing') {
            throw new WorkbookProblem('contention', 409);
        }
        if ($state === 'failed') {
            $code = self::str($row->error_code ?? null);
            $status = match ($code) {
                'name_conflict' => 409,
                'permission_denied' => 403,
                'resource_unavailable' => 404,
                'invalid_command', 'unsupported_content', 'format_disabled' => 422,
                default => 503,
            };
            throw new WorkbookProblem($code !== '' ? $code : 'runtime_failed', $status);
        }

        $createdNodeId = self::str($row->created_node_id ?? null);
        if ($createdNodeId === '') {
            throw new WorkbookProblem('resource_unavailable', 404);
        }

        try {
            $node = $targetHandle->nodes()->find($createdNodeId);
            $docState = $this->documents->forContext($target)->content($createdNodeId);
        } catch (NodeNotFoundException) {
            throw new WorkbookProblem('resource_unavailable', 404);
        } catch (PermissionDeniedException|ProfileRestrictionException) {
            throw new WorkbookProblem('permission_denied', 403);
        }

        $report = null;
        if (is_string($row->report ?? null) && $row->report !== '') {
            try {
                $decoded = StrictJson::decode($row->report);
                if ($decoded instanceof stdClass) {
                    $report = $this->decodeAssoc($decoded);
                }
            } catch (WireException) {
                $report = null;
            }
        }

        return $this->presentResult(
            provisionId: self::str($row->id ?? null),
            requestKey: self::str($row->request_key ?? null),
            kind: self::str($row->kind ?? null),
            created: false,
            node: $node,
            docState: $docState,
            report: $report,
        );
    }

    /**
     * @param  array<string, mixed>|null $report
     * @return array<string, mixed>
     */
    private function presentResult(
        string $provisionId,
        string $requestKey,
        string $kind,
        bool $created,
        NodeSnapshot $node,
        DocumentSnapshot $docState,
        ?array $report,
    ): array {
        $sha = $docState->content instanceof WorkbookContent
            ? $docState->content->contentHash()
            : (is_string($docState->contentHash) && $docState->contentHash !== ''
                ? $docState->contentHash
                : hash('sha256', CanonicalJson::encode($docState->content)));
        $marker = new WorkbookMarker($docState->epoch, $docState->stateVersion, $sha);
        $etag = $marker->etag($node->id);
        $documentType = $node->document->type ?? SpreadsheetDocumentType::KEY;

        return [
            'provision_id' => $provisionId,
            'request_key' => $requestKey,
            'kind' => $kind,
            'created' => $created,
            'node' => [
                'id' => $node->id,
                'drive_id' => $node->driveId,
                'parent_id' => $node->parentId,
                'name' => $node->name,
                'document_type' => $documentType,
            ],
            'marker' => [
                'generation' => $marker->generation,
                'position' => $marker->position,
                'sha256' => $marker->sha256,
            ],
            'etag' => $etag,
            'report' => $report,
        ];
    }

    private function authorizeTargetFolder(DriveContext $target, ?string $parentKey): DriveHandle
    {
        $handle = $this->driveHandle($target, $target->operation->scope->id);
        $folderKey = $parentKey ?? $target->drive->root_node_id ?? throw new WorkbookProblem('resource_unavailable', 404);
        try {
            $folder = $handle->nodes()->find($folderKey);
            if ($folder->kind !== NodeKind::Folder) {
                throw new WorkbookProblem('invalid_command', 422);
            }
            $abilities = $handle->nodes()->abilities($folderKey)->flags;
        } catch (NodeNotFoundException) {
            throw new WorkbookProblem('resource_unavailable', 404);
        } catch (PermissionDeniedException|ProfileRestrictionException) {
            throw new WorkbookProblem('permission_denied', 403);
        }
        if (($abilities[Ability::Create->value] ?? false) !== true) {
            throw new WorkbookProblem('permission_denied', 403);
        }

        return $handle;
    }

    private function driveHandle(DriveContext $context, string $driveId): DriveHandle
    {
        $handle = $this->vaulter->findDriveById($driveId);
        if ($handle === null) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }
        if ($context->actor->isSystem()) {
            return $handle->asSystem('vaulter-sheets.provision');
        }
        $user = $context->actor->authorizable();
        if ($user === null) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }

        return $handle->actingAs($user);
    }

    private function decodeObject(stdClass $obj): WorkbookContent
    {
        $decodedRaw = [];
        foreach (get_object_vars($obj) as $k => $v) {
            $decodedRaw[(string) $k] = $v;
        }
        $content = $this->codec->decode($decodedRaw, 2);
        if ($content->sizeInBytes() > $this->codec->maxSizeBytes()) {
            throw new WorkbookProblem('limit_exceeded', 413);
        }

        return $content;
    }

    /** @return array<string, mixed> */
    private function decodeAssoc(stdClass $obj): array
    {
        /** @var array<string, mixed> $decoded */
        $decoded = json_decode(CanonicalJson::encode($obj), true, 256, JSON_THROW_ON_ERROR);

        return $decoded;
    }

    private function markFailed(string $provisionId, string $errorCode, ?string $sourceBlobId): void
    {
        $this->database->transaction(function (Connection $db) use ($provisionId, $errorCode, $sourceBlobId): void {
            $this->records($db)->where('id', $provisionId)->update([
                'state' => 'failed',
                'error_code' => $errorCode,
                'lease_until' => null,
                'finished_at' => WorkbookClock::nowExpr($db),
            ]);
            if ($sourceBlobId !== null && $errorCode !== 'name_conflict') {
                // Keep pin on retained row until RecoverWorkbookJobs deletes it; no extra action needed.
            }
        });
    }

    private function stageBlobBytes(string $bytes): StagedObject
    {
        $stream = fopen('php://temp', 'w+b');
        if (!is_resource($stream)) {
            throw new WorkbookProblem('runtime_failed', 503);
        }
        try {
            $written = 0;
            $len = strlen($bytes);
            while ($written < $len) {
                $n = fwrite($stream, substr($bytes, $written));
                if ($n === false || $n === 0) {
                    throw new WorkbookProblem('runtime_failed', 503);
                }
                $written += $n;
            }
            rewind($stream);

            return $this->contentStore->stage($stream);
        } finally {
            fclose($stream);
        }
    }

    private function records(Connection $db): Builder
    {
        return $db->table($this->schema->table('sheets_workbook_provisions'));
    }

    private function validateRequestKey(string $requestKey): void
    {
        if (preg_match('/^[A-Za-z0-9._:@\/-]{1,255}$/', $requestKey) !== 1) {
            throw new WorkbookProblem('invalid_command', 422);
        }
    }

    private function validateName(string $name): void
    {
        if ($name === '' || trim($name) === '' || strlen($name) > 255 || str_contains($name, "\0") || str_contains($name, '/')) {
            throw new WorkbookProblem('invalid_command', 422);
        }
    }

    private function normalizeParent(string|int|null $parentId): ?string
    {
        if ($parentId === null) {
            return null;
        }
        $normalized = (string) $parentId;

        return $normalized === '' ? null : $normalized;
    }

    /** @param array<string, mixed> $options */
    private function normalizeOptions(array $options): stdClass
    {
        foreach (array_keys($options) as $key) {
            if (str_starts_with($key, '_')) {
                throw new WorkbookProblem('invalid_command', 422);
            }
        }
        if ($options === []) {
            return new stdClass;
        }
        try {
            $decoded = StrictJson::decode(json_encode($options, JSON_THROW_ON_ERROR));
        } catch (JsonException|WireException) {
            throw new WorkbookProblem('invalid_command', 422);
        }
        if (!$decoded instanceof stdClass) {
            throw new WorkbookProblem('invalid_command', 422);
        }

        return $decoded;
    }

    private function intConfig(string $key, int $default): int
    {
        $val = config($key, $default);

        return is_int($val) && $val > 0 ? $val : $default;
    }

    private static function str(mixed $value): string
    {
        return is_string($value) || is_int($value) ? (string) $value : '';
    }
}
