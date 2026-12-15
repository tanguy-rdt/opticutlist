import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'
import type { StockLabelPdfDocument, StockLabelPdfResult } from '@/application/export/stock-label-service'
import { toMm, toPositiveUm } from '@/domain/geometry/units'

const POINTS_PER_MM = 72 / 25.4
const DOT_POINTS = 72 / 203
const PRINTABLE_WIDTH_LIMIT_MM = 48
const QUIET_ZONE_MODULES = 4
const MINIMUM_MODULE_DOTS = 3
const OUTER_MARGIN_MM = 1.25
const VERTICAL_MARGIN_MM = 1.5
const QR_TEXT_GAP_MM = 1
const MINIMUM_TEXT_WIDTH_MM = 10

export interface StockLabelQrMatrix {
  readonly size: number
  get(x: number, y: number): boolean
}

export interface StockLabelTextRow {
  readonly text: string
  readonly size: number
  readonly bold: boolean
  readonly leading: number
  readonly gapBefore: number
}

export interface StockLabelPdfLayout {
  readonly widthPt: number
  readonly heightPt: number
  readonly printableWidthMm: number
  readonly printableLeftPt: number
  readonly moduleDots: number
  readonly moduleSizePt: number
  readonly quietZoneModules: number
  readonly qrOuterSizePt: number
  readonly qrLeftPt: number
  readonly qrBottomPt: number
  readonly textXPt: number
  readonly textWidthPt: number
  readonly textRows: readonly StockLabelTextRow[]
}

export type StockLabelTextMeasure = (text: string, size: number, bold: boolean) => number

export async function encodeStockLabelQr(content: string): Promise<StockLabelQrMatrix> {
  const { correction, generate, mode } = await import('lean-qr')
  const hasNonAscii = Array.from(content).some(character => character.charCodeAt(0) > 127)
  const data = hasNonAscii ? mode.utf8(content) : content
  return generate(data, {
    minCorrectionLevel: correction.M,
    maxCorrectionLevel: correction.M,
  })
}

function words(text: string): string[] {
  return text.trim().split(/\s+/u).filter(Boolean)
}

function splitLongWord(word: string, width: number, size: number, measure: StockLabelTextMeasure): string[] | null {
  const chunks: string[] = []
  let chunk = ''
  for (const character of Array.from(word)) {
    const candidate = `${chunk}${character}`
    if (chunk && measure(candidate, size, true) > width) {
      chunks.push(chunk)
      chunk = character
    } else {
      chunk = candidate
    }
    if (measure(chunk, size, true) > width) {
      return null
    }
  }
  if (chunk) {
    chunks.push(chunk)
  }
  return chunks
}

function ellipsize(text: string, width: number, size: number, measure: StockLabelTextMeasure): string {
  const suffix = '...'
  const characters = Array.from(text.trimEnd())
  while (characters.length && measure(`${characters.join('')}${suffix}`, size, true) > width) {
    characters.pop()
  }
  return `${characters.join('').trimEnd()}${suffix}`
}

function wrapName(name: string, width: number, size: number, measure: StockLabelTextMeasure): { lines: string[]; truncated: boolean } | null {
  const lines: string[] = []
  let current = ''
  let truncated = false
  const tokens = words(name).flatMap(word => measure(word, size, true) > width ? splitLongWord(word, width, size, measure) ?? [word] : [word])

  for (const token of tokens) {
    const candidate = current ? `${current} ${token}` : token
    if (measure(candidate, size, true) <= width) {
      current = candidate
      continue
    }
    if (!current) {
      return null
    }
    lines.push(current)
    current = token
    if (lines.length === 2) {
      truncated = true
      break
    }
  }

  if (!truncated && current) {
    lines.push(current)
  }
  if (lines.length > 2) {
    lines.length = 2
    truncated = true
  }
  if (truncated) {
    const last = lines.length - 1
    const finalLine = ellipsize(lines[last] ?? '', width, size, measure)
    if (last < 0 || measure(finalLine, size, true) > width) {
      return null
    }
    lines[last] = finalLine
  }
  return lines.length ? { lines, truncated } : null
}

function wrapWords(text: string, width: number, size: number, bold: boolean, measure: StockLabelTextMeasure): string[] | null {
  const lines: string[] = []
  let current = ''
  for (const word of words(text)) {
    if (measure(word, size, bold) > width) {
      return null
    }
    const candidate = current ? `${current} ${word}` : word
    if (measure(candidate, size, bold) <= width) {
      current = candidate
    } else {
      if (!current) {
        return null
      }
      lines.push(current)
      current = word
    }
  }
  if (current) {
    lines.push(current)
  }
  return lines.length ? lines : null
}

function textRows(
  document: StockLabelPdfDocument,
  width: number,
  maxHeight: number,
  measure: StockLabelTextMeasure,
): StockLabelTextRow[] | null {
  for (const nameSize of [10, 9.5, 9, 8.5, 8, 7.5]) {
    for (const detailSize of [7, 6.5, 6]) {
      const name = wrapName(document.materialName, width, nameSize, measure)
      const dimensions = wrapWords(document.dimensions, width, detailSize, false, measure)
      const type = wrapWords(document.kind === 'offcut' ? 'Offcut' : 'Full panel', width, detailSize, false, measure)
      const grain = document.grainLabel
        ? wrapWords(document.grainLabel, width, detailSize, false, measure)
        : []
      if (!name || !dimensions || !type || !grain) {
        continue
      }

      const rows: StockLabelTextRow[] = []
      const addGroup = (lines: readonly string[], size: number, bold: boolean, gap: number) => {
        lines.forEach((text, index) => rows.push({
          text,
          size,
          bold,
          leading: size * 1.2,
          gapBefore: index === 0 ? gap : 0,
        }))
      }
      addGroup(name.lines, nameSize, true, 0)
      addGroup(dimensions, detailSize, false, 2)
      addGroup(type, detailSize, false, 1)
      addGroup(grain, detailSize, false, 1)
      if (rowsHeight(rows) <= maxHeight) {
        return rows
      }
    }
  }
  return null
}

function rowsHeight(rows: readonly StockLabelTextRow[]): number {
  return rows.reduce((height, row) => height + row.leading + row.gapBefore, 0)
}

function ceilToDot(value: number): number {
  return Math.ceil(value / DOT_POINTS) * DOT_POINTS
}

function floorToDot(value: number): number {
  return Math.floor(value / DOT_POINTS) * DOT_POINTS
}

function minimumTextWidth(document: StockLabelPdfDocument, measure: StockLabelTextMeasure): number {
  const requiredWords = [
    ...words(document.dimensions),
    ...words(document.kind === 'offcut' ? 'Offcut' : 'Full panel'),
    ...words(document.grainLabel ?? ''),
  ]
  const textWidth = requiredWords.reduce((maximum, word) => Math.max(maximum, measure(word, 6, false)), 0)
  return Math.max(MINIMUM_TEXT_WIDTH_MM * POINTS_PER_MM, textWidth)
}

export function planStockLabelLayout(
  document: StockLabelPdfDocument,
  matrixSize: number,
  measure: StockLabelTextMeasure,
): StockLabelPdfLayout | null {
  const widthUm = toPositiveUm(document.widthMm)
  const heightUm = toPositiveUm(document.heightMm)
  const printableWidthUm = Math.min(widthUm, toPositiveUm(PRINTABLE_WIDTH_LIMIT_MM))
  const printableWidthMm = toMm(printableWidthUm)
  const widthPt = toMm(widthUm) * POINTS_PER_MM
  const heightPt = toMm(heightUm) * POINTS_PER_MM
  const printableWidthPt = printableWidthMm * POINTS_PER_MM
  const printableLeftPt = (widthPt - printableWidthPt) / 2
  const contentLeftPt = ceilToDot(printableLeftPt + OUTER_MARGIN_MM * POINTS_PER_MM)
  const contentRightPt = printableLeftPt + printableWidthPt - OUTER_MARGIN_MM * POINTS_PER_MM
  const contentTopPt = heightPt - VERTICAL_MARGIN_MM * POINTS_PER_MM
  const contentBottomPt = VERTICAL_MARGIN_MM * POINTS_PER_MM
  const contentHeightPt = contentTopPt - contentBottomPt
  const textGapPt = QR_TEXT_GAP_MM * POINTS_PER_MM
  const minTextWidthPt = minimumTextWidth(document, measure)
  const quietModules = matrixSize + QUIET_ZONE_MODULES * 2
  const maxQrSizePt = Math.min(contentHeightPt, contentRightPt - contentLeftPt - textGapPt - minTextWidthPt)
  const maxModuleDots = Math.floor(maxQrSizePt / (quietModules * DOT_POINTS))

  for (let moduleDots = maxModuleDots; moduleDots >= MINIMUM_MODULE_DOTS; moduleDots--) {
    const moduleSizePt = moduleDots * DOT_POINTS
    const qrOuterSizePt = quietModules * moduleSizePt
    const qrLeftPt = contentLeftPt
    const textXPt = qrLeftPt + qrOuterSizePt + textGapPt
    const textWidthPt = contentRightPt - textXPt
    const rows = textRows(document, textWidthPt, contentHeightPt, measure)
    if (!rows) {
      continue
    }

    const qrBottomPt = floorToDot(contentBottomPt + (contentHeightPt - qrOuterSizePt) / 2)
    return {
      widthPt,
      heightPt,
      printableWidthMm,
      printableLeftPt,
      moduleDots,
      moduleSizePt,
      quietZoneModules: QUIET_ZONE_MODULES,
      qrOuterSizePt,
      qrLeftPt,
      qrBottomPt,
      textXPt,
      textWidthPt,
      textRows: rows,
    }
  }

  return null
}

class UnsupportedPdfCharactersError extends Error {}

function measureWithFonts(regular: PDFFont, bold: PDFFont): StockLabelTextMeasure {
  return (text, size, isBold) => (isBold ? bold : regular).widthOfTextAtSize(text, size)
}

function assertFontSupportsText(font: PDFFont, text: string): void {
  try {
    font.encodeText(text)
  } catch {
    throw new UnsupportedPdfCharactersError(`The PDF font cannot display “${text}”.`)
  }
}

function isQrCapacityError(cause: unknown): boolean {
  return cause instanceof Error && 'code' in cause && cause.code === 4
}

function drawQr(page: ReturnType<PDFDocument['addPage']>, matrix: StockLabelQrMatrix, layout: StockLabelPdfLayout): void {
  const matrixLeft = layout.qrLeftPt + layout.quietZoneModules * layout.moduleSizePt
  const matrixBottom = layout.qrBottomPt + layout.quietZoneModules * layout.moduleSizePt
  for (let row = 0; row < matrix.size; row++) {
    let column = 0
    while (column < matrix.size) {
      if (!matrix.get(column, row)) {
        column++
        continue
      }
      const start = column
      while (column < matrix.size && matrix.get(column, row)) {
        column++
      }
      page.drawRectangle({
        x: matrixLeft + start * layout.moduleSizePt,
        y: matrixBottom + (matrix.size - row - 1) * layout.moduleSizePt,
        width: (column - start) * layout.moduleSizePt,
        height: layout.moduleSizePt,
        color: rgb(0, 0, 0),
      })
    }
  }
}

function drawText(page: ReturnType<PDFDocument['addPage']>, layout: StockLabelPdfLayout, regular: PDFFont, bold: PDFFont): void {
  const usedHeight = rowsHeight(layout.textRows)
  const contentTopPt = layout.heightPt - VERTICAL_MARGIN_MM * POINTS_PER_MM
  let baseline = contentTopPt - (contentTopPt - VERTICAL_MARGIN_MM * POINTS_PER_MM - usedHeight) / 2
  for (const row of layout.textRows) {
    baseline -= row.gapBefore
    baseline -= row.size
    page.drawText(row.text, {
      x: layout.textXPt,
      y: baseline,
      size: row.size,
      font: row.bold ? bold : regular,
      color: rgb(0, 0, 0),
    })
    baseline -= row.leading - row.size
  }
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('Label generation cancelled.', 'AbortError')
  }
}

export async function generateStockLabelPdf(
  document: StockLabelPdfDocument,
  signal?: AbortSignal,
): Promise<StockLabelPdfResult> {
  try {
    checkCancelled(signal)
    let matrix: StockLabelQrMatrix
    try {
      matrix = await encodeStockLabelQr(document.qrContent)
    } catch (cause) {
      if (isQrCapacityError(cause)) {
        return { ok: false, error: { kind: 'labelTooSmall' } }
      }
      throw cause
    }
    checkCancelled(signal)
    const pdf = await PDFDocument.create()
    const regular = await pdf.embedFont(StandardFonts.Helvetica)
    const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
    assertFontSupportsText(bold, document.materialName)
    assertFontSupportsText(regular, document.dimensions)
    assertFontSupportsText(regular, document.kind === 'offcut' ? 'Offcut' : 'Full panel')
    if (document.grainLabel) {
      assertFontSupportsText(regular, document.grainLabel)
    }
    const layout = planStockLabelLayout(document, matrix.size, measureWithFonts(regular, bold))
    if (!layout) {
      return { ok: false, error: { kind: 'labelTooSmall' } }
    }

    for (let index = 0; index < document.copies; index++) {
      checkCancelled(signal)
      const page = pdf.addPage([layout.widthPt, layout.heightPt])
      page.drawRectangle({
        x: 0,
        y: 0,
        width: layout.widthPt,
        height: layout.heightPt,
        color: rgb(1, 1, 1),
      })
      drawQr(page, matrix, layout)
      drawText(page, layout, regular, bold)
    }
    checkCancelled(signal)
    const savedBytes = await pdf.save()
    const bytes = new Uint8Array(savedBytes.byteLength)
    bytes.set(savedBytes)
    return { ok: true, bytes }
  } catch (cause) {
    if (cause instanceof UnsupportedPdfCharactersError) {
      return { ok: false, error: { kind: 'unsupportedCharacters' } }
    }
    throw cause
  }
}