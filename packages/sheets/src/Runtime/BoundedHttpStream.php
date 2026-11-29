<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Runtime;

use Illuminate\Http\Client\Response;
use Vaulter\Sheets\Data\WorkbookProblem;

final class BoundedHttpStream
{
    public static function read(Response $response, int $limit): string
    {
        $stream = $response->toPsrResponse()->getBody();
        try {
            $raw = '';
            while (!$stream->eof()) {
                $chunk = $stream->read(min(65_536, $limit + 1 - strlen($raw)));
                if ($chunk === '') {
                    break;
                }
                $raw .= $chunk;
                if (strlen($raw) > $limit) {
                    throw new WorkbookProblem('runtime_failed', 503);
                }
            }
        } finally {
            $stream->close();
        }

        $encoding = strtolower(trim($response->header('Content-Encoding')));
        if ($encoding === '' || $encoding === 'identity') {
            return $raw;
        }
        if ($encoding === 'gzip' || $encoding === 'x-gzip') {
            $decoded = @gzdecode($raw, $limit);
            if (!is_string($decoded) || strlen($decoded) > $limit) {
                throw new WorkbookProblem('runtime_failed', 503);
            }

            return $decoded;
        }

        throw new WorkbookProblem('runtime_failed', 503);
    }
}
