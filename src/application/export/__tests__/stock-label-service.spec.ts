import { describe, expect, it, vi } from 'vitest'
import { materialSchema } from '@/domain/model/material'
import { stockItemSchema } from '@/domain/model/stock-item'
import { stockItemIdSchema } from '@/domain/model/ids'
import { validMaterialInput, validStockItemInput } from '@/domain/model/__tests__/fixtures'
import {
  createStockLabelService,
  defaultStockLabelCopies,
  isLoopbackOrigin,
  STOCK_LABEL_DOCUMENT_LIMIT,
  type StockLabelPdfPort,
  type StockLabelServiceDependencies,
} from '../stock-label-service'

const material = materialSchema.parse(validMaterialInput)
const item = stockItemSchema.parse(validStockItemInput)
const secondItem = stockItemSchema.parse({ ...item, id: 'stock-item-2', materialId: material.id, lengthMm: 2500, widthMm: 1250, thicknessMm: 19, kind: 'fullPanel', grainDirection: 'none' })
const settings = { widthMm: 40, heightMm: 30, items: [{ stockItemId: item.id, copies: 4 }] }
const bytes = new Uint8Array(new ArrayBuffer(8))

function setup(
  mode: 'browser' | 'server' = 'server',
  records: readonly typeof item[] = [item, secondItem],
  location: StockLabelServiceDependencies['location'] = () => ({ origin: 'https://stock.example.test', basePath: '/' }),
) {
  const byId = new Map(records.map(record => [record.id, record]))
  const stockGet = vi.fn<StockLabelServiceDependencies['stockItems']['get']>(id => {
    const record = byId.get(id)
    return Promise.resolve(record ? { ok: true, value: record } : { ok: false, error: { kind: 'notFound', id } })
  })
  const materialGet = vi.fn<StockLabelServiceDependencies['materials']['get']>().mockResolvedValue({ ok: true, value: material })
  const pdfGenerate = vi.fn<StockLabelPdfPort['generate']>().mockResolvedValue({ ok: true, bytes })
  const stockItems = { get: stockGet }
  const materials = { get: materialGet }
  const pdf: StockLabelPdfPort = { generate: pdfGenerate }
  const service = createStockLabelService({ stockItems, materials, mode, location, pdf })
  return { service, stockItems, materials, pdf, stockGet, materialGet, pdfGenerate }
}

describe('stock label service', () => {
  it('creates server links with the deployment base path and an encoded opaque ID', async () => {
    const linkedItem = stockItemSchema.parse({ ...item, id: 'stock/item?ref#oak' })
    const dependencies = setup('server', [linkedItem], () => ({ origin: 'https://stock.example.test', basePath: '/opticutlist' }))

    const result = await dependencies.service.generate({ ...settings, items: [{ stockItemId: linkedItem.id, copies: 4 }] })

    expect(result).toMatchObject({ ok: true, pageCount: 4, qr: { kind: 'server', loopback: false } })
    expect(dependencies.pdfGenerate).toHaveBeenCalledWith({
      widthMm: 40,
      heightMm: 30,
      labels: [{
        copies: 4,
        qrContent: `https://stock.example.test/opticutlist/#/stock?item=${encodeURIComponent(linkedItem.id)}`,
        materialName: material.name,
        dimensions: '800×400.5×18 mm',
        kind: 'offcut',
        grainLabel: 'Grain: Length',
      }],
    }, undefined)
    expect(dependencies.stockGet).toHaveBeenCalledExactlyOnceWith(linkedItem.id)
    expect(dependencies.materialGet).toHaveBeenCalledExactlyOnceWith(linkedItem.materialId)
  })

  it('uses the unchanged browser QR detail format while formatting printed dimensions separately', async () => {
    const dependencies = setup('browser')

    const result = await dependencies.service.generate(settings)
    const request = dependencies.pdfGenerate.mock.calls[0]?.[0]

    expect(result).toMatchObject({ ok: true, qr: { kind: 'browser', loopback: false } })
    expect(request?.labels[0]?.qrContent).toBe([
      `Material: ${material.name}`,
      'Dimensions: 800 × 400.5 × 18 mm',
      'Type: Offcut',
      'Grain: Length',
      `StockItem ID: ${item.id}`,
    ].join('\n'))
    expect(request?.labels[0]?.dimensions).toBe('800×400.5×18 mm')
    expect(request?.labels[0]?.grainLabel).toBe('Grain: Length')
  })

  it('builds ordered batch items with consecutive copies and exact decimal dimension text', async () => {
    const decimal = stockItemSchema.parse({ ...secondItem, lengthMm: 800.25, widthMm: 300.5, thicknessMm: 9.2 })
    const dependencies = setup('browser', [item, decimal])

    const result = await dependencies.service.generate({
      widthMm: 50,
      heightMm: 40,
      items: [{ stockItemId: decimal.id, copies: 2 }, { stockItemId: item.id, copies: 3 }],
    })

    expect(result).toMatchObject({ ok: true, pageCount: 5 })
    expect(dependencies.pdfGenerate.mock.calls[0]?.[0].labels.map(label => [label.dimensions, label.copies])).toEqual([
      ['800.25×300.5×9.2 mm', 2],
      ['800×400.5×18 mm', 3],
    ])
    expect(dependencies.stockGet.mock.calls.map(([id]) => id)).toEqual([decimal.id, item.id])
  })

  it('warns for loopback server origins without using hostname to choose the mode', async () => {
    const dependencies = setup('server', [item], () => ({ origin: 'http://127.0.0.1:3000', basePath: '/' }))

    const result = await dependencies.service.generate(settings)

    expect(result).toMatchObject({ ok: true, qr: { kind: 'server', loopback: true } })
    expect(isLoopbackOrigin('http://localhost:3000')).toBe(true)
    expect(isLoopbackOrigin('http://[::1]:3000')).toBe(true)
    expect(isLoopbackOrigin('http://127.12.3.4')).toBe(true)
    expect(isLoopbackOrigin('https://warehouse.example.test')).toBe(false)
    expect(isLoopbackOrigin('not an origin')).toBe(false)
  })

  it('validates every ID and the per-item cap before reading records', async () => {
    const dependencies = setup()

    expect(await dependencies.service.generate({ ...settings, items: [{ stockItemId: ' ', copies: 1 }] })).toEqual({ ok: false, error: { kind: 'invalidId' } })
    expect(await dependencies.service.generate({ ...settings, items: [{ stockItemId: item.id, copies: 101 }] })).toEqual({ ok: false, error: { kind: 'invalidSettings' } })
    expect(await dependencies.service.generate({ ...settings, widthMm: 19.9 })).toEqual({ ok: false, error: { kind: 'invalidSettings' } })
    expect(dependencies.stockGet).not.toHaveBeenCalled()
    expect(dependencies.materialGet).not.toHaveBeenCalled()
    expect(dependencies.pdfGenerate).not.toHaveBeenCalled()
  })

  it('blocks documents above 500 labels and caps initial quantities per StockItem', async () => {
    const dependencies = setup()
    const tooManyItems = Array.from({ length: 6 }, (_, index) => ({ stockItemId: `stock-${String(index)}`, copies: 100 }))
    const result = await dependencies.service.generate({ widthMm: 40, heightMm: 30, items: tooManyItems })

    expect(result).toEqual({ ok: false, error: { kind: 'tooManyLabels', total: 600, limit: STOCK_LABEL_DOCUMENT_LIMIT } })
    expect(defaultStockLabelCopies(101)).toBe(100)
    expect(defaultStockLabelCopies(12)).toBe(12)
    expect(dependencies.stockGet).not.toHaveBeenCalled()
    expect(dependencies.pdfGenerate).not.toHaveBeenCalled()
  })

  it('collects missing items, missing materials, and PDF layout issues without returning partial bytes', async () => {
    const missingMaterialItem = stockItemSchema.parse({ ...secondItem, id: 'stock-missing-material', materialId: 'material-absent' })
    const tooSmallItem = stockItemSchema.parse({ ...item, id: 'stock-too-small', lengthMm: 2500 })
    const dependencies = setup('server', [item, missingMaterialItem, tooSmallItem])
    dependencies.stockGet.mockImplementation(id => {
      const record = new Map([[item.id, item], [missingMaterialItem.id, missingMaterialItem], [tooSmallItem.id, tooSmallItem]]).get(id)
      return Promise.resolve(record ? { ok: true, value: record } : { ok: false, error: { kind: 'notFound', id } })
    })
    dependencies.materialGet.mockImplementation(id => Promise.resolve(id === 'material-absent'
      ? { ok: false, error: { kind: 'notFound', id } }
      : { ok: true, value: material }))
    dependencies.pdfGenerate.mockResolvedValue({ ok: false, error: { kind: 'labelIssues', issues: [{ index: 1, kind: 'labelTooSmall' }] } })

    const result = await dependencies.service.generate({
      widthMm: 40,
      heightMm: 30,
      items: [
        { stockItemId: item.id, copies: 1 },
        { stockItemId: 'stock-does-not-exist', copies: 1 },
        { stockItemId: missingMaterialItem.id, copies: 1 },
        { stockItemId: tooSmallItem.id, copies: 1 },
      ],
    })

    expect(result).toEqual({ ok: false, error: { kind: 'itemIssues', issues: [
      { stockItemId: 'stock-does-not-exist', kind: 'notFound' },
      { stockItemId: missingMaterialItem.id, kind: 'missingMaterial' },
      { stockItemId: tooSmallItem.id, kind: 'labelTooSmall' },
    ] } })
    expect(dependencies.stockGet).toHaveBeenCalledTimes(4)
    expect(dependencies.pdfGenerate).toHaveBeenCalledOnce()
    expect(Object.keys(dependencies.stockItems)).toEqual(['get'])
    expect(Object.keys(dependencies.materials)).toEqual(['get'])
  })

  it('uses schema-parsed IDs and only reads stock and materials', async () => {
    const dependencies = setup('browser', [item])
    const parsedId = stockItemIdSchema.parse(item.id)

    expect(await dependencies.service.generate({ ...settings, items: [{ stockItemId: parsedId, copies: 1 }] })).toMatchObject({ ok: true })
    expect(dependencies.stockGet).toHaveBeenCalledWith(parsedId)
    expect(Object.keys(dependencies.stockItems)).toEqual(['get'])
  })
})
