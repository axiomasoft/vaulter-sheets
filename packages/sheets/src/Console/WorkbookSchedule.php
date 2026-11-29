<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Console;

use Illuminate\Console\Scheduling\Schedule;
use Illuminate\Contracts\Config\Repository;
use Vaulter\Modules\ModuleSchedule;

final class WorkbookSchedule implements ModuleSchedule
{
    public function define(Schedule $schedule, Repository $config): void
    {
        $formats = $config->get('vaulter-sheets.exchange.formats', []);
        $hasFormats = is_array($formats) ? $formats !== [] : (is_string($formats) && trim($formats) !== '');
        if ($config->get('vaulter-sheets.commands', true) === true || $hasFormats) {
            $schedule->command(RecoverWorkbookJobs::class)->everyMinute()->withoutOverlapping();
        }
    }
}
