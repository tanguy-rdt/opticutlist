import { describe, expect, it, vi } from 'vitest'
import { materialSchema } from '@/domain/model/material'
import { stockItemSchema } from '@/domain/model/stock-item'
import { stockItemIdSchema } from '@/domain/model/ids'
import { validMaterialInput, validStockItemInput } from '@/domain/model/__tests__/fixtures'
import {
  createStockLabelService,
  isLoopbackOrigin,
  type StockLabelPdfPort,
  type StockLabelServiceDependencies,
} from '../stock-label-service'

const material = materialSchema.parse(validMaterialInput)
const item = stockItemSchema.parse(validStockItemInput)
const settings = { widthMm: 40, heightMm: 30, copies: 4 }
const bytes = new Uint8Array(new ArrayBuffer(8))

function setup(
  mode: 'browser' | 'server' = 'server',
  stockRecord = item,
  materialRecord = material,
  location: StockLabelServiceDependencies['location'] = () => ({ origin: 'https://stock.example.test', basePath: '/' }),
) {
  const stockGet = vi.fn<StockLabelServiceDependencies['stockItems']['get']>().mockResolvedValue({ ok: true, value: stockRecord })
  const materialGet = vi.fn<StockLabelServiceDependencies['materials']['get']>().mockResolvedValue({ ok: true, value: materialRecord })
  const pdfGenerate = vi.fn<StockLabelPdfPort['generate']>().mockResolvedValue({ ok: true, bytes })
  const stockItems = {
    get: stockGet,
  }
  const materials = {
    get: materialGet,
  }
  const pdf: StockLabelPdfPort = {
    generate: pdfGenerate,
  }
  const service = createStockLabelService({ stockItems, materials, mode, location, pdf })
  return { service, stockItems, materials, pdf, stockGet, materialGet, pdfGenerate }
}

describe('stock label service', () => {
  it('creates server links with the deployment base path and an encoded opaque ID', async () => {
    const linkedItem = stockItemSchema.parse({ ...item, id: 'stock/item?ref#oak' })
    const dependencies = setup('server', linkedItem, material, () => ({
      origin: 'https://stock.example.test',
      basePath: '/opticutlist',
    }))

    const result = await dependencies.service.generate(linkedItem.id, settings)

    expect(result).toMatchObject({ ok: true, pageCount: 4, qr: { kind: 'server', loopback: false } })
    expect(dependencies.pdfGenerate).toHaveBeenCalledWith(expect.objectContaining({
      qrContent: `https://stock.example.test/opticutlist/#/stock?item=${encodeURIComponent(linkedItem.id)}`,
      dimensions: '800 × 400.5 × 18 mm',
      kind: 'offcut',
      grainLabel: 'Grain: Length',
    }), undefined)
    expect(dependencies.stockGet).toHaveBeenCalledTimes(1)
    expect(dependencies.stockGet).toHaveBeenCalledWith(linkedItem.id)
    expect(dependencies.materialGet).toHaveBeenCalledTimes(1)
    expect(dependencies.materialGet).toHaveBeenCalledWith(linkedItem.materialId)
  })

  it('uses plain detail text in browser mode, including grain and the StockItem ID', async () => {
    const dependencies = setup('browser')

    const result = await dependencies.service.generate(item.id, settings)
    const request = dependencies.pdfGenerate.mock.calls[0]?.[0]

    expect(result).toMatchObject({ ok: true, qr: { kind: 'browser', loopback: false } })
    expect(request?.qrContent).toBe([
      `Material: ${material.name}`,
      'Dimensions: 800 × 400.5 × 18 mm',
      'Type: Offcut',
      'Grain: Length',
      `StockItem ID: ${item.id}`,
    ].join('\n'))
    expect(request?.grainLabel).toBe('Grain: Length')
  })

  it('warns for loopback server origins without using hostname to choose the mode', async () => {
    const dependencies = setup('server', item, material, () => ({ origin: 'http://127.0.0.1:3000', basePath: '/' }))

    const result = await dependencies.service.generate(item.id, settings)

    expect(result).toMatchObject({ ok: true, qr: { kind: 'server', loopback: true } })
    expect(isLoopbackOrigin('http://localhost:3000')).toBe(true)
    expect(isLoopbackOrigin('http://[::1]:3000')).toBe(true)
    expect(isLoopbackOrigin('http://127.12.3.4')).toBe(true)
    expect(isLoopbackOrigin('https://warehouse.example.test')).toBe(false)
    expect(isLoopbackOrigin('not an origin')).toBe(false)
  })

  it('validates IDs and settings before reading any records', async () => {
    const dependencies = setup()

    expect(await dependencies.service.generate(' ', settings)).toEqual({ ok: false, error: { kind: 'invalidId' } })
    expect(await dependencies.service.generate(item.id, { ...settings, copies: 101 })).toEqual({ ok: false, error: { kind: 'invalidSettings' } })
    expect(await dependencies.service.generate(item.id, { ...settings, widthMm: 19.9 })).toEqual({ ok: false, error: { kind: 'invalidSettings' } })
    expect(dependencies.stockGet).not.toHaveBeenCalled()
    expect(dependencies.materialGet).not.toHaveBeenCalled()
    expect(dependencies.pdfGenerate).not.toHaveBeenCalled()
  })

  it('reports a removed stock item or missing material and never generates a PDF', async () => {
    const missingStock = setup()
    missingStock.stockGet.mockResolvedValueOnce({ ok: false, error: { kind: 'notFound', id: item.id } })
    expect(await missingStock.service.generate(item.id, settings)).toEqual({ ok: false, error: { kind: 'notFound' } })
    expect(missingStock.materialGet).not.toHaveBeenCalled()
    expect(missingStock.pdfGenerate).not.toHaveBeenCalled()

    const missingMaterial = setup()
    missingMaterial.materialGet.mockResolvedValueOnce({ ok: false, error: { kind: 'notFound', id: material.id } })
    expect(await missingMaterial.service.generate(item.id, settings)).toEqual({ ok: false, error: { kind: 'missingMaterial' } })
    expect(missingMaterial.pdfGenerate).not.toHaveBeenCalled()
  })

  it('uses schema-parsed IDs rather than coercing deep-link input', async () => {
    const dependencies = setup()
    const parsedId = stockItemIdSchema.parse(item.id)

    expect(await dependencies.service.generate(parsedId, settings)).toMatchObject({ ok: true })
    expect(dependencies.stockGet).toHaveBeenCalledWith(parsedId)
  })
})