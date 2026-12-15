import { TextDecoder, TextEncoder } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import jsQR from 'jsqr'
import { PDFArray, PDFDict, PDFDocument, PDFName } from 'pdf-lib'
import PDFRawStream from 'pdf-lib/cjs/core/objects/PDFRawStream.js'
import { decodePDFRawStream } from 'pdf-lib/cjs/core/streams/decode.js'
import type { StockLabelPdfDocument } from '@/application/export/stock-label-service'
import { encodeStockLabelQr, generateStockLabelPdf, planStockLabelLayout } from '../stock-label-pdf'

const mmToPt = (millimeters: number) => millimeters * 72 / 25.4
const dotPt = 72 / 203
const originalTextEncoder = globalThis.TextEncoder
const originalTextDecoder = globalThis.TextDecoder

beforeAll(() => {
  vi.stubGlobal('TextEncoder', TextEncoder)
  vi.stubGlobal('TextDecoder', TextDecoder)
})

afterAll(() => {
  vi.stubGlobal('TextEncoder', originalTextEncoder)
  vi.stubGlobal('TextDecoder', originalTextDecoder)
})

const label = (overrides: Partial<StockLabelPdfDocument> = {}): StockLabelPdfDocument => ({
  widthMm: 40,
  heightMm: 30,
  copies: 2,
  qrContent: 'https://stock.example.test/wood/#/stock?item=stock-item-1',
  materialName: 'Birch plywood',
  dimensions: '800 × 400.5 × 18 mm',
  kind: 'offcut',
  grainLabel: 'Grain: Length',
  ...overrides,
})

function pageOperators(pdf: PDFDocument, pageNumber: number): string {
  const page = pdf.getPages()[pageNumber]
  if (!page) {
    throw new Error('Expected PDF page.')
  }
  const contents = page.node.Contents()
  const objects = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : []
  return objects.map(object => {
    const resolved = object instanceof PDFRawStream ? object : pdf.context.lookup(object)
    if (!(resolved instanceof PDFRawStream)) {
      throw new Error('Expected a PDF content stream.')
    }
    const stream = resolved
    return new TextDecoder().decode(decodePDFRawStream(stream).decode())
  }).join('\n')
}

function decodeMatrix(matrix: Awaited<ReturnType<typeof encodeStockLabelQr>>): string | null {
  const quietZone = 4
  const scale = 8
  const side = (matrix.size + quietZone * 2) * scale
  const pixels = new Uint8ClampedArray(side * side * 4)
  pixels.fill(255)
  for (let pixel = 3; pixel < pixels.length; pixel += 4) {
    pixels[pixel] = 255
  }
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (!matrix.get(x, y)) {
        continue
      }
      for (let py = 0; py < scale; py++) {
        for (let px = 0; px < scale; px++) {
          const index = ((y + quietZone) * scale + py) * side * 4 + ((x + quietZone) * scale + px) * 4
          pixels[index] = 0
          pixels[index + 1] = 0
          pixels[index + 2] = 0
        }
      }
    }
  }
  return jsQR(pixels, side, side, { inversionAttempts: 'dontInvert' })?.data ?? null
}

describe('stock label PDF', () => {
  it('decodes QR matrices for URL and Unicode detail payloads', async () => {
    for (const content of [
      'https://stock.example.test/cabinet/#/stock?item=stock%2Fpanel%3Fid%23one',
      'Material: Chêne massif\nDimensions: 1200 × 600 × 18 mm\nType: Full panel\nStockItem ID: stock-panel-1',
    ]) {
      const matrix = await encodeStockLabelQr(content)
      expect(decodeMatrix(matrix)).toBe(content)
    }
  })

  it('creates an exact-size vector page per copy without PDF image objects', async () => {
    const result = await generateStockLabelPdf(label())
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const pdf = await PDFDocument.load(result.bytes)
    const pages = pdf.getPages()
    expect(pages).toHaveLength(2)
    for (const page of pages) {
      expect(page.getWidth()).toBeCloseTo(mmToPt(40), 8)
      expect(page.getHeight()).toBeCloseTo(mmToPt(30), 8)
      const operators = pageOperators(pdf, pages.indexOf(page))
      expect(operators).toContain(' m')
      expect(operators).toContain(' l')
      expect(operators).toMatch(/(?:^|\s)f(?:\s|$)/u)
      expect(operators).toContain(' Tj')
      expect(operators).not.toMatch(/\sDo\b/u)
      const colors = [...operators.matchAll(/([\d.]+\s+[\d.]+\s+[\d.]+)\s+rg/gu)].map(match => match[1])
      expect(colors.length).toBeGreaterThan(0)
      expect(new Set(colors).size).toBeLessThanOrEqual(2)
      expect(colors.every(color => color === '0 0 0' || color === '1 1 1')).toBe(true)
      const xObjects = page.node.Resources()?.lookup(PDFName.of('XObject'), PDFDict)
      expect(xObjects?.keys() ?? []).toHaveLength(0)
    }
  })

  it('uses whole-dot modules, a four-module quiet zone and a centered 48 mm area', async () => {
    const document = label({ widthMm: 50, heightMm: 40 })
    const matrix = await encodeStockLabelQr(document.qrContent)
    const measure = (text: string, size: number, bold: boolean) => text.length * size * (bold ? 0.56 : 0.5)
    const layout = planStockLabelLayout(document, matrix.size, measure)

    expect(layout).not.toBeNull()
    if (!layout) {
      return
    }
    expect(layout.printableWidthMm).toBe(48)
    expect(layout.printableLeftPt).toBeCloseTo(mmToPt(1), 8)
    expect(layout.moduleDots).toBeGreaterThanOrEqual(3)
    expect(Number.isInteger(layout.moduleDots)).toBe(true)
    expect(layout.moduleSizePt / dotPt).toBe(layout.moduleDots)
    expect(layout.qrLeftPt / dotPt).toBeCloseTo(Math.round(layout.qrLeftPt / dotPt), 8)
    expect(layout.qrBottomPt / dotPt).toBeCloseTo(Math.round(layout.qrBottomPt / dotPt), 8)
    expect(layout.quietZoneModules).toBe(4)
    expect(layout.qrOuterSizePt / layout.moduleSizePt).toBe(matrix.size + 8)
    expect(layout.qrLeftPt + layout.qrOuterSizePt).toBeLessThanOrEqual(layout.printableLeftPt + mmToPt(48))
  })

  it('wraps and ellipsizes long names without dropping dimension text, and supports accents', async () => {
    const document = label({ materialName: 'European steamed beech plywood solid oak veneer' })
    const matrix = await encodeStockLabelQr(document.qrContent)
    const measure = (text: string, size: number, bold: boolean) => text.length * size * (bold ? 0.56 : 0.5)
    const layout = planStockLabelLayout(document, matrix.size, measure)
    expect(layout).not.toBeNull()
    expect(layout?.textRows.filter(row => row.bold)).toHaveLength(2)
    expect(layout?.textRows.some(row => row.bold && row.text.endsWith('...'))).toBe(true)
    const dimensionStart = layout?.textRows.findIndex(row => row.text.includes('800')) ?? -1
    const typeStart = layout?.textRows.findIndex(row => row.text === 'Offcut') ?? -1
    expect(layout?.textRows.slice(dimensionStart, typeStart).map(row => row.text).join(' ')).toBe(document.dimensions)

    const accented = await generateStockLabelPdf(label({ materialName: 'Chêne massif' }))
    expect(accented.ok).toBe(true)
  })

  it('returns typed errors for unsupported font characters and labels that cannot fit', async () => {
    expect(await generateStockLabelPdf(label({ materialName: 'Oak 🌳' }))).toEqual({
      ok: false,
      error: { kind: 'unsupportedCharacters' },
    })
    expect(await generateStockLabelPdf(label({ widthMm: 20, heightMm: 20, copies: 1 }))).toEqual({
      ok: false,
      error: { kind: 'labelTooSmall' },
    })
    expect(await generateStockLabelPdf(label({ qrContent: 'X'.repeat(10_000) }))).toEqual({
      ok: false,
      error: { kind: 'labelTooSmall' },
    })
  })
})