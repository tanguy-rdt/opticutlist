import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'
import type { StockLabelPdfDocument, StockLabelPdfItem, StockLabelPdfItemError, StockLabelPdfResult } from '@/application/export/stock-label-service'
import { toMm, toPositiveUm } from '@/domain/geometry/units'

const POINTS_PER_MM = 72 / 25.4
const DOT_POINTS = 72 / 203
const PRINTABLE_WIDTH_LIMIT_MM = 48
const QUIET_ZONE_MODULES = 4
const MINIMUM_MODULE_DOTS = 3
const RIGHT_EDGE_MARGIN_MM = 0.5
const REFERENCE_DIMENSIONS = '2500×1250×19 mm'
const NAME_LINE_LIMIT = 3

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
  readonly dimensionRow: StockLabelTextRow
  readonly textTopPt: number
  readonly fontSize: number
}

export type StockLabelPdfGeometry = Omit<StockLabelPdfLayout, 'textRows' | 'dimensionRow' | 'textTopPt'>

export type StockLabelTextMeasure = (text: string, size: number, bold: boolean) => number

export async function encodeStockLabelQr(content: string, version?: number): Promise<StockLabelQrMatrix> {
  const { correction, generate, mode } = await import('lean-qr')
  const hasNonAscii = Array.from(content).some(character => character.charCodeAt(0) > 127)
  const data = hasNonAscii ? mode.utf8(content) : content
  return generate(data, {
    minCorrectionLevel: correction.M,
    maxCorrectionLevel: correction.M,
    ...(version === undefined ? {} : { minVersion: version, maxVersion: version }),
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
    if (lines.length === NAME_LINE_LIMIT) {
      truncated = true
      break
    }
  }

  if (!truncated && current) {
    lines.push(current)
  }
  if (lines.length > NAME_LINE_LIMIT) {
    lines.length = NAME_LINE_LIMIT
    truncated = true
  }
  if (truncated) {
    const last = Math.min(lines.length, NAME_LINE_LIMIT) - 1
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

export function planStockLabelGeometry(
  document: Pick<StockLabelPdfDocument, 'widthMm' | 'heightMm'>,
  matrixSize: number,
  measure: StockLabelTextMeasure,
): StockLabelPdfGeometry | null {
  const widthUm = toPositiveUm(document.widthMm)
  const heightUm = toPositiveUm(document.heightMm)
  const widthPt = toMm(widthUm) * POINTS_PER_MM
  const heightPt = toMm(heightUm) * POINTS_PER_MM
  const printableWidthMm = toMm(Math.min(widthUm, PRINTABLE_WIDTH_LIMIT_MM * 1000))
  const printableWidthPt = printableWidthMm * POINTS_PER_MM
  const printableLeftPt = (widthPt - printableWidthPt) / 2
  const contentRightPt = printableLeftPt + printableWidthPt - RIGHT_EDGE_MARGIN_MM * POINTS_PER_MM
  const qrLeftPt = ceilToDot(printableLeftPt)
  const fontSize = widthUm < 50_000 ? 6.5 : 7.5
  const textWidthPt = measure(REFERENCE_DIMENSIONS, fontSize, false)
  const availableQrWidthPt = contentRightPt - qrLeftPt - textWidthPt
  const sideModules = matrixSize + QUIET_ZONE_MODULES * 2
  const moduleDots = Math.floor(Math.min(availableQrWidthPt, heightPt) / (sideModules * DOT_POINTS))
  if (moduleDots < MINIMUM_MODULE_DOTS || textWidthPt <= 0) {
    return null
  }
  const moduleSizePt = moduleDots * DOT_POINTS
  const qrOuterSizePt = sideModules * moduleSizePt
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
    qrBottomPt: floorToDot((heightPt - qrOuterSizePt) / 2),
    textXPt: qrLeftPt + qrOuterSizePt,
    textWidthPt,
    fontSize,
  }
}

export function planStockLabelText(
  geometry: StockLabelPdfGeometry,
  label: StockLabelPdfItem,
  measure: StockLabelTextMeasure,
): Pick<StockLabelPdfLayout, 'textRows' | 'dimensionRow' | 'textTopPt'> | null {
  const { fontSize, textWidthPt } = geometry
  if (measure(label.dimensions, fontSize, false) > textWidthPt) {
    return null
  }
  const nameLines = wrapName(label.materialName, textWidthPt, fontSize, measure)
  const typeLines = wrapWords(label.kind === 'offcut' ? 'Offcut' : 'Full panel', textWidthPt, fontSize, false, measure)
  const grainLines = label.grainLabel ? wrapWords(label.grainLabel, textWidthPt, fontSize, false, measure) : []
  if (!nameLines || !typeLines || !grainLines) {
    return null
  }
  const makeRow = (text: string, bold: boolean, gapBefore = 0): StockLabelTextRow => ({
    text,
    size: fontSize,
    bold,
    leading: fontSize * 1.2,
    gapBefore,
  })
  const dimensionRow = makeRow(label.dimensions, false, POINTS_PER_MM * 0.25)
  const rows: StockLabelTextRow[] = [
    ...nameLines.map((text, index) => makeRow(text, true, index === 0 ? 0 : 0)),
    dimensionRow,
    ...typeLines.map((text, index) => makeRow(text, false, index === 0 ? POINTS_PER_MM * 0.25 : 0)),
    ...grainLines.map((text, index) => makeRow(text, false, index === 0 ? POINTS_PER_MM * 0.25 : 0)),
  ]
  if (rowsHeight(rows) > geometry.heightPt) {
    return null
  }
  return {
    textRows: rows,
    dimensionRow,
    textTopPt: (geometry.heightPt + rowsHeight(rows)) / 2,
  }
}

export function planStockLabelLayout(
  document: Pick<StockLabelPdfDocument, 'widthMm' | 'heightMm'>,
  label: StockLabelPdfItem,
  matrixSize: number,
  measure: StockLabelTextMeasure,
): StockLabelPdfLayout | null {
  const geometry = planStockLabelGeometry(document, matrixSize, measure)
  const text = geometry ? planStockLabelText(geometry, label, measure) : null
  return geometry && text ? { ...geometry, ...text } : null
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
  drawRows(page, layout.textRows, layout.textXPt, layout.textTopPt, layout.textWidthPt, regular, bold)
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

interface LabelCandidate {
  readonly index: number
  readonly label: StockLabelPdfItem
  readonly matrix: StockLabelQrMatrix
}

function qrVersion(matrix: StockLabelQrMatrix): number {
  return (matrix.size - 17) / 4 + 1
}

export async function generateStockLabelPdf(
  document: StockLabelPdfDocument,
  signal?: AbortSignal,
): Promise<StockLabelPdfResult> {
  checkCancelled(signal)
  const pdf = await PDFDocument.create()
  const regular = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const candidates: LabelCandidate[] = []
  const issues: { index: number; kind: StockLabelPdfItemError }[] = []
  const issueIndexes = new Set<number>()
  const addIssue = (index: number, kind: StockLabelPdfItemError): void => {
    if (!issueIndexes.has(index)) {
      issueIndexes.add(index)
      issues.push({ index, kind })
    }
  }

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
        addIssue(index, 'labelTooSmall')
        continue
      }
      throw cause
    }
    checkCancelled(signal)
    try {
      assertFontSupportsText(bold, label.materialName)
      assertFontSupportsText(regular, label.dimensions)
      assertFontSupportsText(regular, label.kind === 'offcut' ? 'Offcut' : 'Full panel')
      if (label.grainLabel) {
        assertFontSupportsText(regular, label.grainLabel)
      }
    } catch (cause) {
      if (cause instanceof UnsupportedPdfCharactersError) {
        addIssue(index, 'unsupportedCharacters')
      } else {
        throw cause
      }
    }
    candidates.push({ index, label, matrix })
  }

  const measure = measureWithFonts(regular, bold)
  const largestMatrixSize = Math.max(0, ...candidates.map(candidate => candidate.matrix.size))
  const sharedGeometry = largestMatrixSize
    ? planStockLabelGeometry(document, largestMatrixSize, measure)
    : null

  if (!sharedGeometry) {
    for (const candidate of candidates) {
      if (issueIndexes.has(candidate.index)) {
        continue
      }
      const individualGeometry = planStockLabelGeometry(document, candidate.matrix.size, measure)
      const text = individualGeometry ? planStockLabelText(individualGeometry, candidate.label, measure) : null
      if (!individualGeometry || !text) {
        addIssue(candidate.index, 'labelTooSmall')
      }
    }
  } else {
    for (const candidate of candidates) {
      if (issueIndexes.has(candidate.index)) {
        continue
      }
      if (!planStockLabelText(sharedGeometry, candidate.label, measure)) {
        addIssue(candidate.index, 'labelTooSmall')
      }
    }
  }
  if (!sharedGeometry) {
    document.labels.forEach((_, index) => {
      addIssue(index, 'labelTooSmall')
    })
  }
  if (issues.length) {
    issues.sort((left, right) => left.index - right.index)
    return { ok: false, error: { kind: 'labelIssues', issues } }
  }

  if (!sharedGeometry) {
    return { ok: false, error: { kind: 'labelIssues', issues: [] } }
  }
  const commonVersion = Math.max(...candidates.map(candidate => qrVersion(candidate.matrix)))
  const plans: LabelPlan[] = []
  for (const candidate of candidates) {
    checkCancelled(signal)
    let matrix: StockLabelQrMatrix
    try {
      matrix = await encodeStockLabelQr(candidate.label.qrContent, commonVersion)
    } catch (cause) {
      if (isQrCapacityError(cause)) {
        addIssue(candidate.index, 'labelTooSmall')
        continue
      }
      throw cause
    }
    checkCancelled(signal)
    const text = planStockLabelText(sharedGeometry, candidate.label, measure)
    if (!text) {
      addIssue(candidate.index, 'labelTooSmall')
      continue
    }
    plans.push({
      index: candidate.index,
      label: candidate.label,
      matrix,
      layout: { ...sharedGeometry, ...text },
    })
  }

  if (issues.length) {
    issues.sort((left, right) => left.index - right.index)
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
