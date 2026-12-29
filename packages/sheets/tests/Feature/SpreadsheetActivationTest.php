<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Tests\Feature;

use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Orchestra\Testbench\Attributes\WithConfig;
use Packman\Doctor\Contracts\DoctorCheck;
use Vaulter\Contracts\Routing\RouteLabelSource;
use Vaulter\Documents\Types\DocumentTypeRegistry;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Kernel;
use Vaulter\Sheets\Doctor\SheetsConfigurationCheck;
use Vaulter\Sheets\Http\SheetsRouteLabelSource;
use Vaulter\Sheets\Tests\TestCase;
use Vaulter\Sheets\Types\SpreadsheetDocumentType;
use Vaulter\Testing\Fixtures\TestUser;

final class SpreadsheetActivationTest extends TestCase
{
    use RefreshDatabase;

    #[WithConfig('vaulter.modules.sheets', false, defer: false)]
    public function test_installed_but_disabled_module_leaves_rich_text_editable(): void
    {
        $this->assertFalse(app(DocumentTypeRegistry::class)->has(SpreadsheetDocumentType::KEY));
        $this->assertArrayNotHasKey('vaulter-sheets:doctor-runtime', Artisan::all());
        $this->assertSame([], array_values(array_filter(
            app(Kernel::class)->extensions()->resolve(DoctorCheck::class),
            static fn (object $check): bool => $check instanceof SheetsConfigurationCheck,
        )));
        $this->assertSame([], array_values(array_filter(
            app(Kernel::class)->extensions()->resolve(RouteLabelSource::class),
            static fn (object $source): bool => $source instanceof SheetsRouteLabelSource,
        )));

        $url = $this->documentsUrl();
        $this->postJson($url, ['name' => 'Budget', 'type' => SpreadsheetDocumentType::KEY])
            ->assertUnprocessable()->assertJsonPath('code', 'unknown_document_type');
        $this->assertDatabaseMissing('v_documents', ['type' => SpreadsheetDocumentType::KEY]);
        $this->assertTextRoundTrip($url);
    }

    public function test_auto_activation_supports_snapshot_and_rich_text_without_realtime(): void
    {
        $this->assertTrue(app(DocumentTypeRegistry::class)->has(SpreadsheetDocumentType::KEY));
        $this->assertArrayHasKey('vaulter-sheets:doctor-runtime', Artisan::all());
        $url = $this->documentsUrl();
        $id = $this->postJson($url, ['name' => 'Budget', 'type' => SpreadsheetDocumentType::KEY])
            ->assertCreated()->assertJsonPath('data.presentation.capabilities.collaborative', false)
            ->json('data.id');
        $this->assertDatabaseHas('v_documents', ['node_id' => $id, 'write_mode' => 'snapshot']);
        $this->getJson('/api/vaulter-sheets/v1/workbooks/'.$id)->assertOk()
            ->assertJsonPath('data.workbook.format_version', 2);
        $this->assertTextRoundTrip($url);
    }

    private function documentsUrl(): string
    {
        $this->actingAs((new TestUser)->forceFill(['id' => 1]));
        $drive = Vaulter::drive(DriveTestHelpers::host())->model()->getKey();

        return V1::url('drives/'.$drive.'/documents');
    }

    private function assertTextRoundTrip(string $url): void
    {
        $id = $this->postJson($url, ['name' => 'Notes', 'type' => 'vaulter/rich-text'])
            ->assertCreated()->json('data.id');
        $contentUrl = V1::url('documents/'.$id.'/content');
        $tag = $this->getJson($contentUrl)->assertOk()->headers->get('ETag');
        $paragraph = ['type' => 'paragraph', 'content' => [['type' => 'text', 'text' => 'Saved note']]];
        $this->putJson($contentUrl, ['content' => ['type' => 'doc', 'content' => [$paragraph]]], ['If-Match' => $tag])
            ->assertOk();
        $this->getJson($contentUrl)->assertOk()->assertJsonPath('data.content.content.0.content.0.text', 'Saved note');
    }
}
