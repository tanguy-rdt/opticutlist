import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import type { PdfPreviewDocument } from '@/ui/pdf/pdf-preview'
import {
  stockLabelSettingsSchema,
  type StockLabelService,
} from '@/application/export/stock-label-service'
import { stockItemSchema } from '@/domain/model/stock-item'
import { validStockItemInput } from '@/domain/model/__tests__/fixtures'
import { stockLabelServiceKey } from '@/ui/composables/use-stock-label-service'
import StockLabelDialog from '../StockLabelDialog.vue'

const mocks = vi.hoisted(() => ({
  loadPdfPreview: vi.fn(),
  download: vi.fn(),
  openPrintView: vi.fn(),
  printShow: vi.fn(),
  printClose: vi.fn(),
}))

vi.mock('@/ui/pdf/pdf-preview', () => ({ loadPdfPreview: mocks.loadPdfPreview }))
vi.mock('@/ui/composables/use-pdf-export-service', () => ({ downloadCuttingPlanPdf: mocks.download }))
vi.mock('@/ui/pdf/pdf-print-view', () => ({ openPdfPrintView: mocks.openPrintView }))

const bytes = new Uint8Array(new ArrayBuffer(8))
const wrappers: VueWrapper[] = []
const previewDocuments: PdfPreviewDocument[] = []

function makePreview(pageCount = 18): PdfPreviewDocument {
  const document: PdfPreviewDocument = {
    pageCount,
    render: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
  }
  previewDocuments.push(document)
  return document
}

function makeItem(id: string, quantity: number, overrides: Record<string, unknown> = {}) {
  return stockItemSchema.parse({ ...validStockItemInput, id, quantity, ...overrides })
}

function makeGroup(id: string, name: string, items: ReturnType<typeof makeItem>[]) {
  return { id, name, items }
}

function mountDialog(options: {
  groups?: ReturnType<typeof makeGroup>[]
  allGroups?: ReturnType<typeof makeGroup>[]
  filtersActive?: boolean
  serviceResult?: Awaited<ReturnType<StockLabelService['generate']>>
} = {}) {
  const first = makeItem('stock-label-1', 12)
  const groups = options.groups ?? [makeGroup('material-plywood', 'Birch plywood', [first])]
  const allGroups = options.allGroups ?? groups
  const generate = vi.fn<StockLabelService['generate']>(settings => {
    if (options.serviceResult) {
      return Promise.resolve(options.serviceResult)
    }
    const parsed = stockLabelSettingsSchema.safeParse(settings)
    const pageCount = parsed.success ? parsed.data.items.reduce((sum, entry) => sum + entry.copies, 0) : 1
    return Promise.resolve({ ok: true, bytes, pageCount, qr: { kind: 'browser', loopback: false } })
  })
  const wrapper = mount(StockLabelDialog, {
    props: { groups, allGroups, filtersActive: options.filtersActive ?? false },
    global: {
      plugins: [createPinia()],
      provide: { [stockLabelServiceKey]: { generate } },
    },
  })
  wrappers.push(wrapper)
  return { wrapper, generate, groups, allGroups }
}

async function runDebounce(): Promise<void> {
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  mocks.loadPdfPreview.mockReset()
  mocks.download.mockReset()
  mocks.openPrintView.mockReset()
  mocks.printShow.mockReset()
  mocks.printClose.mockReset()
  previewDocuments.length = 0
  mocks.loadPdfPreview.mockImplementation((_data: Uint8Array<ArrayBuffer>, signal: AbortSignal) => {
    signal.throwIfAborted()
    return Promise.resolve(makePreview())
  })
  mocks.openPrintView.mockReturnValue({ show: mocks.printShow, close: mocks.printClose })
})

afterEach(() => {
  wrappers.forEach(wrapper => { wrapper.unmount(); })
  wrappers.length = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('StockLabelDialog', () => {
  it('defaults to the 40 × 30 mm preset, selects filtered items, caps copies and shows totals', async () => {
    const first = makeItem('stock-first', 12)
    const capped = makeItem('stock-capped', 125, { lengthMm: 2500, widthMm: 1250, thicknessMm: 19, kind: 'fullPanel' })
    const group = makeGroup('material-plywood', 'Birch plywood', [first, capped])
    const { wrapper, generate } = mountDialog({ groups: [group] })

    expect(wrapper.get('button[aria-pressed="true"]').text()).toBe('40 × 30 mm')
    expect(wrapper.get<HTMLInputElement>('#stock-label-copies-material-plywood-0').element.value).toBe('12')
    expect(wrapper.get<HTMLInputElement>('#stock-label-copies-material-plywood-1').element.value).toBe('100')
    expect(wrapper.text()).toContain('Quantity capped at 100 labels.')
    expect(wrapper.text()).toContain('2 items, 112 labels')
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-plywood-0').element.checked).toBe(true)
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-plywood-1').element.checked).toBe(true)

    await runDebounce()
    expect(generate).toHaveBeenCalledWith({ widthMm: 40, heightMm: 30, items: [
      { stockItemId: first.id, copies: 12 },
      { stockItemId: capped.id, copies: 100 },
    ] }, expect.any(AbortSignal))
    expect(mocks.loadPdfPreview).toHaveBeenCalledWith(bytes, expect.any(AbortSignal))
    expect(previewDocuments[0]?.render).toHaveBeenCalledWith(1, expect.any(HTMLCanvasElement), 640, 1, expect.any(AbortSignal))
    expect(wrapper.text()).toContain('100% / Actual size')
    expect(wrapper.text()).toContain('same 40 × 30 mm paper size')
  })

  it('lists filtered stock by material and offers Show all stock without auto-selecting hidden items', async () => {
    const filtered = makeItem('stock-filtered', 2)
    const hidden = makeItem('stock-hidden', 3, { materialId: 'other-material' })
    const plywood = makeGroup('material-plywood', 'Birch plywood', [filtered])
    const oak = makeGroup('material-oak', 'Oak', [hidden])
    const { wrapper } = mountDialog({ groups: [plywood], allGroups: [plywood, oak], filtersActive: true })

    expect(wrapper.text()).toContain('Only stock matching the current material, search, type and grain filters is listed.')
    expect(wrapper.text()).not.toContain('Oak')
    await wrapper.findAll('button').find(button => button.text() === 'Show all stock')?.trigger('click')

    expect(wrapper.text()).toContain('Showing all stock; only the originally filtered items were selected.')
    expect(wrapper.text()).toContain('Oak')
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-plywood-0').element.checked).toBe(true)
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-oak-0').element.checked).toBe(false)
    expect(wrapper.text()).toContain('1 item, 2 labels')
  })

  it('supports material-level indeterminate selection and global Select all / Clear selection', async () => {
    const first = makeItem('stock-first', 2)
    const second = makeItem('stock-second', 4)
    const other = makeItem('stock-other', 1, { materialId: 'other-material' })
    const group = makeGroup('material-plywood', 'Birch plywood', [first, second])
    const oak = makeGroup('material-oak', 'Oak', [other])
    const { wrapper } = mountDialog({ groups: [group], allGroups: [group, oak], filtersActive: true })

    await wrapper.get<HTMLInputElement>('#stock-label-item-material-plywood-0').setValue(false)
    expect(wrapper.get<HTMLInputElement>('#stock-label-group-material-plywood').element.indeterminate).toBe(true)
    await wrapper.get<HTMLInputElement>('#stock-label-group-material-plywood').setValue(true)
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-plywood-0').element.checked).toBe(true)
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-plywood-1').element.checked).toBe(true)
    await wrapper.get<HTMLInputElement>('#stock-label-group-material-plywood').setValue(false)
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-plywood-1').element.checked).toBe(false)
    expect(wrapper.text()).toContain('0 items, 0 labels')

    await wrapper.findAll('button').find(button => button.text() === 'Select all')?.trigger('click')
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-plywood-0').element.checked).toBe(true)
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-plywood-1').element.checked).toBe(true)
    await wrapper.findAll('button').find(button => button.text() === 'Show all stock')?.trigger('click')
    await wrapper.findAll('button').find(button => button.text() === 'Select all')?.trigger('click')
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-oak-0').element.checked).toBe(true)
    await wrapper.findAll('button').find(button => button.text() === 'Clear selection')?.trigger('click')
    expect(wrapper.get<HTMLInputElement>('#stock-label-item-material-oak-0').element.checked).toBe(false)
    expect(wrapper.text()).toContain('0 items, 0 labels')
  })

  it('validates custom label size and per-item copy limits before generating', async () => {
    const { wrapper, generate } = mountDialog()
    await wrapper.findAll('button').find(button => button.text() === 'Custom')?.trigger('click')
    await wrapper.get('#stock-label-width').setValue('19')
    await wrapper.get('#stock-label-copies-material-plywood-0').setValue('1.5')
    expect(wrapper.get('#stock-label-width-error').text()).toContain('20')
    expect(wrapper.get('#stock-label-copies-error-material-plywood-0').text()).not.toBe('')
    await runDebounce()
    expect(generate).not.toHaveBeenCalled()
  })

  it('blocks totals above 500 instead of dropping labels', async () => {
    const groups = Array.from({ length: 6 }, (_, index) => makeGroup(`material-${String(index)}`, `Material ${String(index)}`, [makeItem(`stock-${String(index)}`, 100)]))
    const { wrapper, generate } = mountDialog({ groups })
    expect(wrapper.text()).toContain('6 items, 600 labels')
    expect(wrapper.text()).toContain('A PDF can contain no more than 500')
    await runDebounce()
    expect(generate).not.toHaveBeenCalled()
    expect(wrapper.findAll('canvas')).toHaveLength(0)
  })

  it('reports each selected item problem with its material and dimensions', async () => {
    const first = makeItem('stock-missing', 1)
    const second = makeItem('stock-too-small', 1, { lengthMm: 2500, widthMm: 1250, thicknessMm: 19 })
    const group = makeGroup('material-plywood', 'Birch plywood', [first, second])
    const { wrapper } = mountDialog({
      groups: [group],
      serviceResult: { ok: false, error: { kind: 'itemIssues', issues: [
        { stockItemId: first.id, kind: 'notFound' },
        { stockItemId: second.id, kind: 'labelTooSmall' },
      ] } },
    })

    await runDebounce()
    expect(wrapper.get('[role="alert"]').text()).toContain('Some selected items could not be labeled')
    expect(wrapper.get('[aria-label="Items with label errors"]').text()).toContain('Birch plywood · 800 × 400.5 × 18 mm: no longer exists.')
    expect(wrapper.get('[aria-label="Items with label errors"]').text()).toContain('Birch plywood · 2500 × 1250 × 19 mm: does not fit this label size; try a wider label.')
    expect(wrapper.findAll('canvas')).toHaveLength(0)
  })

  it('previews one page at a time and uses the same bytes for Download and Print', async () => {
    const { wrapper } = mountDialog({ serviceResult: { ok: true, bytes, pageCount: 3, qr: { kind: 'browser', loopback: false } } })
    await runDebounce()

    expect(wrapper.text()).toContain('Label 1 of 3')
    await wrapper.findAll('button').find(button => button.attributes('aria-label') === 'Next label page')?.trigger('click')
    expect(wrapper.text()).toContain('Label 2 of 3')
    await wrapper.findAll('button').find(button => button.text().includes('Download PDF'))?.trigger('click')
    expect(mocks.download).toHaveBeenCalledWith(bytes, 'opticutlist-stock-labels.pdf')
    await wrapper.findAll('button').find(button => button.text() === 'Print')?.trigger('click')
    expect(mocks.openPrintView).toHaveBeenCalledWith({
      title: 'Print stock labels',
      frameTitle: 'Stock labels PDF — use the PDF viewer Print control',
    })
    expect(mocks.printShow).toHaveBeenCalledWith(bytes)
  })

  it('debounces selection changes, aborts obsolete work, destroys previews and cancels pending work on close', async () => {
    const signals: AbortSignal[] = []
    const item = makeItem('stock-debounce', 4)
    const group = makeGroup('material-plywood', 'Birch plywood', [item])
    const generate = vi.fn<StockLabelService['generate']>((settings, signal) => {
      if (signal) {
        signals.push(signal)
      }
      const parsed = stockLabelSettingsSchema.safeParse(settings)
      const pageCount = parsed.success ? parsed.data.items.reduce((sum, entry) => sum + entry.copies, 0) : 1
      return Promise.resolve({ ok: true, bytes, pageCount, qr: { kind: 'browser', loopback: false } })
    })
    const wrapper = mount(StockLabelDialog, {
      props: { groups: [group], allGroups: [group], filtersActive: false },
      global: { plugins: [createPinia()], provide: { [stockLabelServiceKey]: { generate } } },
    })
    wrappers.push(wrapper)

    await vi.advanceTimersByTimeAsync(299)
    expect(generate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await flushPromises()
    expect(generate).toHaveBeenCalledTimes(1)
    expect(previewDocuments).toHaveLength(1)

    await wrapper.get('#stock-label-copies-material-plywood-0').setValue('3')
    expect(signals[0]?.aborted).toBe(true)
    expect(previewDocuments[0]?.destroy).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(299)
    expect(generate).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await flushPromises()
    expect(generate).toHaveBeenCalledTimes(2)

    await wrapper.findAll('button').find(button => button.text() === 'Cancel')?.trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(signals[1]?.aborted).toBe(true)
    expect(previewDocuments[1]?.destroy).toHaveBeenCalledOnce()
  })
})
