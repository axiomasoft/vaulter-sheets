<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Contracts;

use Packman\Attributes\Spi;
use Packman\Attributes\SpiKind;
use stdClass;

#[Spi(SpiKind::Implement)]
interface WorkbookExchangeRuntime
{
    public function exchange(stdClass $request): stdClass;
}
