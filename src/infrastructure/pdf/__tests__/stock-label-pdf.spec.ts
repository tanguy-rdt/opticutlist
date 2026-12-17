import { TextDecoder, TextEncoder } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import jsQR from 'jsqr'
import { PDFArray, PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib'
import PDFRawStream from 'pdf-lib/cjs/core/objects/PDFRawStream.js'
import { decodePDFRawStream } from 'pdf-lib/cjs/core/streams/decode.js'
import type { StockLabelPdfDocument, StockLabelPdfItem } from '@/application/export/stock-label-service'
import {
  encodeStockLabelQr,
  generateStockLabelPdf,
  planStockLabelGeometry,
  planStockLabelLayout,
  type StockLabelTextMeasure,
} from '../stock-label-pdf'

const mmToPt = (millimeters: number) => millimeters * 72 / 25.4
const dotMm = 25.4 / 203
const dotPt = 72 / 203
const stockItemId = '550e8400-e29b-41d4-a716-446655440000'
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
  copies: 1,
  qrContent: stockItemId,
  materialName: 'Birch plywood',
  dimensions: '800×400.5×18 mm',
  kind: 'offcut',
  grainLabel: 'Grain: Length',
  ...overrides,
})

const label = (overrides: Partial<StockLabelPdfDocument> = {}): StockLabelPdfDocument => ({
  widthMm: 40,
  heightMm: 30,
  allowLowErrorCorrection: false,
  labels: [labelItem()],
  ...overrides,
})

interface Rectangle {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

interface Bounds {
  readonly left: number
  readonly bottom: number
  readonly right: number
  readonly top: number
}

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

function blackRectangles(content: string): Rectangle[] {
  return [...content.matchAll(/q\n0 0 0 rg\n0 w\n\[\] 0 d\n1 0 0 1 ([\d.]+) ([\d.]+) cm[\s\S]*?0 0 m\n0 ([\d.]+) l\n([\d.]+) [\d.]+ l\n[\d.]+ 0 l\nh\nf\nQ/gu)].map(match => ({
    x: Number(match[1]),
    y: Number(match[2]),
    width: Number(match[4]),
    height: Number(match[3]),
  }))
}

function qrBounds(content: string): Bounds {
  const rectangles = blackRectangles(content)
  if (!rectangles.length) {
    throw new Error('Expected vector QR modules.')
  }
  return {
    left: Math.min(...rectangles.map(rectangle => rectangle.x)),
    bottom: Math.min(...rectangles.map(rectangle => rectangle.y)),
    right: Math.max(...rectangles.map(rectangle => rectangle.x + rectangle.width)),
    top: Math.max(...rectangles.map(rectangle => rectangle.y + rectangle.height)),
  }
}

function qrMatrixFromPdf(content: string, size: number): Awaited<ReturnType<typeof encodeStockLabelQr>> {
  const bounds = qrBounds(content)
  const rectangles = blackRectangles(content)
  const moduleSizePt = (bounds.right - bounds.left) / size
  return {
    size,
    get(x, y) {
      const sampleX = bounds.left + (x + 0.5) * moduleSizePt
      const sampleY = bounds.bottom + (size - y - 0.5) * moduleSizePt
      return rectangles.some(rectangle => sampleX >= rectangle.x
        && sampleX < rectangle.x + rectangle.width
        && sampleY >= rectangle.y
        && sampleY < rectangle.y + rectangle.height)
    },
  }
}

function textX(content: string): number {
  const position = content.match(/1 0 0 1 ([\d.]+) [\d.]+ Tm/u)?.[1]
  if (!position) {
    throw new Error('Expected a text-column position.')
  }
  return Number(position)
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

async function measureWithHelvetica(): Promise<StockLabelTextMeasure> {
  const pdf = await PDFDocument.create()
  const regular = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  return (text, size, isBold) => (isBold ? bold : regular).widthOfTextAtSize(text, size)
}

async function generatedPage(document: StockLabelPdfDocument): Promise<{ pdf: PDFDocument; content: string }> {
  const result = await generateStockLabelPdf(document)
  if (!result.ok) {
    throw new Error(`Expected label generation to succeed: ${JSON.stringify(result.error)}`)
  }
  const pdf = await PDFDocument.load(result.bytes)
  return { pdf, content: pageOperators(pdf, 0) }
}

function winAnsiText(text: string): string {
  return `<${Array.from(text).map(character => character.charCodeAt(0).toString(16).padStart(2, '0')).join('').toUpperCase()}>`
}

function fontForText(pdf: PDFDocument, pageNumber: number, content: string, text: string): string {
  const position = content.indexOf(`${winAnsiText(text)} Tj`)
  if (position < 0) {
    throw new Error(`Expected text ${text} in PDF.`)
  }
  const resourceName = [...content.slice(0, position).matchAll(/\/([^\s/]+)\s+[\d.]+\s+Tf/gu)].at(-1)?.[1]
  const page = pdf.getPages()[pageNumber]
  const fonts = page?.node.Resources()?.lookup(PDFName.of('Font'), PDFDict)
  if (!resourceName || !fonts) {
    throw new Error(`Expected a font resource for ${text}.`)
  }
  const font = fonts.lookup(PDFName.of(resourceName), PDFDict)
  const baseFont = font.lookup(PDFName.of('BaseFont'))
  if (!baseFont) {
    throw new Error(`Expected a base font for ${text}.`)
  }
  return baseFont.toString()
}

describe('stock label PDF', () => {
  it('prints all requested dimensions, including 543×543×543 mm, at every preset size', async () => {
    for (const [widthMm, heightMm] of [[40, 30], [50, 30], [50, 40]] as const) {
      for (const dimensions of ['543×543×543 mm', '800×300×9 mm', '2500×1250×19 mm']) {
        const document = label({ widthMm, heightMm, labels: [labelItem({ dimensions })] })
        const { pdf, content } = await generatedPage(document)
        expect(pdf.getPageCount()).toBe(1)
        expect(content.match(new RegExp(`${winAnsiText(dimensions)} Tj`, 'gu'))).toHaveLength(1)
      }
    }
  })

  it('uses a raw UUID QR payload in browser mode and fits the expected whole-dot size with clear margins', async () => {
    const matrix = await encodeStockLabelQr(stockItemId)
    expect(decodeMatrix(matrix)).toBe(stockItemId)
    expect(matrix.size).toBe(29)

    for (const [widthMm, heightMm, expectedMm, expectedDots] of [
      [40, 30, 18.1, 5],
      [50, 30, 21.8, 6],
      [50, 40, 21.8, 6],
    ] as const) {
      const { pdf, content } = await generatedPage(label({ widthMm, heightMm }))
      const bounds = qrBounds(content)
      const qrWidthMm = (bounds.right - bounds.left) / mmToPt(1)
      const qrHeightMm = (bounds.top - bounds.bottom) / mmToPt(1)
      const moduleDots = qrWidthMm / (matrix.size * dotMm)
      const printableLeftMm = (widthMm - Math.min(widthMm, 48)) / 2
      const textLeftMm = textX(content) / mmToPt(1)
      const qrLeftMm = bounds.left / mmToPt(1)
      const qrRightMm = bounds.right / mmToPt(1)

      expect(pdf.getPageCount()).toBe(1)
      expect(qrWidthMm).toBeCloseTo(expectedMm, 1)
      expect(qrHeightMm).toBeCloseTo(expectedMm, 1)
      expect(moduleDots).toBeCloseTo(expectedDots, 6)
      expect(qrLeftMm - printableLeftMm).toBeGreaterThanOrEqual(1)
      expect(heightMm - bounds.top / mmToPt(1)).toBeGreaterThanOrEqual(1.5)
      expect(bounds.bottom / mmToPt(1)).toBeGreaterThanOrEqual(1.5)
      expect(textLeftMm - qrRightMm).toBeGreaterThanOrEqual(1.5)
      expect(textLeftMm - qrRightMm - 1.5).toBeGreaterThanOrEqual(qrLeftMm - printableLeftMm - 1 - 0.02)
      expect(moduleDots).toBeCloseTo(Math.round(moduleDots), 6)
      expect(decodeMatrix(qrMatrixFromPdf(content, matrix.size))).toBe(stockItemId)
    }
  })

  it('encodes server URLs and uses level L only when it increases the shared module size', async () => {
    const qrContent = `https://stock.example.test/wood/#/stock?item=${stockItemId}`
    const document = label({
      widthMm: 50,
      heightMm: 40,
      allowLowErrorCorrection: true,
      labels: [labelItem({ qrContent })],
    })
    const measure = await measureWithHelvetica()
    const matrixM = await encodeStockLabelQr(qrContent, { correction: 'M' })
    const matrixL = await encodeStockLabelQr(qrContent, { correction: 'L' })
    const geometryM = planStockLabelGeometry(document, matrixM.size, [document.labels[0]?.dimensions ?? ''], measure)
    const geometryL = planStockLabelGeometry(document, matrixL.size, [document.labels[0]?.dimensions ?? ''], measure)
    const expectedLevel = geometryL && geometryM && geometryL.moduleDots > geometryM.moduleDots ? 'L' : 'M'
    const expectedMatrix = expectedLevel === 'L' ? matrixL : matrixM
    const { content } = await generatedPage(document)
    const bounds = qrBounds(content)
    const actualMatrix = qrMatrixFromPdf(content, expectedMatrix.size)

    expect(decodeMatrix(expectedMatrix)).toBe(qrContent)
    expect(decodeMatrix(actualMatrix)).toBe(qrContent)
    expect(Array.from({ length: expectedMatrix.size }, (_, y) => Array.from({ length: expectedMatrix.size }, (_, x) => actualMatrix.get(x, y))))
      .toEqual(Array.from({ length: expectedMatrix.size }, (_, y) => Array.from({ length: expectedMatrix.size }, (_, x) => expectedMatrix.get(x, y))))
    expect((bounds.right - bounds.left) / dotPt / expectedMatrix.size).toBe(expectedLevel === 'L' ? geometryL?.moduleDots : geometryM?.moduleDots)
  })

  it('keeps QR position, size, text column, and fixed font sizes identical across a mixed batch', async () => {
    const document = label({ widthMm: 50, heightMm: 40, labels: [
      labelItem({ qrContent: stockItemId, materialName: 'Oak', dimensions: '800×300×9 mm' }),
      labelItem({ qrContent: `https://stock.example.test/item/${'x'.repeat(90)}`, materialName: 'European steamed beech plywood solid oak veneer', dimensions: '2500×1250×19 mm' }),
      labelItem({ qrContent: 'another-stock-reference', materialName: 'Maple', dimensions: '1200×600×18 mm', kind: 'fullPanel' }),
    ] })
    const result = await generateStockLabelPdf(document)
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const pdf = await PDFDocument.load(result.bytes)
    const pages = pdf.getPages().map((_, index) => pageOperators(pdf, index))
    const bounds = pages.map(qrBounds)
    const positions = pages.map(textX)
    const fontSizes = pages.map(content => [...content.matchAll(/\/[^\s/]+\s+([\d.]+)\s+Tf/gu)].map(match => Number(match[1])))

    expect(pdf.getPageCount()).toBe(3)
    expect(bounds.every(value => JSON.stringify(value) === JSON.stringify(bounds[0]))).toBe(true)
    expect(new Set(positions).size).toBe(1)
    expect(fontSizes.every(sizes => sizes.every(size => size === 7 || size === 9))).toBe(true)
    expect(fontSizes.every(sizes => new Set(sizes).size === 2)).toBe(true)
    expect(fontSizes.every(sizes => sizes.includes(7) && sizes.includes(9))).toBe(true)

    const firstPage = pages[0] ?? ''
    const boldFont = fontForText(pdf, 0, firstPage, 'Oak')
    const regularFont = fontForText(pdf, 0, firstPage, '800×300×9 mm')
    expect(boldFont).not.toBe(regularFont)
    for (const text of ['800×300×9 mm', 'Offcut', 'Grain: Length']) {
      expect(fontForText(pdf, 0, firstPage, text)).toBe(regularFont)
    }
  })

  it('reduces regular text document-wide for decimal dimensions before widening the column', async () => {
    const dimensions = '2500.123×1250.456×19.789 mm'
    const document = label({ widthMm: 50, heightMm: 30, labels: [
      labelItem({ dimensions }),
      labelItem({ dimensions: '800×300×9 mm', materialName: 'Oak' }),
    ] })
    const result = await generateStockLabelPdf(document)
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const pdf = await PDFDocument.load(result.bytes)
    const pages = pdf.getPages().map((_, index) => pageOperators(pdf, index))
    expect(pages).toHaveLength(2)
    const dimensionLines = [dimensions, '800×300×9 mm']
    const regularSizes = pages.map((content, index) => {
      const dimensionLine = dimensionLines[index]
      expect(dimensionLine).toBeDefined()
      expect(content).toContain(`${winAnsiText(dimensionLine ?? '')} Tj`)
      const position = content.indexOf(`${winAnsiText(dimensionLine ?? '')} Tj`)
      const regularSize = [...content.slice(0, position).matchAll(/\/[^\s/]+\s+([\d.]+)\s+Tf/gu)].at(-1)?.[1]
      expect(Number(regularSize)).toBeLessThan(7)
      expect(Number(regularSize)).toBeGreaterThanOrEqual(5)
      return Number(regularSize)
    })
    expect(new Set(regularSizes).size).toBe(1)
  })

  it('keeps material names bold and ellipsized to at most three lines, and accepts accented text', async () => {
    const longNameItem = labelItem({ materialName: 'European steamed beech plywood solid oak veneer' })
    const layout = planStockLabelLayout(label(), longNameItem, 29, await measureWithHelvetica())
    const nameRows = layout?.textRows.filter(row => row.bold) ?? []
    expect(nameRows.length).toBeLessThanOrEqual(3)
    expect(nameRows.at(-1)?.text.endsWith('...')).toBe(true)

    const document = label({ labels: [longNameItem] })
    const result = await generateStockLabelPdf(document)
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const accented = await generateStockLabelPdf(label({ labels: [labelItem({ materialName: 'Chêne massif' })] }))
    expect(accented.ok).toBe(true)
  })

  it('returns typed indexed errors for unsupported text and layouts that cannot fit', async () => {
    expect(await generateStockLabelPdf(label({ labels: [labelItem({ materialName: 'Oak 🌳' })] }))).toEqual({
      ok: false,
      error: { kind: 'labelIssues', issues: [{ index: 0, kind: 'unsupportedCharacters' }] },
    })
    expect(await generateStockLabelPdf(label({ widthMm: 20, heightMm: 20 }))).toMatchObject({
      ok: false,
      error: { kind: 'labelIssues', issues: [{ index: 0, kind: 'labelTooSmall' }] },
    })
    expect(await generateStockLabelPdf(label({ labels: [labelItem({ qrContent: 'X'.repeat(10_000) })] }))).toMatchObject({
      ok: false,
      error: { kind: 'labelIssues', issues: [{ index: 0, kind: 'labelTooSmall' }] },
    })
    expect(await generateStockLabelPdf(label({ labels: [labelItem({ dimensions: `${'8'.repeat(120)} mm` })] }))).toMatchObject({
      ok: false,
      error: { kind: 'labelIssues', issues: [{ index: 0, kind: 'labelTooSmall' }] },
    })
  })

  it('does not emit image XObjects and writes one page for each copy', async () => {
    const result = await generateStockLabelPdf(label({ labels: [labelItem({ copies: 3 })] }))
    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }
    const pdf = await PDFDocument.load(result.bytes)
    expect(pdf.getPageCount()).toBe(3)
    expect(new TextDecoder().decode(result.bytes)).not.toContain('/Subtype /Image')
  })
})
