import {writeFile} from 'node:fs/promises'
import {expect, test, type APIRequestContext, type APIResponse, type Page, type Response} from '@playwright/test'

declare global {
  interface Window {
    referenceFixture: {
      load: (content: unknown) => void
      exportDocument: () => Promise<string>
    }
  }
}

const canonicalRange = 'D2:D4'

async function createBook(request: APIRequestContext): Promise<{id: string; name: string; driveId: string}> {
  const created = await request.post('/api/test/reference', {headers: {'X-Fixture-Actor': '1'}})
  expect(created.ok(), await created.text()).toBe(true)
  const body = await created.json()
  return {id: String(body.id), name: String(body.name), driveId: String(body.drive_id)}
}

async function access(request: APIRequestContext, node: string, role: 'reader' | 'previewer' | 'none'): Promise<void> {
  const response = await request.post('/api/test/reference-access', {headers: {'X-Fixture-Actor': '1'}, data: {node, role}})
  expect(response.ok(), await response.text()).toBe(true)
}

function office(node: string, sheet = 'detail', extra = ''): string {
  return `/office/workbooks/${node}/sheets/${sheet}?range=${encodeURIComponent(canonicalRange)}${extra}`
}

async function openText(page: Page, node: string, actor: string, extension: boolean): Promise<void> {
  await page.goto(`/?actor=${actor}&node=${node}&sheet=detail&range=${encodeURIComponent(canonicalRange)}&extension=${extension ? '1' : '0'}&insert=${extension ? '1' : '0'}`)
  await expect(page.locator('[data-reference-fixture]')).toHaveAttribute('data-extension', extension ? 'on' : 'off')
  await expect(page.locator('[data-reference-fixture]')).toHaveAttribute('data-viewer', 'vaulter/univer')
}

test('a text-only reader sees no book title or values; a book reader sees the fixed range', async ({page, request}) => {
  const book = await createBook(request)
  const node = book.id
  const title = book.name
  const denied = await request.get(office(node), {headers: {'X-Fixture-Actor': '2'}})
  expect(denied.status()).toBe(404)
  const deniedBody = await denied.text()
  expect(deniedBody).toContain('Unavailable')
  expect(deniedBody).not.toContain(title)
  expect(deniedBody).not.toContain('20|15|')

  const allowed = await request.get(office(node), {headers: {'X-Fixture-Actor': '1', Accept: 'application/json'}})
  expect(allowed.ok(), await allowed.text()).toBe(true)
  const revealed = await allowed.json()
  expect(revealed.title).toBe(title)
  expect(revealed.cells.map((cell: {value: unknown}) => cell.value ?? '').join('|')).toBe('20|15|')

  await openText(page, node, '2', true)
  await expect(page.locator('[data-workbook-unavailable]')).toBeVisible()
  await expect(page.locator('[data-workbook-title]')).toHaveCount(0)
  await expect(page.locator('[data-workbook-values]')).toHaveCount(0)
  await expect(page.locator('[data-editor]')).toContainText('Lesson 7')
  await expect(page.locator('[data-editor]')).toContainText(canonicalRange)
  const hidden = await page.locator('[data-document]').innerText()
  expect(hidden).toContain(`range=${encodeURIComponent(canonicalRange)}`)
  expect(hidden).not.toContain(title)
  expect(hidden).not.toContain('"value"')

  await openText(page, node, '1', true)
  await expect(page.locator('[data-workbook-values]')).toHaveText('20|15|')
  await expect(page.locator('[data-workbook-title]')).toHaveText(title)
})

test('a deleted sheet, a revoked export and an export ban stay neutral', async ({page, request}) => {
  const book = await createBook(request)
  const node = book.id
  const title = book.name
  const missing = await request.get(office(node, 'missing'), {headers: {'X-Fixture-Actor': '1', Accept: 'application/json'}})
  expect(missing.status()).toBe(404)
  const missingBody = await missing.text()
  expect(missingBody).not.toContain(title)
  expect(missingBody).not.toContain('20')

  await access(request, node, 'reader')
  const exported = await request.get(`${office(node)}&export=1`, {headers: {'X-Fixture-Actor': '2', Accept: 'application/json'}})
  expect(exported.ok(), await exported.text()).toBe(true)
  expect((await exported.json()).title).toBe(title)

  await access(request, node, 'none')
  const revoked = await request.get(`${office(node)}&export=1`, {headers: {'X-Fixture-Actor': '2', Accept: 'application/json'}})
  expect(revoked.status()).toBe(404)
  const revokedBody = await revoked.text()
  expect(revokedBody).not.toContain(title)
  expect(revokedBody).not.toContain('20')

  await access(request, node, 'previewer')
  const preview = await request.get(office(node), {headers: {'X-Fixture-Actor': '2', Accept: 'application/json'}})
  expect(preview.ok(), await preview.text()).toBe(true)
  expect((await preview.json()).cells.map((cell: {value: unknown}) => cell.value ?? '').join('|')).toBe('20|15|')
  const banned = await request.get(`${office(node)}&export=1`, {headers: {'X-Fixture-Actor': '2', Accept: 'application/json'}})
  expect(banned.status()).toBe(404)
  expect(await banned.text()).not.toContain(title)

  await openText(page, node, '2', true)
  await expect(page.locator('[data-workbook-values]')).toHaveText('20|15|')
  await access(request, node, 'none')
  await page.waitForFunction(() => typeof window.referenceFixture?.exportDocument === 'function')
  expect(await page.evaluate(() => window.referenceFixture.exportDocument())).toBe('Unavailable')
  await expect(page.locator('[data-export]')).toHaveText('Unavailable')
  const saved = await page.locator('[data-document]').innerText()
  expect(saved).toContain('D2%3AD4')
  expect(saved).not.toContain(title)
})

test('an open reference reacts to Download and View revocation and keeps its saved physical link', async ({page, request}, testInfo) => {
  const {id: node, name: title, driveId} = await createBook(request)
  const range = 'E2:E3'
  const label = 'Бюджетная строка'
  const href = `https://fixture.example/office/workbooks/${node}/sheets/detail?range=E2%3AE3`
  const rangePath = `/api/vaulter-sheets/v1/workbooks/${node}/ranges`
  const participant = {Accept: 'application/json', 'X-Fixture-Actor': '2'}
  const owner = {...participant, 'X-Fixture-Actor': '1'}
  const rangeUrl = (purpose: 'preview' | 'export' | 'other') => `${rangePath}?sheet_id=detail&range=E2%3AE3&fields=value&purpose=${purpose}`
  const matchesRange = (purpose: 'preview' | 'export') => (url: string | URL) => {
    const parsed = new URL(url)
    return parsed.pathname === rangePath && parsed.searchParams.get('purpose') === purpose
  }
  const headers: Record<string, {url: string; status: number; cacheControl: string | undefined; purpose: string | undefined}> = {}
  const record = (step: string, response: APIResponse | Response, purpose: string, status: 200 | 404 | 422) => {
    const received = response.headers()
    headers[step] = {
      url: response.url(), status: response.status(),
      cacheControl: received['cache-control'], purpose: received['vaulter-workbook-purpose'],
    }
    expect(response.status()).toBe(status)
    expect(received['cache-control']).toMatch(/\bno-store\b/)
    if (status === 200) {
      expect(received['cache-control']).toMatch(/\bprivate\b/)
      expect(received['vaulter-workbook-purpose']).toBe(purpose)
    } else {
      expect(received['vaulter-workbook-purpose']).toBeUndefined()
    }
  }
  const expectRangeDenied = async (step: string, response: Response, purpose: 'preview' | 'export') => {
    record(step, response, purpose, 404)
    // The browser reader returns at the headers on denial. Read the error contract
    // through the API client, which buffers the full response even on HTTP errors.
    const denied = await request.get(response.url(), {headers: participant, timeout: 10_000})
    expect(denied.status()).toBe(404)
    expect(denied.headers()['content-type']).toContain('application/problem+json')
    const body = await denied.text()
    expect(JSON.parse(body)).toMatchObject({code: 'resource_unavailable'})
    expect(body).not.toMatch(/450|390/)
    expect(body).not.toContain(title)
  }
  const preview = page.locator('[data-workbook-preview]')
  const link = page.locator('[data-editor] a')
  const expectLink = async () => {
    await expect(link).toHaveAttribute('href', href)
    await expect(link).toHaveText(label)
  }
  const expectNoPreview = async () => {
    await expect(preview.locator('[data-workbook-title]')).toHaveCount(0)
    await expect(preview.locator('[data-workbook-values]')).toHaveCount(0)
    await expect(page.locator('[data-editor]')).not.toContainText(title)
    await expect(page.locator('[data-editor]')).not.toContainText(/450|390/)
    await expectLink()
  }
  const signalAccess = (nodeId?: string) => page.evaluate(nodeId => {
    window.dispatchEvent(new CustomEvent('vaulter-sheets:reference-access-changed', {detail: {nodeId}}))
  }, nodeId)
  const readBrowserExport = () => page.evaluate(() => window.referenceFixture.exportDocument())

  try {
    await access(request, node, 'reader')
    const initialPreview = page.waitForResponse(response => matchesRange('preview')(response.url()))
    await page.goto(`/?actor=2&node=${node}&sheet=detail&range=${encodeURIComponent(range)}&extension=1&insert=1&reader=api`)
    const allowed = await initialPreview
    record('view-and-download-preview', allowed, 'preview', 200)
    expect((await allowed.json()).data[0].cells.map((cell: {value: unknown}) => cell.value)).toEqual([450, 390])
    await expect(preview.locator('[data-workbook-title]')).toHaveText(title)
    await expect(preview.locator('[data-workbook-values]')).toHaveText('450|390')
    await expectLink()
    const initialExport = page.waitForResponse(response => matchesRange('export')(response.url()))
    expect(await readBrowserExport()).toBe(`${title}|450|390`)
    record('view-and-download-export', await initialExport, 'export', 200)
    const invalidRange = await request.get(rangeUrl('other'), {headers: participant})
    record('invalid-purpose', invalidRange, 'other', 422)
    expect(await invalidRange.json()).toMatchObject({code: 'invalid_command'})

    const saved = JSON.parse(await page.locator('[data-document]').innerText())
    expect(saved.content[0]).toMatchObject({
      attrs: {blockId: 'budget-reference'},
      content: [{type: 'text', text: label, marks: [{type: 'link', attrs: {href}}]}],
    })
    expect(JSON.stringify(saved)).not.toMatch(/450|390/)
    expect(JSON.stringify(saved)).not.toContain(title)
    const created = await request.post(`/api/vaulter/v1/drives/${driveId}/documents`, {
      headers: owner, data: {name: 'Budget notes', type: 'vaulter/rich-text', content: saved},
    })
    expect(created.status(), await created.text()).toBe(201)
    const textId = String((await created.json()).data.id)
    await access(request, textId, 'reader')
    const stored = await request.get(`/api/vaulter/v1/documents/${textId}/content`, {headers: participant})
    expect(stored.ok(), await stored.text()).toBe(true)
    const persisted = (await stored.json()).data.content
    expect(persisted).toMatchObject(saved)

    await access(request, node, 'previewer')
    const previewOnly = await request.get(rangeUrl('preview'), {headers: participant})
    record('preview-only-preview', previewOnly, 'preview', 200)
    expect((await previewOnly.json()).data[0].cells.map((cell: {value: unknown}) => cell.value)).toEqual([450, 390])
    const noDownload = page.waitForResponse(response => matchesRange('export')(response.url()))
    expect(await readBrowserExport()).toBe('Unavailable')
    await expectRangeDenied('preview-only-export', await noDownload, 'export')
    await expect(preview.locator('[data-workbook-values]')).toHaveText('450|390')

    await access(request, node, 'none')
    const held = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const previewRoute = matchesRange('preview')
    await page.route(previewRoute, async route => {
      held.resolve()
      await release.promise
      await route.continue()
    }, {times: 1})
    const revokedPreview = page.waitForResponse(response => previewRoute(response.url()))
    try {
      await signalAccess(node)
      await held.promise
      await expect(preview).toHaveAttribute('data-state', 'loading')
      await expectNoPreview()
    } finally {
      release.resolve()
    }
    await expectRangeDenied('no-view-preview', await revokedPreview, 'preview')
    await expect(preview.locator('[data-workbook-unavailable]')).toBeVisible()
    await expectNoPreview()

    const revokedExport = page.waitForResponse(response => matchesRange('export')(response.url()))
    expect(await readBrowserExport()).toBe('Unavailable')
    await expectRangeDenied('no-view-export', await revokedExport, 'export')
    const read = await request.post('/api/vaulter-ai/v1/operations', {
      headers: participant,
      data: {version: 1, operation: 'office.read', input: {resource_id: textId, selector: {kind: 'text_block', block_id: 'budget-reference'}}},
    })
    expect(read.ok(), await read.text()).toBe(true)
    const payload = await read.json()
    expect(payload).toMatchObject({
      ok: true,
      result: {
        data: {
          kind: 'text_block',
          block_id: 'budget-reference',
          segments: [{text: label, marks: ['link']}],
        },
      },
    })
    const officeBlock = payload.result.data
    expect(JSON.stringify(officeBlock)).not.toContain(title)
    expect(JSON.stringify(officeBlock)).not.toMatch(/450|390/)
    expect(JSON.parse(await page.locator('[data-document]').innerText())).toEqual(saved)

    await access(request, node, 'reader')
    const bookUrl = `/api/vaulter-sheets/v1/workbooks/${node}`
    const head = await request.get(bookUrl, {headers: owner})
    expect(head.ok(), await head.text()).toBe(true)
    const inserted = await request.post(`${bookUrl}/commands`, {
      headers: {...owner, 'If-Match': head.headers().etag ?? ''},
      data: {
        command_id: 'budget-insert-before-row-2',
        expected_generation: (await head.json()).data.marker.generation,
        policy: 'exact_base',
        commands: [{kind: 'insert_row_before', sheet_id: 'detail', row: 2, count: 1}],
      },
    })
    expect(inserted.ok(), await inserted.text()).toBe(true)

    const restoredPreview = page.waitForResponse(response => matchesRange('preview')(response.url()))
    await signalAccess()
    record('restored-preview', await restoredPreview, 'preview', 200)
    await expect(preview.locator('[data-workbook-values]')).toHaveText('|450')
    await expect(preview.locator('[data-workbook-title]')).toHaveText(title)
    await expectLink()
    expect(JSON.parse(await page.locator('[data-document]').innerText())).toEqual(saved)
  } finally {
    const headersPath = testInfo.outputPath('reference-response-headers.json')
    await writeFile(headersPath, JSON.stringify(headers, null, 2) + '\n')
    await testInfo.attach('reference-response-headers', {
      path: headersPath, contentType: 'application/json',
    })
  }
})

test('a base editor keeps the fixed coordinates, which show the new cells after a row insert', async ({page, request}) => {
  const book = await createBook(request)
  const node = book.id
  const title = book.name
  await openText(page, node, '1', true)
  await expect(page.locator('[data-workbook-values]')).toHaveText('20|15|')
  const saved = await page.locator('[data-document]').innerText()
  expect(saved).toContain(`"text":"${canonicalRange}"`)
  expect(saved).toContain('D2%3AD4')
  expect(saved).not.toContain(title)

  const head = await request.get(`/api/vaulter-sheets/v1/workbooks/${node}`, {headers: {'X-Fixture-Actor': '1', Accept: 'application/json'}})
  expect(head.ok(), await head.text()).toBe(true)
  const inserted = await request.post(`/api/vaulter-sheets/v1/workbooks/${node}/commands`, {
    headers: {'X-Fixture-Actor': '1', 'If-Match': head.headers().etag ?? '', Accept: 'application/json'},
    data: {
      command_id: 'insert-before-row-2',
      expected_generation: (await head.json()).data.marker.generation,
      policy: 'exact_base',
      commands: [{kind: 'insert_row_before', sheet_id: 'detail', row: 2, count: 1}],
    },
  })
  expect(inserted.ok(), await inserted.text()).toBe(true)

  await page.goto(`/?actor=1&node=${node}&extension=0&insert=0`)
  await page.waitForFunction(() => typeof window.referenceFixture?.load === 'function')
  await page.evaluate(json => window.referenceFixture.load(JSON.parse(json)), saved)
  await expect(page.locator('[data-editor] a')).toHaveAttribute('href', /range=D2(?::|%3A)D4/)
  await expect(page.locator('[data-editor]')).toContainText(canonicalRange)
  await expect(page.locator('[data-workbook-preview]')).toHaveCount(0)
  const reopened = await page.locator('[data-document]').innerText()
  expect(reopened).toContain('D2%3AD4')
  expect(reopened).not.toContain('D3%3AD5')

  await page.goto(`/?actor=1&node=${node}&extension=1&insert=0`)
  await page.waitForFunction(() => typeof window.referenceFixture?.load === 'function')
  await page.evaluate(json => window.referenceFixture.load(JSON.parse(json)), saved)
  await expect(page.locator('[data-workbook-values]')).not.toHaveText('20|15|')
  await expect(page.locator('[data-editor]')).toContainText(canonicalRange)
  expect(await page.locator('[data-document]').innerText()).toContain('D2%3AD4')
})

test('semantic totals follow the working budget, retain the approved checkpoint and disappear together on revocation', async ({page, request}) => {
  const {id} = await createBook(request)
  const url = `/api/vaulter-sheets/v1/workbooks/${id}`
  const headers = {'X-Fixture-Actor': '1', Accept: 'application/json'}
  async function change(command_id: string, commands: unknown[]) {
    const head = await request.get(url, {headers})
    const update = await request.post(`${url}/commands`, {
      headers: {...headers, 'If-Match': head.headers().etag},
      data: {command_id, policy: 'exact_base', expected_generation: (await head.json()).data.marker.generation, commands},
    })
    expect(update.ok(), await update.text()).toBe(true)
  }
  await change('reviewed-price', [
    {kind: 'insert_row_before', sheet_id: 'detail', row: 3, count: 1},
    {kind: 'set_number', sheet_id: 'detail', row: 4, column: 3, expected: {number: 5}, value: 7},
  ])
  const pinned = await request.post(`/api/vaulter/v1/documents/${id}/revisions`, {headers, data: {label: 'Reviewed'}})
  expect(pinned.ok(), await pinned.text()).toBe(true)
  const revision = String((await pinned.json()).data.id)
  await change('working-price', [{kind: 'set_number', sheet_id: 'detail', row: 4, column: 3, expected: {number: 7}, value: 8}])
  await access(request, id, 'reader')
  const live = `https://fixture.example/office/workbooks/${id}/tables/budget?rows=total&cols=amount&sheet=summary`
  await page.goto(`/?actor=2&node=${id}&extension=1&insert=0&reader=api`)
  await page.waitForFunction(() => typeof window.referenceFixture?.load === 'function')
  await page.evaluate(hrefs => window.referenceFixture.load({
    type: 'doc', content: hrefs.map((href, i) => ({type: 'paragraph', content: [{
      type: 'text', text: i ? 'Reviewed' : 'Working', marks: [{type: 'link', attrs: {href}}],
    }]})),
  }), [live, `${live}&rev=${revision}`])
  await expect(page.locator('[data-workbook-values]')).toHaveText(['44', '41'])
  await expect(page.locator('[data-workbook-mode]')).toContainText(['Current workbook', 'Pinned revision'])
  await expect(page.locator('[data-workbook-pinned]')).toHaveAttribute('data-revision-id', revision)
  await access(request, id, 'none')
  await page.evaluate(nodeId => window.dispatchEvent(new CustomEvent('vaulter-sheets:reference-access-changed', {detail: {nodeId}})), id)
  await expect(page.locator('[data-workbook-unavailable]')).toHaveCount(2)
  await expect(page.locator('[data-workbook-values]')).toHaveCount(0)
  expect(await page.evaluate(() => window.referenceFixture.exportDocument())).toBe('Unavailable\nUnavailable')
})
