<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Events;

use Packman\Attributes\Api;

/**
 * Emitted after a spreadsheet cell projection build transitions to ready and becomes readable.
 */
#[Api(since: '1.0')]
final readonly class CellProjectionReady
{
    public function __construct(
        public string $nodeId,
        public string $documentId,
        public string $buildId,
        public int $generation,
        public int $position,
        public string $sha256,
    ) {}
}
