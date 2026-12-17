import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'
import type { StockLabelPdfDocument, StockLabelPdfItem, StockLabelPdfItemError, StockLabelPdfResult } from '@/application/export/stock-label-service'
import { toMm, toPositiveUm } from '@/domain/geometry/units'

const POINTS_PER_MM = 72 / 25.4
const DOT_POINTS = 72 / 203
const PRINTABLE_WIDTH_LIMIT_MM = 48
const QUIET_ZONE_MODULES = 4
const MINIMUM_MODULE_DOTS = 3
const OUTER_MARGIN_MM = 1.25
const VERTICAL_MARGIN_MM = 1.5
const QR_TEXT_GAP_MM = 1
const MINIMUM_TEXT_WIDTH_MM = 9
const DIMENSION_GAP_MM = 0.7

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
  readonly nameAndDetailRows: readonly StockLabelTextRow[]
  readonly dimensionRow: StockLabelTextRow
  readonly dimensionXPt: number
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

function wrapName(name: string, width: number, size: number, measure: StockLabelTextMeasure): string[] | null {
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
  return lines.length ? lines : null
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

function rowsHeight(rows: readonly StockLabelTextRow[]): number {
  return rows.reduce((height, row) => height + row.leading + row.gapBefore, 0)
}

function ceilToDot(value: number): number {
  return Math.ceil(value / DOT_POINTS) * DOT_POINTS
}

function floorToDot(value: number): number {
  return Math.floor(value / DOT_POINTS) * DOT_POINTS
}

function makeTextRows(label: StockLabelPdfItem, width: number, measure: StockLabelTextMeasure): StockLabelTextRow[] | null {
  for (const nameSize of [10, 9.5, 9, 8.5, 8, 7.5, 7]) {
    const nameLines = wrapName(label.materialName, width, nameSize, measure)
    if (!nameLines) {
      continue
    }
    for (const detailSize of [7, 6.5, 6]) {
      const type = wrapWords(label.kind === 'offcut' ? 'Offcut' : 'Full panel', width, detailSize, false, measure)
      const grain = label.grainLabel ? wrapWords(label.grainLabel, width, detailSize, false, measure) : []
      if (!type || !grain) {
        continue
      }
      const rows: StockLabelTextRow[] = []
      nameLines.forEach(text => rows.push({
        text,
        size: nameSize,
        bold: true,
        leading: nameSize * 1.2,
        gapBefore: 0,
      }))
      type.forEach((text, index) => rows.push({
        text,
        size: detailSize,
        bold: false,
        leading: detailSize * 1.2,
        gapBefore: index === 0 ? 2 : 0,
      }))
      grain.forEach((text, index) => rows.push({
        text,
        size: detailSize,
        bold: false,
        leading: detailSize * 1.2,
        gapBefore: index === 0 ? 1 : 0,
      }))
      return rows
    }
  }
  return null
}

export function planStockLabelLayout(
  document: Pick<StockLabelPdfDocument, 'widthMm' | 'heightMm'>,
  label: StockLabelPdfItem,
  matrixSize: number,
  measure: StockLabelTextMeasure,
): StockLabelPdfLayout | null {
  const widthPt = toPositiveUm(document.widthMm) / 1000 * POINTS_PER_MM
  const heightPt = toPositiveUm(document.heightMm) / 1000 * POINTS_PER_MM
  const printableWidthMm = Math.min(document.widthMm, PRINTABLE_WIDTH_LIMIT_MM)
  const printableWidthPt = toMm(toPositiveUm(printableWidthMm)) * POINTS_PER_MM
  const printableLeftPt = (widthPt - printableWidthPt) / 2
  const marginPt = OUTER_MARGIN_MM * POINTS_PER_MM
  const verticalMarginPt = VERTICAL_MARGIN_MM * POINTS_PER_MM
  const gapPt = QR_TEXT_GAP_MM * POINTS_PER_MM
  const dimensionGapPt = DIMENSION_GAP_MM * POINTS_PER_MM
  const dimensionWidthPt = printableWidthPt - marginPt * 2
  const sideModules = matrixSize + QUIET_ZONE_MODULES * 2

  for (let dimensionSize = 12; dimensionSize >= 7; dimensionSize -= 0.5) {
    if (measure(label.dimensions, dimensionSize, true) > dimensionWidthPt) {
      continue
    }
    const dimensionRow: StockLabelTextRow = {
      text: label.dimensions,
      size: dimensionSize,
      bold: true,
      leading: dimensionSize * 1.2,
      gapBefore: 0,
    }
    const qrAvailableHeightPt = heightPt - verticalMarginPt * 2 - dimensionRow.leading - dimensionGapPt
    const qrAvailableWidthPt = dimensionWidthPt - gapPt - MINIMUM_TEXT_WIDTH_MM * POINTS_PER_MM
    const maximumDots = Math.floor(Math.min(qrAvailableHeightPt, qrAvailableWidthPt) / (sideModules * DOT_POINTS))

    for (let moduleDots = maximumDots; moduleDots >= MINIMUM_MODULE_DOTS; moduleDots--) {
      const moduleSizePt = moduleDots * DOT_POINTS
      const qrOuterSizePt = sideModules * moduleSizePt
      const qrLeftPt = ceilToDot(printableLeftPt + marginPt)
      const qrBottomPt = floorToDot(heightPt - verticalMarginPt - qrOuterSizePt)
      const textXPt = qrLeftPt + qrOuterSizePt + gapPt
      const contentRightPt = printableLeftPt + printableWidthPt - marginPt
      const textWidthPt = contentRightPt - textXPt
      const minimumQrBottomPt = verticalMarginPt + dimensionRow.leading + dimensionGapPt
      if (qrBottomPt < minimumQrBottomPt || textWidthPt < MINIMUM_TEXT_WIDTH_MM * POINTS_PER_MM) {
        continue
      }
      const nameAndDetailRows = makeTextRows(label, textWidthPt, measure)
      if (!nameAndDetailRows || rowsHeight(nameAndDetailRows) > qrAvailableHeightPt) {
        continue
      }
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
        nameAndDetailRows,
        dimensionRow,
        dimensionXPt: printableLeftPt + marginPt,
      }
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

function drawRows(page: ReturnType<PDFDocument['addPage']>, rows: readonly StockLabelTextRow[], x: number, top: number, fontWidth: number, regular: PDFFont, bold: PDFFont): void {
  let baseline = top
  for (const row of rows) {
    baseline -= row.gapBefore + row.size
    page.drawText(row.text, {
      x,
      y: baseline,
      size: row.size,
      font: row.bold ? bold : regular,
      color: rgb(0, 0, 0),
      maxWidth: fontWidth,
    })
    baseline -= row.leading - row.size
  }
}

function drawLabel(
  page: ReturnType<PDFDocument['addPage']>,
  matrix: StockLabelQrMatrix,
  layout: StockLabelPdfLayout,
  regular: PDFFont,
  bold: PDFFont,
): void {
  page.drawRectangle({ x: 0, y: 0, width: layout.widthPt, height: layout.heightPt, color: rgb(1, 1, 1) })
  drawQr(page, matrix, layout)
  const textTop = layout.heightPt - VERTICAL_MARGIN_MM * POINTS_PER_MM
  drawRows(page, layout.nameAndDetailRows, layout.textXPt, textTop, layout.textWidthPt, regular, bold)
  page.drawText(layout.dimensionRow.text, {
    x: layout.dimensionXPt,
    y: VERTICAL_MARGIN_MM * POINTS_PER_MM,
    size: layout.dimensionRow.size,
    font: bold,
    color: rgb(0, 0, 0),
  })
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('Label generation cancelled.', 'AbortError')
  }
}

interface LabelPlan {
  readonly index: number
  readonly label: StockLabelPdfItem
  readonly matrix: StockLabelQrMatrix
  readonly layout: StockLabelPdfLayout
}

export async function generateStockLabelPdf(
  document: StockLabelPdfDocument,
  signal?: AbortSignal,
): Promise<StockLabelPdfResult> {
  checkCancelled(signal)
  const pdf = await PDFDocument.create()
  const regular = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const plans: LabelPlan[] = []
  const issues: { index: number; kind: StockLabelPdfItemError }[] = []

  for (let index = 0; index < document.labels.length; index++) {
    checkCancelled(signal)
    const label = document.labels[index]
    if (!label) {
      continue
    }
    let matrix: StockLabelQrMatrix
    try {
      matrix = await encodeStockLabelQr(label.qrContent)
    } catch (cause) {
      if (isQrCapacityError(cause)) {
        issues.push({ index, kind: 'labelTooSmall' })
        continue
      }
      throw cause
    }
    checkCancelled(signal)
    try {
      assertFontSupportsText(bold, label.materialName)
      assertFontSupportsText(bold, label.dimensions)
      assertFontSupportsText(regular, label.kind === 'offcut' ? 'Offcut' : 'Full panel')
      if (label.grainLabel) {
        assertFontSupportsText(regular, label.grainLabel)
      }
    } catch (cause) {
      if (cause instanceof UnsupportedPdfCharactersError) {
        issues.push({ index, kind: 'unsupportedCharacters' })
        continue
      }
      throw cause
    }
    const layout = planStockLabelLayout(document, label, matrix.size, measureWithFonts(regular, bold))
    if (!layout) {
      issues.push({ index, kind: 'labelTooSmall' })
      continue
    }
    plans.push({ index, label, matrix, layout })
  }

  if (issues.length) {
    return { ok: false, error: { kind: 'labelIssues', issues } }
  }

  for (const plan of plans) {
    for (let copy = 0; copy < plan.label.copies; copy++) {
      checkCancelled(signal)
      const page = pdf.addPage([plan.layout.widthPt, plan.layout.heightPt])
      drawLabel(page, plan.matrix, plan.layout, regular, bold)
    }
  }
  checkCancelled(signal)
  const savedBytes = await pdf.save()
  const bytes = new Uint8Array(savedBytes.byteLength)
  bytes.set(savedBytes)
  return { ok: true, bytes }
}
