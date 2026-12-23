import {Editor, type JSONContent} from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {mount as mountVue, flushPromises} from '@vue/test-utils'
import {
  buildWorkbookReferenceUrl,
  classifyWorkbookReference,
  createWorkbookRangeReader,
  exportWorkbookReferences,
  isSemanticTarget,
  parseWorkbookReference,
  resolveWorkbookNavigation,
  WorkbookPreview,
  WorkbookReference,
  type WorkbookRangeReader,
  type WorkbookRangeRequest,
  type WorkbookRangeResult,
  type WorkbookSemanticTarget,
} from '../src/index'

const location = {origin: 'https://fixture.example', pathPrefix: '/office/workbooks'}
const target = {nodeId: 'n1', sheetId: 's1', range: 'D2:D4'}
const canonical = 'https://fixture.example/office/workbooks/n1/sheets/s1?range=D2%3AD4'
const title = 'Secret Budget Title'

function cells(values: Array<number | null>) {
  return values.map((value, index) => ({a1: `D${index + 2}`, value}))
}

function reader(impl: WorkbookRangeReader): WorkbookRangeReader {
  return vi.fn(impl)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return {promise, resolve}
}

function mount(extensions: Editor['options']['extensions'], content?: JSONContent | string): Editor {
  const element = document.createElement('div')
  document.body.append(element)
  return new Editor({element, extensions, content})
}

const editors: Editor[] = []

afterEach(() => {
  while (editors.length) editors.pop()?.destroy()
  document.body.replaceChildren()
})

async function shown(selector: string): Promise<Element> {
  let found: Element | null = null
  await vi.waitFor(() => {
    found = document.querySelector(selector)
    expect(found).not.toBeNull()
  })
  return found!
}

describe('workbook reference url', () => {
  it('stores the canonical https link and reads the same fixed coordinates back', () => {
    expect(buildWorkbookReferenceUrl(location, target)).toBe(canonical)
    expect(parseWorkbookReference(canonical, location)).toEqual(target)
    expect(parseWorkbookReference('http://fixture.example/office/workbooks/n1/sheets/s1?range=D2:D4', location)).toBeNull()
    expect(parseWorkbookReference('https://user:pass@fixture.example/office/workbooks/n1/sheets/s1?range=D2:D4', location)).toBeNull()
    expect(parseWorkbookReference('https://fixture.example./office/workbooks/n1/sheets/s1?range=D2:D4', location)).toBeNull()
    expect(parseWorkbookReference('javascript:alert(1)', location)).toBeNull()
  })
})

describe('WorkbookReference', () => {
  it('keeps an ordinary link mark and does not cache the preview in the document', async () => {
    const readRange = reader(async () => ({status: 'ready', title, cells: cells([20, 15, null])}))
    const editor = mount([StarterKit, WorkbookReference.configure({...location, readRange})])
    editors.push(editor)
    editor.commands.insertContent('Lesson 7 ')
    expect(editor.commands.insertWorkbookReference(target)).toBe(true)
    const saved = editor.getJSON()
    const linked = textNodes(saved).find(node => node.marks?.some(mark => mark.type === 'link'))
    expect(linked).toMatchObject({type: 'text', text: 'D2:D4', marks: [{type: 'link', attrs: {href: canonical}}]})
    expect(linked?.marks?.map(mark => mark.type)).toEqual(['link'])
    expect(JSON.stringify(saved)).not.toContain('workbookReference')
    expect(JSON.stringify(saved)).not.toContain(title)
    expect(JSON.stringify(saved)).not.toContain('20')

    expect((await shown('[data-workbook-values]')).textContent).toBe('20|15|')
    expect(document.querySelector('[data-workbook-title]')?.textContent).toBe(title)
    expect(JSON.stringify(editor.getJSON())).toBe(JSON.stringify(saved))
    expect(readRange).toHaveBeenCalledWith({...target, purpose: 'preview'})
    expect(editor.getHTML()).toContain(`href="${canonical}"`)
    expect(editor.getHTML()).not.toContain(title)
  })

  it('keeps the same physical coordinates after a row insertion and shows the new values', async () => {
    let inserted = false
    const readRange = reader(async () => ({status: 'ready', cells: cells(inserted ? [null, 20, 15] : [20, 15, null])}))
    const editor = mount([StarterKit, WorkbookReference.configure({...location, readRange})])
    editors.push(editor)
    editor.commands.insertWorkbookReference(target)
    expect((await shown('[data-workbook-values]')).textContent).toBe('20|15|')
    const before = editor.getJSON()
    editors.splice(editors.indexOf(editor), 1)
    editor.destroy()
    document.body.replaceChildren()

    inserted = true
    const reopened = mount([StarterKit, WorkbookReference.configure({...location, readRange})], before)
    editors.push(reopened)
    expect((await shown('[data-workbook-values]')).textContent).toBe('|20|15')
    const after = reopened.getJSON()
    expect(JSON.stringify(after)).toBe(JSON.stringify(before))
    expect(textOf(after)).toContain('D2:D4')
    expect(JSON.stringify(after)).not.toContain('D3%3AD5')
    expect(JSON.stringify(after)).not.toContain('D3:D5')
  })

  it('shows one neutral state for a denied book, a deleted sheet and an invalid address', async () => {
    const readRange = reader(async (request: WorkbookRangeRequest) => {
      if (!isSemanticTarget(request) && request.sheetId === 'missing') return {status: 'unavailable', title, cells: cells([20])} as never
      return {status: 'unavailable'}
    })
    const editor = mount([StarterKit, WorkbookReference.configure({...location, readRange})], {
      type: 'doc',
      content: [{type: 'paragraph', content: [
        {type: 'text', text: 'Lesson 7 '},
        {type: 'text', text: 'D2:D4', marks: [{type: 'link', attrs: {href: canonical}}]},
        {type: 'text', text: 'gone', marks: [{type: 'link', attrs: {href: canonical.replace('/sheets/s1?', '/sheets/missing?')}}]},
        {type: 'text', text: 'bad', marks: [{type: 'link', attrs: {href: canonical.replace('range=D2%3AD4', 'range=DROP')}}]},
        {type: 'text', text: 'web', marks: [{type: 'link', attrs: {href: 'https://example.com/notes'}}]},
      ]}],
    })
    editors.push(editor)
    await vi.waitFor(() => expect(document.querySelectorAll('[data-workbook-unavailable]')).toHaveLength(3))
    expect(document.querySelector('[data-workbook-title]')).toBeNull()
    expect(document.querySelector('[data-workbook-values]')).toBeNull()
    expect(document.body.textContent).toContain('Lesson 7')
    expect(document.body.textContent).not.toContain(title)
    expect(document.body.textContent).not.toContain('20')
    expect(readRange).toHaveBeenCalledTimes(2)
    expect(readRange).not.toHaveBeenCalledWith(expect.objectContaining({sheetId: 's1', range: 'DROP'}))
  })

  it('re-checks access on export and leaves the saved link for a base editor', async () => {
    let allowed = true
    let exportable = true
    const readRange = reader(async request => {
      if (!allowed || (request.purpose === 'export' && !exportable)) return {status: 'unavailable'}
      return {status: 'ready', title, cells: cells([20, 15, null])}
    })
    const editor = mount([StarterKit, WorkbookReference.configure({...location, readRange})])
    editors.push(editor)
    editor.commands.insertWorkbookReference(target)
    await shown('[data-workbook-values]')
    const saved = editor.getJSON()

    const revealed = await exportWorkbookReferences(saved, location, readRange)
    expect(revealed).toEqual([{
      href: canonical, text: 'D2:D4', status: 'ready', nodeId: 'n1', sheetId: 's1', range: 'D2:D4', title, cells: cells([20, 15, null]),
    }])
    expect(readRange).toHaveBeenCalledWith(expect.objectContaining({purpose: 'export'}))

    exportable = false
    const banned = await exportWorkbookReferences(saved, location, readRange)
    expect(banned).toEqual([{href: canonical, text: 'D2:D4', status: 'unavailable', nodeId: 'n1', sheetId: 's1', range: 'D2:D4'}])
    expect(JSON.stringify(banned)).not.toContain(title)
    expect(JSON.stringify(banned)).not.toContain('20')

    allowed = false
    const revoked = await exportWorkbookReferences(structuredClone(saved), location, readRange)
    expect(revoked[0]).toMatchObject({status: 'unavailable'})
    expect(revoked[0]).not.toHaveProperty('cells')
    expect(revoked[0]).not.toHaveProperty('title')
    expect(saved).toEqual(editor.getJSON())
    editors.splice(editors.indexOf(editor), 1)
    editor.destroy()
    document.body.replaceChildren()

    const base = mount([StarterKit], saved)
    editors.push(base)
    const loaded = base.getJSON()
    expect(textNodes(loaded).some(node => node.text === 'D2:D4' && node.marks?.some(mark => mark.type === 'link' && mark.attrs?.href === canonical))).toBe(true)
    expect(document.querySelector('[data-workbook-preview]')).toBeNull()
    base.commands.insertContent(' kept')
    const reopened = base.getJSON()
    expect(JSON.stringify(reopened)).toContain(canonical)
    expect(JSON.stringify(reopened)).toContain('D2:D4')
    expect(JSON.stringify(reopened)).not.toContain(title)
  })
})

describe('createWorkbookRangeReader', () => {
  it('reads calculated cells and treats a failed or export-forbidden response as neutral', async () => {
    const fetchImpl = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify({data: [{cells: [{a1: 'D2', value: 20, formula: '=B2*C2'}]}]}), {status: 200}))
    const readRange = createWorkbookRangeReader({fetch: fetchImpl, canExport: () => false})
    expect(await readRange({...target, purpose: 'preview'})).toEqual({status: 'ready', cells: [{a1: 'D2', value: 20}]})
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const url = String(fetchImpl.mock.calls[0]?.[0])
    expect(url).toBe('/api/vaulter-sheets/v1/workbooks/n1/ranges?sheet_id=s1&range=D2%3AD4&fields=value%2Cdisplay_text%2Cnumber_format&purpose=preview')
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({cache: 'no-store'})
    expect(url).not.toContain('fixture.example')
    expect(await readRange({...target, purpose: 'export'})).toEqual({status: 'unavailable'})
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({code: 'resource_unavailable', title}), {status: 404}))
    const denied = createWorkbookRangeReader({fetch: fetchImpl, canExport: () => true})
    expect(await denied({...target, purpose: 'export'})).toEqual({status: 'unavailable'})

    fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({title, data: [{cells: [{a1: 'D2', value: 20}]}]}), {status: 200}))
    const withTitle = createWorkbookRangeReader({fetch: fetchImpl})
    expect(await withTitle({...target, purpose: 'preview'})).toEqual({status: 'ready', title, cells: [{a1: 'D2', value: 20}]})
  })

  it('requires an explicit export response from the server', async () => {
    const body = JSON.stringify({title, data: [{cells: [{a1: 'D2', value: 20}]}]})
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(body))
      .mockResolvedValueOnce(new Response(body, {headers: {'Vaulter-Workbook-Purpose': 'preview'}}))
      .mockResolvedValueOnce(new Response(body, {headers: {'Vaulter-Workbook-Purpose': 'export'}}))
    const readRange = createWorkbookRangeReader({fetch: fetchImpl})
    const request = {...target, purpose: 'export'} as const
    expect(await readRange(request)).toEqual({status: 'unavailable'})
    expect(await readRange(request)).toEqual({status: 'unavailable'})
    expect(await readRange(request)).toEqual({status: 'ready', title, cells: [{a1: 'D2', value: 20}]})
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('&purpose=export')
  })

  it.each(['preview', 'export'] as const)('reauthorizes %s after awaiting a host title', async purpose => {
    const titleRead = deferred<string>()
    const body = JSON.stringify({data: [{cells: [{a1: 'D2', value: 20}]}]})
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(body, {headers: {'Vaulter-Workbook-Purpose': purpose}}))
      .mockResolvedValueOnce(new Response(null, {status: 404}))
    const readTitle = vi.fn(() => titleRead.promise)
    const readRange = createWorkbookRangeReader({fetch: fetchImpl, readTitle})
    const request = {...target, purpose}
    const pending = readRange(request)
    await vi.waitFor(() => expect(readTitle).toHaveBeenCalledWith(target.nodeId, request))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    titleRead.resolve(title)
    expect(await pending).toEqual({status: 'unavailable'})
    expect(fetchImpl.mock.calls[1]).toEqual(fetchImpl.mock.calls[0])
  })

  it.each([
    {purpose: 'preview', contentType: 'text/html', body: '<html>Sign in</html>'},
    {purpose: 'export', contentType: 'text/html', body: '<html>Sign in</html>'},
    {purpose: 'preview', contentType: 'application/json', body: '{"data":{}}'},
  ] as const)('rejects a $purpose response outside the range contract after awaiting a host title ($contentType)', async ({purpose, contentType, body}) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({data: [{cells: [{a1: 'D2', value: 20}]}]}, {headers: {'Vaulter-Workbook-Purpose': purpose}}))
      .mockResolvedValueOnce(new Response(body, {status: 200, headers: {'Content-Type': contentType, 'Vaulter-Workbook-Purpose': purpose}}))
    const readTitle = vi.fn(async () => title)
    const readRange = createWorkbookRangeReader({fetch: fetchImpl, readTitle})
    const request = {...target, purpose}

    expect(await readRange(request)).toEqual({status: 'unavailable'})
    expect(readTitle).toHaveBeenCalledWith(target.nodeId, request)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})

describe('WorkbookPreview', () => {
  it('clears the open widget on access change and discards an older background response', async () => {
    const background = deferred<WorkbookRangeResult>()
    const access = deferred<Response>()
    const ready = {status: 'ready', title, cells: [{a1: 'E2', value: 450}, {a1: 'E3', value: 390}]} as const
    const deniedReader = createWorkbookRangeReader({fetch: () => access.promise})
    const readRange = vi.fn<WorkbookRangeReader>()
      .mockResolvedValueOnce({...ready, cells: [...ready.cells]})
      .mockReturnValueOnce(background.promise)
      .mockImplementation(deniedReader)
    const editor = mount([StarterKit, WorkbookReference.configure({...location, readRange})])
    editors.push(editor)
    editor.commands.insertWorkbookReference({...target, range: 'E2:E3'}, 'Бюджетная строка')
    const preview = await shown('[data-workbook-preview]')
    const expectCleared = () => {
      expect(preview.querySelector('[data-workbook-title]')).toBeNull()
      expect(preview.querySelector('[data-workbook-values]')).toBeNull()
      expect(preview.textContent).not.toMatch(/450|390/)
    }

    expect((await shown('[data-workbook-values]')).textContent).toBe('450|390')
    expect(preview.querySelector('[data-workbook-title]')?.textContent).toBe(title)
    window.dispatchEvent(new CustomEvent('vaulter-sheets:workbook-changed', {detail: {nodeId: target.nodeId}}))
    await flushPromises()
    expect(readRange).toHaveBeenCalledTimes(2)
    expect(preview.querySelector('[data-workbook-values]')?.textContent).toBe('450|390')

    window.dispatchEvent(new CustomEvent('vaulter-sheets:reference-access-changed', {detail: {nodeId: 'unrelated'}}))
    expect(readRange).toHaveBeenCalledTimes(2)
    window.dispatchEvent(new CustomEvent('vaulter-sheets:reference-access-changed', {detail: {nodeId: target.nodeId}}))
    expect(readRange).toHaveBeenCalledTimes(3)
    await flushPromises()
    expect(preview.getAttribute('data-state')).toBe('loading')
    expectCleared()

    access.resolve(new Response(JSON.stringify({code: 'resource_unavailable'}), {status: 404}))
    await shown('[data-workbook-unavailable]')
    background.resolve({...ready, cells: [...ready.cells]})
    await flushPromises()
    expect(preview.getAttribute('data-state')).toBe('unavailable')
    expectCleared()

    editors.pop()?.destroy()
    window.dispatchEvent(new CustomEvent('vaulter-sheets:reference-access-changed', {detail: {}}))
    expect(readRange).toHaveBeenCalledTimes(3)
  })

  it('clears a direct preview while a changed access revision or reader is pending', async () => {
    const pending = deferred<WorkbookRangeResult>()
    const ready: WorkbookRangeResult = {status: 'ready', title, cells: cells([450, 390])}
    const readRange = vi.fn<WorkbookRangeReader>().mockResolvedValueOnce(ready).mockReturnValueOnce(pending.promise)
    const wrapper = mountVue(WorkbookPreview, {props: {target, readRange, accessRevision: 1}})
    try {
      await flushPromises()
      expect(wrapper.get('[data-workbook-values]').text()).toBe('450|390')
      await wrapper.setProps({accessRevision: 'different subject'})
      expect(wrapper.attributes('data-state')).toBe('loading')
      expect(wrapper.find('[data-workbook-title]').exists()).toBe(false)
      expect(wrapper.find('[data-workbook-values]').exists()).toBe(false)
      await wrapper.setProps({readRange: async () => ({status: 'unavailable'})})
      pending.resolve(ready)
      await flushPromises()
      expect(wrapper.attributes('data-state')).toBe('unavailable')
      expect(wrapper.find('[data-workbook-values]').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('renders a formatted mini-table with title, reacts to prop updates, and refreshes on manual/auto events', async () => {
    let currentValue = 20
    const readRange = reader(async req => ({
      status: 'ready',
      title: `${title} (${isSemanticTarget(req) ? req.tableId : req.range})`,
      cells: [{a1: 'D2', value: currentValue}, {a1: 'E2', value: 0.5, format: '0%'}],
    }))
    const wrapper = mountVue(WorkbookPreview, {
      props: {target, invalid: false, readRange},
    })
    await flushPromises()
    expect(wrapper.get('[data-workbook-title]').text()).toBe(`${title} (D2:D4)`)
    expect(wrapper.get('[data-workbook-table] thead').text()).toContain('D')
    expect(wrapper.get('[data-workbook-table] thead').text()).toContain('E')
    expect(wrapper.get('[data-cell="D2"]').text()).toBe('20')
    expect(wrapper.get('[data-cell="E2"]').text()).toBe('50%')

    await wrapper.setProps({target: {...target, range: 'D2:E2'}})
    await flushPromises()
    expect(wrapper.get('[data-workbook-title]').text()).toBe(`${title} (D2:E2)`)

    currentValue = 42
    await wrapper.get('[data-workbook-refresh]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-cell="D2"]').text()).toBe('42')
    expect(wrapper.emitted('refresh')?.length).toBeGreaterThanOrEqual(2)

    currentValue = 99
    window.dispatchEvent(new CustomEvent('vaulter-sheets:workbook-changed', {detail: {nodeId: target.nodeId}}))
    await flushPromises()
    expect(wrapper.get('[data-cell="D2"]').text()).toBe('99')
    wrapper.unmount()
  })

  it('renders formatted displayText values (currency, dates, ;;; hidden) without leaking formulas', async () => {
    const readRange = reader(async () => ({
      status: 'ready',
      title,
      cells: [
        {a1: 'D2', value: 1234.5, displayText: '$1,234.50', numberFormat: '$#,##0.00', formula: '=SUM(A1:A2)'},
        {a1: 'D3', value: 45659, displayText: '2025-01-02', numberFormat: 'yyyy-mm-dd'},
        {a1: 'D4', value: 999, displayText: '', numberFormat: ';;;'},
      ],
    }))
    const wrapper = mountVue(WorkbookPreview, {props: {target, readRange}})
    try {
      await flushPromises()
      expect(wrapper.get('[data-cell="D2"]').text()).toBe('$1,234.50')
      expect(wrapper.get('[data-cell="D2"]').attributes('title')).toBeUndefined()
      expect(wrapper.get('[data-cell="D3"]').text()).toBe('2025-01-02')
      expect(wrapper.get('[data-cell="D4"]').text()).toBe('')
    } finally {
      wrapper.unmount()
    }
  })

  it('supports semantic targets (URL round-trip, default tableId label, reader /references, stale & pinned modes, and export)', async () => {
    const semanticTarget: WorkbookSemanticTarget = {
      kind: 'semantic',
      nodeId: 'n1',
      tableId: 'expenses',
      rowIds: ['r1', 'r2'],
      columnIds: ['col_amt'],
    }
    const pinnedSemanticTarget: WorkbookSemanticTarget = {...semanticTarget, revisionId: 'rev-9'}
    const semanticHref = buildWorkbookReferenceUrl(location, semanticTarget)
    const pinnedHref = buildWorkbookReferenceUrl(location, pinnedSemanticTarget)
    expect(semanticHref).toBe('https://fixture.example/office/workbooks/n1/tables/expenses?rows=r1%2Cr2&cols=col_amt')
    expect(pinnedHref).toBe('https://fixture.example/office/workbooks/n1/tables/expenses?rows=r1%2Cr2&cols=col_amt&rev=rev-9')
    expect(parseWorkbookReference(semanticHref!, location)).toEqual(semanticTarget)
    expect(parseWorkbookReference(pinnedHref!, location)).toEqual(pinnedSemanticTarget)
    expect(classifyWorkbookReference('https://fixture.example/office/workbooks/n1/tables/expenses?rows=r1', location)).toEqual({kind: 'invalid'})

    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          status: 'resolved',
          pinned: true,
          revision_id: 'rev-9',
          cells: [{a1: 'B2', value: 120, display_text: '$120.00', number_format: '$#,##0.00', formula: '=A2*2', row_id: 'r1', column_id: 'col_amt'}],
        },
      }), {status: 200, headers: {'Vaulter-Workbook-Purpose': 'preview'}}))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          status: 'stale',
          stale_reason: 'row_deleted',
          missing_row_ids: ['r2'],
          missing_column_ids: [],
        },
      }), {status: 200, headers: {'Vaulter-Workbook-Purpose': 'export'}}))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: [{cells: [{a1: 'D2', value: 20, display_text: '20.0'}]}],
      }), {status: 200, headers: {'Vaulter-Workbook-Purpose': 'preview'}}))

    const httpReader = createWorkbookRangeReader({fetch: fetchImpl})
    const pinnedRead = await httpReader({...pinnedSemanticTarget, purpose: 'preview'})
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      '/api/vaulter-sheets/v1/workbooks/n1/references?table_id=expenses&rows=r1%2Cr2&columns=col_amt&fields=value%2Cdisplay_text%2Cnumber_format&purpose=preview&revision_id=rev-9',
    )
    expect(pinnedRead).toEqual({
      status: 'ready',
      pinned: true,
      revisionId: 'rev-9',
      cells: [{a1: 'B2', value: 120, displayText: '$120.00', numberFormat: '$#,##0.00', format: '$#,##0.00', rowId: 'r1', columnId: 'col_amt'}],
    })

    expect(await httpReader({...semanticTarget, purpose: 'export'})).toEqual({
      status: 'stale',
      staleReason: 'row_deleted',
      missingRowIds: ['r2'],
      missingColumnIds: [],
    })

    expect(await httpReader({...target, revisionId: 'rev-7', purpose: 'preview'})).toEqual({
      status: 'ready',
      pinned: true,
      revisionId: 'rev-7',
      cells: [{a1: 'D2', value: 20, displayText: '20.0'}],
    })
    expect(String(fetchImpl.mock.calls[2]?.[0])).toContain('&revision_id=rev-7')

    const stalePreview = mountVue(WorkbookPreview, {
      props: {
        target: semanticTarget,
        readRange: reader(async () => ({status: 'stale', staleReason: 'row_deleted', missingRowIds: ['r2'], missingColumnIds: []})),
      },
    })
    await flushPromises()
    expect(stalePreview.attributes('data-state')).toBe('stale')
    expect(stalePreview.attributes('data-workbook-stale')).toBe('true')
    expect(stalePreview.attributes('data-stale-reason')).toBe('row_deleted')
    expect(stalePreview.find('[data-workbook-values]').exists()).toBe(false)
    stalePreview.unmount()

    let aclAllowed = true
    const pinnedReader = reader(async () => aclAllowed
      ? {status: 'ready', title, pinned: true, revisionId: 'rev-9', cells: [{a1: 'B2', value: 120, displayText: '$120.00'}]}
      : {status: 'unavailable'})
    const pinnedPreview = mountVue(WorkbookPreview, {props: {target: pinnedSemanticTarget, readRange: pinnedReader}})
    await flushPromises()
    expect(pinnedPreview.attributes('data-workbook-pinned')).toBe('true')
    expect(pinnedPreview.attributes('data-revision-id')).toBe('rev-9')
    expect(pinnedReader).toHaveBeenCalledTimes(1)

    // Pinned previews ignore live workbook edits.
    window.dispatchEvent(new CustomEvent('vaulter-sheets:workbook-changed', {detail: {nodeId: 'n1'}}))
    await flushPromises()
    expect(pinnedReader).toHaveBeenCalledTimes(1)

    // Pinned previews still re-check access changes.
    aclAllowed = false
    window.dispatchEvent(new CustomEvent('vaulter-sheets:reference-access-changed', {detail: {nodeId: 'n1'}}))
    await flushPromises()
    expect(pinnedReader).toHaveBeenCalledTimes(2)
    expect(pinnedPreview.attributes('data-state')).toBe('unavailable')
    pinnedPreview.unmount()

    // Tiptap command default text & exportWorkbookReferences handle semantic targets.
    const editorReader = reader(async req => {
      if (req.revisionId === 'rev-9') return {status: 'ready', title, pinned: true, revisionId: 'rev-9', cells: [{a1: 'B2', value: 120}]}
      return {status: 'stale', staleReason: 'table_deleted', missingRowIds: ['r1', 'r2'], missingColumnIds: ['col_amt']}
    })
    const editor = mount([StarterKit, WorkbookReference.configure({...location, readRange: editorReader})])
    editors.push(editor)
    expect(editor.commands.insertWorkbookReference(semanticTarget)).toBe(true)
    editor.commands.insertContent(' ')
    expect(editor.commands.insertWorkbookReference(pinnedSemanticTarget, 'Pinned Expenses')).toBe(true)
    const docJson = editor.getJSON()
    expect(textNodes(docJson).some(n => n.text === 'expenses' && n.marks?.[0]?.attrs?.href === semanticHref)).toBe(true)
    expect(textNodes(docJson).some(n => n.text === 'Pinned Expenses' && n.marks?.[0]?.attrs?.href === pinnedHref)).toBe(true)

    const exported = await exportWorkbookReferences(docJson, location, editorReader)
    expect(exported).toEqual([
      {
        href: semanticHref,
        text: 'expenses',
        status: 'stale',
        nodeId: 'n1',
        tableId: 'expenses',
        rowIds: ['r1', 'r2'],
        columnIds: ['col_amt'],
        staleReason: 'table_deleted',
        missingRowIds: ['r1', 'r2'],
        missingColumnIds: ['col_amt'],
      },
      {
        href: pinnedHref,
        text: 'Pinned Expenses',
        status: 'ready',
        nodeId: 'n1',
        tableId: 'expenses',
        rowIds: ['r1', 'r2'],
        columnIds: ['col_amt'],
        revisionId: 'rev-9',
        title,
        cells: [{a1: 'B2', value: 120}],
      },
    ])
  })
})

function textNodes(doc: JSONContent): JSONContent[] {
  const found: JSONContent[] = []
  const walk = (node: JSONContent): void => {
    if (node.text) found.push(node)
    node.content?.forEach(walk)
  }
  walk(doc)
  return found
}

function textOf(doc: JSONContent): string {
  return textNodes(doc).map(node => node.text ?? '').join('')
}

it('rechecks the exact semantic checkpoint for navigation and never substitutes live cells', async () => {
  const pinned: WorkbookSemanticTarget = {
    kind: 'semantic', sheetId: 'totals', nodeId: 'book', tableId: 'budget',
    rowIds: ['total'], columnIds: ['amount'], revisionId: 'reviewed',
  }
  const href = buildWorkbookReferenceUrl(location, pinned)!
  expect(parseWorkbookReference(href, location)).toEqual(pinned)
  const cell = {a1: 'B3', value: 41, rowId: 'total', columnId: 'amount'}
  const read = reader(async () => ({status: 'ready', cells: [cell], pinned: true, revisionId: 'reviewed'}))
  expect(await resolveWorkbookNavigation(href, location, read)).toEqual({target: pinned, focus: 'B3'})
  expect(await resolveWorkbookNavigation(href, location, async () => ({status: 'unavailable'}))).toBeNull()
  expect(await resolveWorkbookNavigation(href, location, async () => ({status: 'ready', cells: [cell]}))).toBeNull()
  const wrong = createWorkbookRangeReader({fetch: async () => new Response(JSON.stringify({data: {
    node_id: 'book', sheet_id: 'totals', table_id: 'budget', status: 'resolved', pinned: true,
    revision_id: 'other', cells: [{a1: 'B3', value: 44, row_id: 'total', column_id: 'amount'}],
  }}))})
  expect(await wrong({...pinned, purpose: 'preview'})).toEqual({status: 'unavailable'})
})

it('cancels a pending source opening when the access revision changes', async () => {
  let complete!: () => void
  const opened = vi.fn()
  const navigate = async (current: () => boolean) => {
    await new Promise<void>(resolve => { complete = resolve })
    if (!current()) return false
    opened()
    return true
  }
  const preview = mountVue(WorkbookPreview, {props: {
    target, navigate,
    readRange: reader(async () => ({status: 'ready', cells: cells([41])})),
  }})
  await flushPromises()
  await preview.get('[data-workbook-open]').trigger('click')
  await preview.setProps({accessRevision: 2, readRange: reader(async () => ({status: 'unavailable'}))})
  complete()
  await flushPromises()
  expect(opened).not.toHaveBeenCalled()
  expect(preview.attributes('data-state')).toBe('unavailable')
  preview.unmount()
})

it('shows pending recalculation notice, displays revision date, and defers export when calculationState is pending', async () => {
  const semanticTarget: WorkbookSemanticTarget = {
    kind: 'semantic',
    nodeId: 'estimate',
    tableId: 'items',
    rowIds: ['pears'],
    columnIds: ['total'],
    revisionId: 'rev7',
  }
  const pendingRead = reader(async () => ({
    status: 'ready',
    pinned: true,
    revisionId: 'rev7',
    revisionDate: '2026-12-23',
    calculationState: 'pending' as const,
    cells: [{a1: 'C2', value: 240, rowId: 'pears', columnId: 'total'}],
  }))
  const wrapper = mountVue(WorkbookPreview, {props: {target: semanticTarget, readRange: pendingRead}})
  try {
    await flushPromises()
    expect(wrapper.get('[data-workbook-calculation-pending]').text()).toBe('Пересчёт не завершён')
    expect(wrapper.get('[data-workbook-revision-date]').text()).toBe('2026-12-23')
  } finally {
    wrapper.unmount()
  }

  const href = buildWorkbookReferenceUrl(location, semanticTarget)!
  const exported = await exportWorkbookReferences(
    {type: 'doc', content: [{type: 'paragraph', content: [{type: 'text', text: 'items', marks: [{type: 'link', attrs: {href}}]}]}]},
    location,
    pendingRead,
  )
  expect(exported[0]).toMatchObject({status: 'unavailable', nodeId: 'estimate', tableId: 'items', revisionId: 'rev7'})
  expect(exported[0]).not.toHaveProperty('cells')
})
