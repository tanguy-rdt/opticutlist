import { TextDecoder, TextEncoder } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import jsQR from 'jsqr'
import { PDFArray, PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib'
import PDFRawStream from 'pdf-lib/cjs/core/objects/PDFRawStream.js'
import { decodePDFRawStream } from 'pdf-lib/cjs/core/streams/decode.js'
import type { StockLabelPdfDocument, StockLabelPdfItem } from '@/application/export/stock-label-service'
import { encodeStockLabelQr, generateStockLabelPdf, planStockLabelGeometry, planStockLabelLayout, type StockLabelTextMeasure } from '../stock-label-pdf'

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

const labelItem = (overrides: Partial<StockLabelPdfItem> = {}): StockLabelPdfItem => ({
  copies: 2,
  qrContent: 'https://stock.example.test/wood/#/stock?item=stock-item-1',
  materialName: 'Birch plywood',
  dimensions: '800×400.5×18 mm',
  kind: 'offcut',
  grainLabel: 'Grain: Length',
  ...overrides,
})
const label = (overrides: Partial<StockLabelPdfDocument> = {}): StockLabelPdfDocument => ({
  widthMm: 40,
  heightMm: 30,
  labels: [labelItem()],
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
    return new TextDecoder().decode(decodePDFRawStream(resolved).decode())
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

function winAnsiText(text: string): string {
  return `<${Array.from(text).map(character => character.charCodeAt(0).toString(16).padStart(2, '0')).join('').toUpperCase()}>`
}

async function measureWithHelvetica(): Promise<StockLabelTextMeasure> {
  const pdf = await PDFDocument.create()
  const regular = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  return (text, size, isBold) => (isBold ? bold : regular).widthOfTextAtSize(text, size)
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

  it('creates exact-size vector pages in item order, with copies consecutive and no image objects', async () => {
    const document = label({ labels: [
      labelItem({ copies: 2, materialName: 'Birch plywood', dimensions: '800×300×9 mm' }),
      labelItem({ copies: 1, materialName: 'Oak board', dimensions: '2500×1250×19 mm', kind: 'fullPanel' }),
    ] })
    const result = await generateStockLabelPdf(document)
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const pdf = await PDFDocument.load(result.bytes)
    const pages = pdf.getPages()
    expect(pages).toHaveLength(3)
    const expectedDimensions = ['800×300×9 mm', '800×300×9 mm', '2500×1250×19 mm']
    for (const [index, page] of pages.entries()) {
      expect(page.getWidth()).toBeCloseTo(mmToPt(40), 8)
      expect(page.getHeight()).toBeCloseTo(mmToPt(30), 8)
      const operators = pageOperators(pdf, index)
      expect(operators).toContain(' m')
      expect(operators).toContain(' l')
      expect(operators).toMatch(/(?:^|\s)f(?:\s|$)/u)
      expect(operators).toContain(`${winAnsiText(expectedDimensions[index] ?? '')} Tj`)
      expect(operators).not.toMatch(/\sDo\b/u)
      const colors = [...operators.matchAll(/([\d.]+\s+[\d.]+\s+[\d.]+)\s+rg/gu)].map(match => match[1])
      expect(colors.length).toBeGreaterThan(0)
      expect(new Set(colors).size).toBeLessThanOrEqual(2)
      expect(colors.every(color => color === '0 0 0' || color === '1 1 1')).toBe(true)
      const xObjects = page.node.Resources()?.lookup(PDFName.of('XObject'), PDFDict)
      expect(xObjects?.keys() ?? []).toHaveLength(0)
    }
  })

  it.each([
    [40, 30, '800×300×9 mm'],
    [40, 30, '2500×1250×19 mm'],
    [50, 30, '800×300×9 mm'],
    [50, 30, '2500×1250×19 mm'],
    [50, 40, '800×300×9 mm'],
    [50, 40, '2500×1250×19 mm'],
  ])('prints one exact regular dimension line on a %s × %s mm label', async (widthMm, heightMm, dimensions) => {
    const document = label({ widthMm, heightMm, labels: [labelItem({ copies: 1, dimensions })] })
    const firstLabel = document.labels[0]
    if (!firstLabel) {
      throw new Error('Expected a label.')
    }
    const result = await generateStockLabelPdf(document)
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const pdf = await PDFDocument.load(result.bytes)
    const operators = pageOperators(pdf, 0)
    const encodedLine = `${winAnsiText(dimensions)} Tj`
    expect(operators.split(encodedLine)).toHaveLength(2)
    const layout = planStockLabelLayout(document, firstLabel, (await encodeStockLabelQr(firstLabel.qrContent)).size, await measureWithHelvetica())
    expect(layout?.dimensionRow.text).toBe(dimensions)
    expect(layout?.dimensionRow.bold).toBe(false)
    expect(layout?.dimensionRow.size).toBe(widthMm < 50 ? 6.5 : 7.5)
    expect(new Set(layout?.textRows.map(row => row.size)).size).toBe(1)
    expect(layout?.textRows.filter(row => row.bold).map(row => row.text)).toEqual(['Birch plywood'])
  })

  it('uses whole-dot modules, a four-module quiet zone and a centered 48 mm area', async () => {
    const document = label({ widthMm: 50, heightMm: 40 })
    const firstLabel = document.labels[0]
    if (!firstLabel) {
      throw new Error('Expected a label.')
    }
    const matrix = await encodeStockLabelQr(firstLabel.qrContent)
    const layout = planStockLabelLayout(document, firstLabel, matrix.size, await measureWithHelvetica())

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
    expect(layout.textXPt).toBe(layout.qrLeftPt + layout.qrOuterSizePt)
    expect(layout.textWidthPt).toBeCloseTo((await measureWithHelvetica())('2500×1250×19 mm', 7.5, false), 8)
    expect(layout.textXPt + layout.textWidthPt).toBeLessThanOrEqual(layout.printableLeftPt + mmToPt(48) - mmToPt(0.5))
    const textHeightPt = layout.textRows.reduce((total, row) => total + row.leading + row.gapBefore, 0)
    expect(layout.textRows.map(row => row.text)).toEqual([
      'Birch plywood',
      '800×400.5×18 mm',
      'Offcut',
      'Grain: Length',
    ])
    expect(layout.textRows[1]?.bold).toBe(false)
    expect(layout.textTopPt - textHeightPt).toBeCloseTo((layout.heightPt - textHeightPt) / 2, 8)
    expect(Math.abs(layout.qrBottomPt + layout.qrOuterSizePt / 2 - layout.heightPt / 2)).toBeLessThanOrEqual(dotPt)
  })

  it('wraps and ellipsizes long names within three bold lines and keeps other text regular', async () => {
    const document = label({ labels: [labelItem({ materialName: 'European steamed beech plywood solid oak veneer' })] })
    const firstLabel = document.labels[0]
    if (!firstLabel) {
      throw new Error('Expected a label.')
    }
    const matrix = await encodeStockLabelQr(firstLabel.qrContent)
    const layout = planStockLabelLayout(document, firstLabel, matrix.size, await measureWithHelvetica())
    expect(layout).not.toBeNull()
    const nameRows = layout?.textRows.filter(row => row.bold) ?? []
    expect(nameRows.length).toBeLessThanOrEqual(3)
    expect(nameRows.some(row => row.text.endsWith('...'))).toBe(true)
    expect(layout?.dimensionRow.text).toBe('800×400.5×18 mm')
    expect(layout?.dimensionRow.bold).toBe(false)
    expect(layout?.textRows.filter(row => !row.bold).every(row => row.size === 6.5)).toBe(true)

    const accented = await generateStockLabelPdf(label({ labels: [labelItem({ copies: 1, materialName: 'Chêne massif' })] }))
    expect(accented.ok).toBe(true)
  })

  it('returns item-indexed errors for unsupported characters and dimensions wider than the fixed text column', async () => {
    const unsupported = label({ labels: [labelItem({ copies: 1, materialName: 'Oak 🌳' })] })
    expect(await generateStockLabelPdf(unsupported)).toEqual({ ok: false, error: { kind: 'labelIssues', issues: [{ index: 0, kind: 'unsupportedCharacters' }] } })

    const tooLong = label({ labels: [labelItem({ copies: 1, dimensions: `${'8'.repeat(120)} mm` })] })
    expect(await generateStockLabelPdf(tooLong)).toEqual({ ok: false, error: { kind: 'labelIssues', issues: [{ index: 0, kind: 'labelTooSmall' }] } })

    expect(await generateStockLabelPdf(label({ widthMm: 20, heightMm: 20, labels: [labelItem({ copies: 1 })] }))).toEqual({
      ok: false,
      error: { kind: 'labelIssues', issues: [{ index: 0, kind: 'labelTooSmall' }] },
    })
    expect(await generateStockLabelPdf(label({ labels: [labelItem({ copies: 1, qrContent: 'X'.repeat(10_000) })] }))).toEqual({
      ok: false,
      error: { kind: 'labelIssues', issues: [{ index: 0, kind: 'labelTooSmall' }] },
    })
  })

  it('collects independent layout failures instead of returning a partial document', async () => {
    const result = await generateStockLabelPdf(label({ labels: [
      labelItem({ copies: 1, materialName: 'Oak 🌳' }),
      labelItem({ copies: 1, dimensions: `${'9'.repeat(120)} mm` }),
    ] }))

    expect(result).toEqual({ ok: false, error: { kind: 'labelIssues', issues: [
      { index: 0, kind: 'unsupportedCharacters' },
      { index: 1, kind: 'labelTooSmall' },
    ] } })
  })

  it('returns null when the regular dimension line cannot fit even at the minimum font size', async () => {
    const document = label()
    const firstLabel = document.labels[0]
    if (!firstLabel) {
      throw new Error('Expected a label.')
    }
    const matrix = await encodeStockLabelQr(firstLabel.qrContent)
    const impossibleMeasure: StockLabelTextMeasure = text => text.includes('×') ? 10_000 : 1

    expect(planStockLabelLayout(document, firstLabel, matrix.size, impossibleMeasure)).toBeNull()
  })

  it('uses one QR size, position, text column and font size for a mixed batch', async () => {
    const document = label({ widthMm: 50, heightMm: 40, labels: [
      labelItem({ copies: 1, qrContent: 'short', materialName: 'Oak', dimensions: '800×300×9 mm' }),
      labelItem({ copies: 1, qrContent: `https://stock.example.test/item/${'x'.repeat(150)}`, materialName: 'European steamed beech plywood solid oak veneer', dimensions: '2500×1250×19 mm' }),
      labelItem({ copies: 1, qrContent: 'medium-length-stock-item-reference', materialName: 'Maple', dimensions: '1200×600×18 mm', kind: 'fullPanel' }),
    ] })
    const result = await generateStockLabelPdf(document)
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const pdf = await PDFDocument.load(result.bytes)
    const operators = pdf.getPages().map((_, index) => pageOperators(pdf, index))
    const fontSizes = operators.map(content => [...content.matchAll(/\/[^\s/]+\s+([\d.]+)\s+Tf/gu)].map(match => Number(match[1])))
    const textXs = operators.map(content => [...content.matchAll(/1 0 0 1 ([\d.]+) [\d.]+ Tm/gu)].map(match => Number(match[1])))
    expect(new Set(fontSizes.flat()).size).toBe(1)
    expect(fontSizes.flat()[0]).toBe(7.5)
    expect(new Set(textXs.flat()).size).toBe(1)

    const qrBounds = operators.map(content => {
      const rectangles = [...content.matchAll(/q\n0 0 0 rg\n0 w\n\[\] 0 d\n1 0 0 1 ([\d.]+) ([\d.]+) cm[\s\S]*?0 0 m\n0 ([\d.]+) l\n([\d.]+) [\d.]+ l\n[\d.]+ 0 l\nh\nf\nQ/gu)].map(match => ({
        x: Number(match[1]),
        y: Number(match[2]),
        width: Number(match[4]),
        height: Number(match[3]),
      }))
      return [
        Math.min(...rectangles.map(rectangle => rectangle.x)),
        Math.min(...rectangles.map(rectangle => rectangle.y)),
        Math.max(...rectangles.map(rectangle => rectangle.x + rectangle.width)),
        Math.max(...rectangles.map(rectangle => rectangle.y + rectangle.height)),
      ]
    })
    expect(qrBounds.every(bounds => JSON.stringify(bounds) === JSON.stringify(qrBounds[0]))).toBe(true)

    const nameText = winAnsiText('Oak')
    const dimensionText = winAnsiText('800×300×9 mm')
    const typeText = winAnsiText('Offcut')
    const grainText = winAnsiText('Grain: Length')
    const firstPage = operators[0] ?? ''
    const fontForText = (text: string) => {
      const position = firstPage.indexOf(`${text} Tj`)
      expect(position).toBeGreaterThanOrEqual(0)
      return [...firstPage.slice(0, position).matchAll(/\/([^\s/]+)\s+[\d.]+\s+Tf/gu)].at(-1)?.[1] ?? ''
    }
    expect(fontForText(nameText)).toContain('Bold')
    for (const text of [dimensionText, typeText, grainText]) {
      expect(fontForText(text)).not.toContain('Bold')
    }
    const versions = await Promise.all(document.labels.map(async item => {
      const matrix = await encodeStockLabelQr(item.qrContent)
      return (matrix.size - 17) / 4 + 1
    }))
    const commonVersion = Math.max(...versions)
    for (const item of document.labels) {
      const matrix = await encodeStockLabelQr(item.qrContent, commonVersion)
      expect(matrix.size).toBe(commonVersion * 4 + 17)
      expect(decodeMatrix(matrix)).toBe(item.qrContent)
    }
  })

  it('uses the largest whole-dot module size that fits the shared columns', async () => {
    const document = label({ widthMm: 50, heightMm: 40 })
    const firstLabel = document.labels[0]
    if (!firstLabel) {
      throw new Error('Expected a label.')
    }
    const matrix = await encodeStockLabelQr(firstLabel.qrContent)
    const measure = await measureWithHelvetica()
    const geometry = planStockLabelGeometry(document, matrix.size, measure)
    expect(geometry).not.toBeNull()
    if (!geometry) {
      return
    }
    const sideModules = matrix.size + 8
    const nextSize = sideModules * (geometry.moduleDots + 1) * dotPt
    const rightEdge = geometry.printableLeftPt + mmToPt(48) - mmToPt(0.5)
    expect(nextSize > geometry.heightPt || geometry.qrLeftPt + nextSize + geometry.textWidthPt > rightEdge).toBe(true)
    expect(geometry.moduleDots).toBeGreaterThanOrEqual(3)
  })
})
