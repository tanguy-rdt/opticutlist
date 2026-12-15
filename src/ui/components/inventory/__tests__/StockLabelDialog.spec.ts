import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import type { PdfPreviewDocument } from '@/ui/pdf/pdf-preview'
import type { StockLabelService } from '@/application/export/stock-label-service'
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

function makePreview(pageCount = 1): PdfPreviewDocument {
  const document: PdfPreviewDocument = {
    pageCount,
    render: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
  }
  previewDocuments.push(document)
  return document
}

function mountDialog(quantity = 12, serviceResult?: Awaited<ReturnType<StockLabelService['generate']>>) {
  const item = stockItemSchema.parse({ ...validStockItemInput, quantity })
  const generate = vi.fn<StockLabelService['generate']>().mockResolvedValue(serviceResult ?? {
    ok: true,
    bytes,
    pageCount: Math.min(quantity, 100),
    qr: { kind: 'browser', loopback: false },
  })
  const wrapper = mount(StockLabelDialog, {
    props: { item },
    global: {
      plugins: [createPinia()],
      provide: { [stockLabelServiceKey]: { generate } },
    },
  })
  wrappers.push(wrapper)
  return { wrapper, generate, item }
}

beforeEach(() => {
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
  wrappers.forEach(wrapper => {
    wrapper.unmount()
  })
  wrappers.length = 0
  vi.restoreAllMocks()
})

describe('StockLabelDialog', () => {
  it('defaults to 40 × 30 mm and the capped StockItem quantity with an actual PDF preview', async () => {
    const { wrapper, generate, item } = mountDialog(125)
    await flushPromises()

    expect(wrapper.get('button[aria-pressed="true"]').text()).toBe('40 × 30 mm')
    expect(wrapper.get<HTMLInputElement>('#stock-label-copies').element.value).toBe('100')
    expect(generate).toHaveBeenCalledWith(item.id, { widthMm: 40, heightMm: 30, copies: 100 }, expect.any(AbortSignal))
    expect(mocks.loadPdfPreview).toHaveBeenCalledWith(bytes, expect.any(AbortSignal))
    expect(previewDocuments[0]?.render).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('100% / Actual size')
    expect(wrapper.text()).toContain('same 40 × 30 mm paper size')
  })

  it('validates custom dimensions and copy count before requesting another PDF', async () => {
    const { wrapper, generate } = mountDialog()
    await flushPromises()
    const preset = wrapper.findAll('button').find(button => button.text() === '50 × 40 mm')
    expect(preset).toBeDefined()
    await preset?.trigger('click')
    await flushPromises()
    expect(generate).toHaveBeenLastCalledWith(expect.any(String), { widthMm: 50, heightMm: 40, copies: 12 }, expect.any(AbortSignal))

    const custom = wrapper.findAll('button').find(button => button.text() === 'Custom')
    expect(custom).toBeDefined()
    await custom?.trigger('click')
    await wrapper.get('#stock-label-width').setValue('19')
    await wrapper.get('#stock-label-copies').setValue('1.5')
    await flushPromises()

    expect(wrapper.get('#stock-label-width-error').text()).toContain('20')
    expect(wrapper.get('#stock-label-copies-error').text()).not.toBe('')
    expect(generate).toHaveBeenCalledTimes(3)
  })

  it('shows typed generation errors and offers no download until generation succeeds', async () => {
    const { wrapper } = mountDialog(2, { ok: false, error: { kind: 'labelTooSmall' } })
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toContain('Choose a larger label')
    expect(wrapper.findAll('button').find(button => button.text().includes('Download PDF'))?.attributes('disabled')).toBeDefined()
    expect(mocks.loadPdfPreview).not.toHaveBeenCalled()
  })

  it('downloads and opens the generated bytes in the shared print view', async () => {
    const { wrapper } = mountDialog(2)
    await flushPromises()

    await wrapper.findAll('button').find(button => button.text().includes('Download PDF'))?.trigger('click')
    expect(mocks.download).toHaveBeenCalledWith(bytes, 'opticutlist-stock-label.pdf')
    await wrapper.findAll('button').find(button => button.text() === 'Print')?.trigger('click')
    expect(mocks.openPrintView).toHaveBeenCalledWith({
      title: 'Print stock labels',
      frameTitle: 'Stock label PDF — use the PDF viewer Print control',
    })
    expect(mocks.printShow).toHaveBeenCalledWith(bytes)
  })

  it('aborts pending work and destroys obsolete PDF previews on changes and cancellation', async () => {
    const signals: AbortSignal[] = []
    const item = stockItemSchema.parse(validStockItemInput)
    const service: StockLabelService = {
      generate: vi.fn<StockLabelService['generate']>((_id, settings, signal) => {
        if (signal) {
          signals.push(signal)
        }
        const copies = typeof settings === 'object' && settings !== null && 'copies' in settings && typeof settings.copies === 'number'
          ? settings.copies
          : 1
        return Promise.resolve({ ok: true, bytes, pageCount: copies, qr: { kind: 'browser', loopback: false } })
      }),
    }
    const wrapper = mount(StockLabelDialog, {
      props: { item },
      global: { plugins: [createPinia()], provide: { [stockLabelServiceKey]: service } },
    })
    wrappers.push(wrapper)
    await flushPromises()
    expect(previewDocuments).toHaveLength(1)

    await wrapper.get('#stock-label-copies').setValue('3')
    await flushPromises()
    expect(signals[0]?.aborted).toBe(true)
    expect(previewDocuments[0]?.destroy).toHaveBeenCalledTimes(1)
    expect(previewDocuments).toHaveLength(2)

    await wrapper.findAll('button').find(button => button.text() === 'Cancel')?.trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(signals[1]?.aborted).toBe(true)
    expect(previewDocuments[1]?.destroy).toHaveBeenCalledTimes(1)
  })
})