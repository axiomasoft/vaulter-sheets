<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Runtime;

use Illuminate\Http\Client\Response;
use Psr\Http\Message\StreamInterface;
use Vaulter\Sheets\Data\WorkbookProblem;

final class BoundedHttpStream
{
    public static function read(Response $response, int $limit): string
    {
        if ($limit < 0) {
            throw new WorkbookProblem('runtime_failed', 503);
        }

        $encoding = strtolower(trim($response->header('Content-Encoding')));
        $stream = $response->toPsrResponse()->getBody();
        try {
            if ($encoding === '' || $encoding === 'identity') {
                return self::readIdentity($stream, $limit);
            }
            if ($encoding === 'gzip' || $encoding === 'x-gzip') {
                return self::readGzip($stream, $limit);
            }
        } finally {
            $stream->close();
        }

        throw new WorkbookProblem('runtime_failed', 503);
    }

    private static function readIdentity(StreamInterface $stream, int $limit): string
    {
        $raw = '';
        while (!$stream->eof()) {
            $chunk = $stream->read(min(65_536, max(1, $limit + 1 - strlen($raw))));
            if ($chunk === '') {
                break;
            }
            $raw .= $chunk;
            if (strlen($raw) > $limit) {
                throw new WorkbookProblem('runtime_failed', 503);
            }
        }

        return $raw;
    }

    private static function readGzip(StreamInterface $stream, int $limit): string
    {
        $ctx = inflate_init(ZLIB_ENCODING_GZIP);
        if ($ctx === false) {
            throw new WorkbookProblem('runtime_failed', 503);
        }
        $wireLimit = $limit + max(65_536, intdiv($limit, 8));
        $compressedBytes = 0;
        $decoded = '';
        $memberDone = false;
        $hasBytes = false;

        while (!$stream->eof()) {
            $chunk = $stream->read(min(8_192, max(1, $wireLimit + 1 - $compressedBytes)));
            if ($chunk === '') {
                break;
            }
            $hasBytes = true;
            $compressedBytes += strlen($chunk);
            if ($compressedBytes > $wireLimit) {
                throw new WorkbookProblem('runtime_failed', 503);
            }
            $offset = 0;
            $chunkLen = strlen($chunk);
            while ($offset < $chunkLen) {
                if ($memberDone) {
                    $ctx = inflate_init(ZLIB_ENCODING_GZIP);
                    if ($ctx === false) {
                        throw new WorkbookProblem('runtime_failed', 503);
                    }
                    $memberDone = false;
                }
                $slice = substr($chunk, $offset, 1_024);
                $beforeRead = inflate_get_read_len($ctx);
                $part = @inflate_add($ctx, $slice, ZLIB_SYNC_FLUSH);
                if (!is_string($part)) {
                    throw new WorkbookProblem('runtime_failed', 503);
                }
                $decoded .= $part;
                if (strlen($decoded) > $limit) {
                    throw new WorkbookProblem('runtime_failed', 503);
                }
                $status = inflate_get_status($ctx);
                $consumed = inflate_get_read_len($ctx) - $beforeRead;
                if ($status === ZLIB_STREAM_END) {
                    $memberDone = true;
                    if ($consumed <= 0) {
                        throw new WorkbookProblem('runtime_failed', 503);
                    }
                    $offset += $consumed;
                } else {
                    $offset += strlen($slice);
                }
            }
        }

        if (!$hasBytes || !$memberDone) {
            throw new WorkbookProblem('runtime_failed', 503);
        }

        return $decoded;
    }
}
