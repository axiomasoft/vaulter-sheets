<?php

declare(strict_types=1);

use Illuminate\Foundation\Testing\RefreshDatabase;
use Vaulter\Sheets\Tests\RealtimeTestCase;
use Vaulter\Sheets\Tests\TestCase;
use Vaulter\Sheets\Tests\WithoutSheetsTestCase;

uses(TestCase::class)->in('Contract');
uses(TestCase::class)->in('Feature/WorkbookCommandTest.php');
uses(TestCase::class)->in('Feature/WorkbookCommandSwitchTest.php');
uses(TestCase::class)->in('Feature/WorkbookProvisionTest.php');
uses(TestCase::class)->in('Feature/WorkbookTableLifecycleTest.php');
uses(TestCase::class)->in('Feature/WorkbookSemanticReferenceTest.php');
uses(RealtimeTestCase::class)->in('Feature/WorkbookRealtimeTest.php');
uses(TestCase::class)->in('Feature/WorkbookExchangeTest.php');
uses(TestCase::class)->in('Feature/WorkbookReconcileExchangeTest.php');
uses(TestCase::class)->in('Feature/SheetsHardeningTest.php');
uses(TestCase::class, RefreshDatabase::class)->in('Feature/SpreadsheetContentTest.php');
uses(WithoutSheetsTestCase::class, RefreshDatabase::class)->in('Feature/SpreadsheetDisabledTest.php');
