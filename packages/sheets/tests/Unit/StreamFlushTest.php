<?php

declare(strict_types=1);

use Vaulter\Exceptions\Io\StreamFlushException;
use Vaulter\Support\CheckedStream;

final class SheetsFailingFlushWrapper
{
    public mixed $context = null;

    public static bool $failFlush = true;

    public static bool $failWrite = false;

    public static int $closeCount = 0;

    public static function register(): void
    {
        if (in_array('sheetsfail', stream_get_wrappers(), true)) {
            stream_wrapper_unregister('sheetsfail');
        }
        stream_wrapper_register('sheetsfail', self::class);
    }

    public static function unregister(): void
    {
        if (in_array('sheetsfail', stream_get_wrappers(), true)) {
            stream_wrapper_unregister('sheetsfail');
        }
    }

    public function stream_open(string $path, string $mode, int $options, ?string &$openedPath): bool
    {
        return true;
    }

    public function stream_write(string $data): int
    {
        if (self::$failWrite) {
            return 0;
        }

        return strlen($data);
    }

    public function stream_flush(): bool
    {
        return !self::$failFlush;
    }

    public function stream_close(): void
    {
        self::$closeCount++;
    }
}

afterEach(function (): void {
    SheetsFailingFlushWrapper::$failFlush = true;
    SheetsFailingFlushWrapper::$failWrite = false;
    SheetsFailingFlushWrapper::unregister();
});

it('throws StreamFlushException when stream flush or close fails in PHP 8.6', function (): void {
    SheetsFailingFlushWrapper::register();
    SheetsFailingFlushWrapper::$failFlush = true;
    SheetsFailingFlushWrapper::$failWrite = false;
    SheetsFailingFlushWrapper::$closeCount = 0;

    $stream = fopen('sheetsfail://workbook', 'wb');
    expect($stream)->not->toBeFalse();
    fwrite($stream, 'workbook-bytes');

    expect(static fn () => CheckedStream::closeWrite($stream, 'sheetsfail://workbook'))
        ->toThrow(StreamFlushException::class)
        ->and(SheetsFailingFlushWrapper::$closeCount)->toBe(1);
});

it('throws StreamFlushException when file_put_contents or copy fails', function (): void {
    SheetsFailingFlushWrapper::register();
    SheetsFailingFlushWrapper::$failWrite = true;

    $dir = sys_get_temp_dir().'/vaulter-sheets-flush-'.bin2hex(random_bytes(4));
    mkdir($dir, 0777, true);
    $file = $dir.'/out.zip';

    set_error_handler(static fn (): bool => true);
    try {
        expect(static fn (): int => CheckedStream::writeFile('sheetsfail://truncated', 'PK'))
            ->toThrow(StreamFlushException::class)
            ->and(CheckedStream::writeFile($file, 'PK'))->toBe(2)
            ->and(static fn (): int => CheckedStream::writeFile($dir.'/missing/sub/out.zip', 'PK'))
            ->toThrow(StreamFlushException::class)
            ->and(static fn () => CheckedStream::copyFile($dir.'/nonexistent.zip', $file))
            ->toThrow(StreamFlushException::class);
    } finally {
        restore_error_handler();
        @unlink($file);
        @rmdir($dir);
    }
});
