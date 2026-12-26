<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Http;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Str;
use Packman\Attributes\Internal;
use stdClass;
use Symfony\Component\HttpFoundation\Response;
use Vaulter\Http\Problems\Retryable;
use Vaulter\Sheets\Data\WorkbookProblem;

/**
 * Canonical RFC 9457 problem+json responder and HTTP header decorator for Vaulter Sheets.
 */
#[Internal]
final readonly class SheetsProblemResponder
{
    public const string API_VERSION = '1';

    public const string REQUEST_ID_ATTRIBUTE = 'vaulter.request_id';

    public const string TYPE_PREFIX = 'urn:packman:problem:vaulter.sheets.';

    /** Keys that must never reach a client, at any depth of `meta` or `errors`. */
    private const array FORBIDDEN_META_KEYS = [
        'path',
        'storage_key',
        'tenant_id',
        'token',
        'sql',
        'trace',
        'file',
        'line',
        'password',
        'secret',
    ];

    /** @var array<string, string> */
    private const array TITLES = [
        'calculation_pending' => 'Calculation pending',
        'contention' => 'Contention',
        'evidence_unavailable' => 'Evidence unavailable',
        'exchange_not_ready' => 'Exchange not ready',
        'format_disabled' => 'Format disabled',
        'generation_changed' => 'Generation changed',
        'idempotency_conflict' => 'Idempotency conflict',
        'idempotency_window_expired' => 'Idempotency window expired',
        'incompatible_binding' => 'Incompatible binding',
        'invalid_command' => 'Invalid command',
        'invalid_message' => 'Invalid message',
        'lease_lost' => 'Lease lost',
        'limit_exceeded' => 'Limit exceeded',
        'name_conflict' => 'Name conflict',
        'owner_credential_invalid' => 'Owner credential invalid',
        'permission_denied' => 'Permission denied',
        'reconciliation_blocked' => 'Reconciliation blocked',
        'resource_unavailable' => 'Resource unavailable',
        'room_credential_invalid' => 'Room credential invalid',
        'room_not_active' => 'Room not active',
        'room_read_only' => 'Room read only',
        'room_unavailable' => 'Room unavailable',
        'runtime_failed' => 'Runtime failed',
        'scope_changed' => 'Scope changed',
        'snapshot_unavailable' => 'Snapshot unavailable',
        'too_many_exchanges' => 'Too many exchanges',
        'unknown_target' => 'Unknown target',
        'unsafe_archive' => 'Unsafe archive',
        'unsupported_content' => 'Unsupported content',
        'version_conflict' => 'Version conflict',
    ];

    /** @var array<string, string> */
    private const array DETAILS = [
        'calculation_pending' => 'Workbook calculation did not finish in time; retry shortly.',
        'contention' => 'The workbook is busy processing a concurrent operation; retry with backoff.',
        'evidence_unavailable' => 'Command replay evidence is no longer available.',
        'exchange_not_ready' => 'The workbook exchange output is not ready for download.',
        'format_disabled' => 'The requested workbook exchange format is disabled.',
        'generation_changed' => 'The workbook generation changed; reload the workbook and retry.',
        'idempotency_conflict' => 'The idempotency key was already used with a different payload.',
        'idempotency_window_expired' => 'The idempotency replay window for this command has expired.',
        'incompatible_binding' => 'The room credential does not match the bound workbook room.',
        'invalid_command' => 'The workbook request payload or parameters failed validation.',
        'invalid_message' => 'The workbook request message is malformed.',
        'lease_lost' => 'The command execution lease was lost; retry shortly.',
        'limit_exceeded' => 'The workbook request or artifact exceeds configured size limits.',
        'name_conflict' => 'A node with the requested name already exists at the destination.',
        'owner_credential_invalid' => 'The realtime owner credential is missing or invalid.',
        'permission_denied' => 'The caller lacks permission to perform this workbook operation.',
        'reconciliation_blocked' => 'The import cannot be applied until reconciliation requirements are satisfied.',
        'resource_unavailable' => 'The requested workbook resource is unavailable.',
        'room_credential_invalid' => 'The realtime room credential is missing, expired, or invalid.',
        'room_not_active' => 'The workbook is not in active realtime journal mode.',
        'room_read_only' => 'The realtime room grant is read-only.',
        'room_unavailable' => 'The realtime room checkpoint is currently unavailable.',
        'runtime_failed' => 'The workbook calculation runtime failed to complete the request.',
        'scope_changed' => 'The target table rows changed since the command was prepared.',
        'snapshot_unavailable' => 'The workbook snapshot is temporarily unavailable.',
        'too_many_exchanges' => 'Too many active workbook exchanges for this actor; retry later.',
        'unknown_target' => 'The referenced sheet, table, row, or column does not exist.',
        'unsafe_archive' => 'The uploaded archive failed safety validation.',
        'unsupported_content' => 'The workbook content or write mode does not support this operation.',
        'version_conflict' => 'The workbook version or precondition does not match the current state.',
    ];

    /** @var list<string> */
    private const array AFTER_REFETCH_CODES = [
        'base_seq_mismatch',
        'generation_changed',
        'incompatible_binding',
        'owner_busy',
        'room_not_active',
        'scope_changed',
        'stale_owner',
        'version_conflict',
    ];

    /** @var list<string> */
    private const array WITH_BACKOFF_CODES = [
        'calculation_pending',
        'contention',
        'exchange_not_ready',
        'lease_lost',
        'room_unavailable',
        'runtime_failed',
        'snapshot_unavailable',
        'too_many_exchanges',
    ];

    public function respond(Request $request, WorkbookProblem $problem): JsonResponse
    {
        $code = preg_match('/^[a-z][a-z0-9_.-]*$/D', $problem->problem) === 1
            ? $problem->problem
            : 'runtime_failed';
        $status = $problem->status >= 400 && $problem->status <= 599 ? $problem->status : 500;
        $requestId = $this->requestId($request);

        $details = $problem->detail;
        $rawErrors = [];
        foreach ($details as $key => $value) {
            if (strcasecmp($key, 'errors') === 0) {
                if (is_array($value)) {
                    $rawErrors = $value;
                }
                unset($details[$key]);
            }
        }

        $errors = $this->redact($rawErrors);
        $meta = $this->redact($details);
        $title = $this->title($code);

        return new JsonResponse(
            [
                'type' => self::TYPE_PREFIX.$code,
                'title' => $title,
                'status' => $status,
                'code' => $code,
                'detail' => self::DETAILS[$code] ?? $title.'.',
                'retryable' => $this->retryable($code)->value,
                'request_id' => $requestId,
                'errors' => $errors === [] ? null : $errors,
                'meta' => $meta === [] ? new stdClass : $meta,
            ],
            $status,
            [
                'Content-Type' => 'application/problem+json',
                'Cache-Control' => 'private, no-store',
                'X-Vaulter-Api-Version' => self::API_VERSION,
                'X-Request-Id' => $requestId,
            ],
        );
    }

    /**
     * Apply canonical Sheets HTTP headers to every response.
     *
     * @template T of Response
     *
     * @param  T $response
     * @return T
     */
    public function decorate(Request $request, Response $response): Response
    {
        $response->headers->set('Cache-Control', 'private, no-store');
        $response->headers->set('X-Vaulter-Api-Version', self::API_VERSION);
        $response->headers->set('X-Request-Id', $this->requestId($request));

        return $response;
    }

    /**
     * Read `If-Match` with `X-Vaulter-If-Match` fallback for proxies stripping standard conditional headers.
     */
    public function ifMatch(Request $request): ?string
    {
        return $request->headers->get('If-Match') ?? $request->headers->get('X-Vaulter-If-Match');
    }

    public function requestId(Request $request): string
    {
        $existing = $request->attributes->get(self::REQUEST_ID_ATTRIBUTE);
        if (is_string($existing) && $existing !== '') {
            return $existing;
        }

        $id = $this->acceptedRequestId($request->headers->get('X-Request-Id'))
            ?? $this->acceptedRequestId($request->headers->get('X-Correlation-Id'))
            ?? (string) Str::ulid();

        $request->attributes->set(self::REQUEST_ID_ATTRIBUTE, $id);

        return $id;
    }

    private function title(string $code): string
    {
        return self::TITLES[$code] ?? ucfirst(str_replace(['_', '.'], ' ', $code));
    }

    private function retryable(string $code): Retryable
    {
        if (in_array($code, self::AFTER_REFETCH_CODES, true)) {
            return Retryable::AfterRefetch;
        }

        if (in_array($code, self::WITH_BACKOFF_CODES, true)) {
            return Retryable::WithBackoff;
        }

        return Retryable::Never;
    }

    private function acceptedRequestId(?string $incoming): ?string
    {
        return $incoming !== null && preg_match('/^[A-Za-z0-9._:-]{1,64}$/D', $incoming) === 1
            ? $incoming
            : null;
    }

    /**
     * @param  array<array-key, mixed> $value
     * @return array<array-key, mixed>
     */
    private function redact(array $value): array
    {
        if ($value === []) {
            return [];
        }

        $normalized = json_decode((string) json_encode($value, JSON_PARTIAL_OUTPUT_ON_ERROR), true);

        return is_array($normalized) ? $this->stripForbiddenKeys($normalized) : [];
    }

    /**
     * @param  array<array-key, mixed> $value
     * @return array<array-key, mixed>
     */
    private function stripForbiddenKeys(array $value): array
    {
        $clean = [];
        foreach ($value as $key => $item) {
            if (is_string($key) && in_array(strtolower($key), self::FORBIDDEN_META_KEYS, true)) {
                continue;
            }
            $clean[$key] = is_array($item) ? $this->stripForbiddenKeys($item) : $item;
        }

        return $clean;
    }
}
