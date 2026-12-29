<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Doctor;

use Illuminate\Contracts\Config\Repository;
use Packman\Attributes\Internal;
use Packman\Config\Exceptions\InvalidConfiguration;
use Packman\Doctor\Contracts\DoctorCheck;
use Packman\Doctor\Data\DoctorContext;
use Packman\Doctor\Data\DoctorFinding;
use Vaulter\Sheets\Configuration\WorkbookLimits;
use Vaulter\Sheets\Runtime\RuntimeEndpointUrl;

/**
 * Validates Vaulter Sheets limits and runtime endpoint configuration for `vaulter:doctor`.
 *
 * Contributed only while SheetsModule is active; disabling `vaulter.modules.sheets` omits this check.
 */
#[Internal]
final readonly class SheetsConfigurationCheck implements DoctorCheck
{
    public function __construct(private Repository $config) {}

    public function key(): string
    {
        return 'sheets.configuration';
    }

    public function title(): string
    {
        return 'Vaulter Sheets configuration';
    }

    public function run(DoctorContext $context): array
    {
        $findings = [];

        try {
            $limits = WorkbookLimits::fromConfig();
        } catch (InvalidConfiguration $error) {
            return [
                DoctorFinding::error(
                    code: 'sheets.limits_invalid',
                    message: $error->getMessage(),
                    remediation: 'fix the vaulter-sheets size or exchange format configuration and re-run vaulter-sheets:doctor-runtime',
                ),
            ];
        }

        $runtimeUrl = $this->config->get('vaulter-sheets.runtime_url');
        $hasRuntimeUrl = is_string($runtimeUrl) && $runtimeUrl !== '';
        $mode = $hasRuntimeUrl ? 'http' : 'cli';
        $evidence = [
            'mode' => $mode,
            'snapshot_bytes' => $limits->snapshotBytes,
            'message_bytes' => $limits->messageBytes,
            'import_bytes' => $limits->importBytes,
            'export_bytes' => $limits->exportBytes,
            'formats' => implode(',', $limits->formats),
        ];

        if ($hasRuntimeUrl) {
            if (RuntimeEndpointUrl::normalize($runtimeUrl) === null) {
                $findings[] = DoctorFinding::error(
                    code: 'sheets.runtime_url_invalid',
                    message: 'vaulter-sheets.runtime_url must be a valid http:// or https:// URL without credentials, whitespace, query, or fragment.',
                    remediation: 'set SHEETS_RUNTIME_URL to a valid http:// or https:// runtime base URL',
                    evidence: $evidence,
                );
            }

            $tokenFile = $this->config->get('vaulter-sheets.runtime_token_file');
            if (!is_string($tokenFile) || $tokenFile === '') {
                $findings[] = DoctorFinding::error(
                    code: 'sheets.runtime_token_missing',
                    message: 'vaulter-sheets.runtime_token_file must be configured when runtime_url is set.',
                    remediation: 'set SHEETS_RUNTIME_TOKEN_FILE to a readable runtime bearer token file',
                    evidence: $evidence,
                );
            }
        }

        if ($findings === []) {
            $findings[] = DoctorFinding::ok(
                code: 'sheets.configuration_ok',
                message: sprintf('Vaulter Sheets configuration is valid (mode: %s).', $mode),
                evidence: $evidence,
            );
        }

        return $findings;
    }
}
