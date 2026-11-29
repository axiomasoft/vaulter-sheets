import {Editor, type JSONContent} from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {mount as mountVue, flushPromises} from '@vue/test-utils'
import {
  buildWorkbookReferenceUrl,
  createWorkbookRangeReader,
  exportWorkbookReferences,
  parseWorkbookReference,
  WorkbookPreview,
  WorkbookReference,
  type WorkbookRangeReader,
  type WorkbookRangeRequest,
  type WorkbookRangeResult,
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
      if (request.sheetId === 'missing') return {status: 'unavailable', title, cells: cells([20])} as never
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
    expect(url).toBe('/api/vaulter-sheets/v1/workbooks/n1/ranges?sheet_id=s1&range=D2%3AD4&fields=value&purpose=preview')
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
      title: `${title} (${req.range})`,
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
