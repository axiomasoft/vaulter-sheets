<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Merge;

use InvalidArgumentException;

/**
 * Immutable value object representing the outcome of an MG04 workbook merge plan.
 * Matches the wire/portable planner schema (`decision`, `reason`, `candidate`, `conflicts`, `losses`, `review`).
 */
final readonly class WorkbookMergePlan
{
    /**
     * @param 'merge'|'noop'|'conflict'|'copy'|'blocked'  $decision
     * @param list<array{code: string, location: string}> $conflicts
     * @param list<string>                                $losses
     * @param list<string>                                $review
     * @param list<string>                                $dependencies
     * @param array<string, mixed>|null                   $candidate
     */
    public function __construct(
        public string $decision,
        public ?string $reason = null,
        public ?array $candidate = null,
        public array $conflicts = [],
        public array $losses = [],
        public array $review = [],
        public array $dependencies = [],
        public ?string $receiptRevision = null,
    ) {}

    public function canCommit(): bool
    {
        return $this->decision === 'merge' && $this->candidate !== null && $this->conflicts === [];
    }

    public function isNoop(): bool
    {
        return $this->decision === 'noop';
    }

    public function httpStatus(): int
    {
        return match ($this->decision) {
            'merge', 'noop', 'copy' => 200,
            'conflict' => match ($this->conflicts[0]['code'] ?? '') {
                'remote_changed' => 412,
                'generation_changed' => 409,
                default => 409,
            },
            'blocked' => match ($this->reason) {
                'access_revoked', 'target_protected' => 403,
                'owner_mode_changed', 'idempotency_conflict' => 409,
                default => 422,
            },
        };
    }

    /**
     * @param array<string, mixed> $payload
     */
    public static function fromArray(array $payload): self
    {
        $decision = $payload['decision'] ?? 'blocked';
        $candidate = $payload['candidate'] ?? null;
        $conflicts = $payload['conflicts'] ?? [];
        if (!in_array($decision, ['merge', 'noop', 'conflict', 'copy', 'blocked'], true)
            || ($candidate !== null && (!is_array($candidate) || array_filter(array_keys($candidate), is_int(...)) !== []))
            || !is_array($conflicts) || !array_is_list($conflicts)) {
            throw new InvalidArgumentException('Invalid workbook merge plan');
        }

        $reason = $payload['reason'] ?? null;
        $revision = $payload['receiptRevision'] ?? null;
        if (($reason !== null && !is_string($reason)) || ($revision !== null && !is_string($revision))) {
            throw new InvalidArgumentException('Invalid workbook merge metadata');
        }

        $entries = [];
        foreach ($conflicts as $conflict) {
            if (!is_array($conflict) || !is_string($conflict['code'] ?? null) || !is_string($conflict['location'] ?? null)) {
                throw new InvalidArgumentException('Invalid workbook conflict');
            }
            $entries[] = ['code' => $conflict['code'], 'location' => $conflict['location']];
        }

        /** @var array<string, mixed>|null $candidate */
        return new self(
            decision: $decision,
            reason: $reason,
            candidate: $candidate,
            conflicts: $entries,
            losses: self::strings($payload['losses'] ?? []),
            review: self::strings($payload['review'] ?? []),
            dependencies: self::strings($payload['dependencies'] ?? []),
            receiptRevision: $revision,
        );
    }

    /** @return list<string> */
    private static function strings(mixed $values): array
    {
        if (!is_array($values) || !array_is_list($values) || array_filter($values, is_string(...)) !== $values) {
            throw new InvalidArgumentException('Invalid workbook merge metadata');
        }

        return $values;
    }

    /** @return array<string, mixed> */
    public function toArray(): array
    {
        $out = [
            'decision' => $this->decision,
            'conflicts' => $this->conflicts,
            'losses' => $this->losses,
        ];
        if ($this->reason !== null) {
            $out['reason'] = $this->reason;
        }
        if ($this->candidate !== null) {
            $out['candidate'] = $this->candidate;
        }
        if ($this->review !== []) {
            $out['review'] = $this->review;
        }
        if ($this->dependencies !== []) {
            $out['dependencies'] = $this->dependencies;
        }
        if ($this->receiptRevision !== null) {
            $out['receiptRevision'] = $this->receiptRevision;
        }

        return $out;
    }
}
