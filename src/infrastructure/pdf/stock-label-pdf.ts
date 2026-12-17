import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'
import type { StockLabelPdfDocument, StockLabelPdfItem, StockLabelPdfItemError, StockLabelPdfResult } from '@/application/export/stock-label-service'
import { toMm, toPositiveUm } from '@/domain/geometry/units'

const POINTS_PER_MM = 72 / 25.4
const DOT_POINTS = 72 / 203
const PRINTABLE_WIDTH_LIMIT_UM = 48_000
const RIGHT_EDGE_MARGIN_MM = 0.5
const LEFT_QR_MARGIN_MM = 1
const QR_TEXT_GAP_MM = 1.5
const QR_VERTICAL_MARGIN_MM = 1.5
const MINIMUM_MODULE_DOTS = 3
const REFERENCE_DIMENSIONS = '2500×1250×19 mm'
const NAME_LINE_LIMIT = 3
const MINIMUM_REGULAR_FONT_SIZE = 5
const REGULAR_FONT_STEP = 0.5

type ErrorCorrection = 'L' | 'M'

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
  readonly qrSizePt: number
  readonly qrLeftPt: number
  readonly qrBottomPt: number
  readonly textXPt: number
  readonly textWidthPt: number
  readonly nameFontSize: number
  readonly regularFontSize: number
  readonly textRows: readonly StockLabelTextRow[]
  readonly dimensionRow: StockLabelTextRow
  readonly textTopPt: number
}

export type StockLabelPdfGeometry = Omit<StockLabelPdfLayout, 'textRows' | 'dimensionRow' | 'textTopPt'>
export type StockLabelTextMeasure = (text: string, size: number, bold: boolean) => number

interface StockLabelQrOptions {
  readonly correction?: ErrorCorrection
  readonly version?: number
}

export async function encodeStockLabelQr(content: string, options: StockLabelQrOptions = {}): Promise<StockLabelQrMatrix> {
  const { correction, generate, mode } = await import('lean-qr')
  const hasNonAscii = Array.from(content).some(character => character.charCodeAt(0) > 127)
  const data = hasNonAscii ? mode.utf8(content) : content
  const correctionLevel = options.correction ?? 'M'
  return generate(data, {
    minCorrectionLevel: correction[correctionLevel],
    maxCorrectionLevel: correction[correctionLevel],
    ...(options.version === undefined ? {} : { minVersion: options.version, maxVersion: options.version }),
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

function wrapWords(text: string, width: number, size: number, measure: StockLabelTextMeasure): string[] | null {
  const lines: string[] = []
  let current = ''
  for (const word of words(text)) {
    if (measure(word, size, false) > width) {
      return null
    }
    const candidate = current ? `${current} ${word}` : word
    if (measure(candidate, size, false) <= width) {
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

function mmToPt(value: number): number {
  return toMm(toPositiveUm(value)) * POINTS_PER_MM
}

function ceilToDot(value: number): number {
  return Math.ceil(value / DOT_POINTS) * DOT_POINTS
}

function floorToDot(value: number): number {
  return Math.floor(value / DOT_POINTS) * DOT_POINTS
}

function qrGeometry(
  document: Pick<StockLabelPdfDocument, 'widthMm' | 'heightMm'>,
  matrixSize: number,
  textWidthPt: number,
  nameFontSize: number,
  regularFontSize: number,
): StockLabelPdfGeometry | null {
  const widthUm = toPositiveUm(document.widthMm)
  const heightUm = toPositiveUm(document.heightMm)
  const widthPt = toMm(widthUm) * POINTS_PER_MM
  const heightPt = toMm(heightUm) * POINTS_PER_MM
  const printableWidthUm = Math.min(widthUm, PRINTABLE_WIDTH_LIMIT_UM)
  const printableWidthMm = toMm(printableWidthUm)
  const printableWidthPt = printableWidthMm * POINTS_PER_MM
  const printableLeftPt = (widthPt - printableWidthPt) / 2
  const contentRightPt = printableLeftPt + printableWidthPt - mmToPt(RIGHT_EDGE_MARGIN_MM)
  const textXPt = contentRightPt - textWidthPt
  const qrStartPt = ceilToDot(printableLeftPt + mmToPt(LEFT_QR_MARGIN_MM))
  const qrEndPt = floorToDot(textXPt - mmToPt(QR_TEXT_GAP_MM))
  const qrBottomLimitPt = ceilToDot(mmToPt(QR_VERTICAL_MARGIN_MM))
  const qrTopLimitPt = floorToDot(heightPt - mmToPt(QR_VERTICAL_MARGIN_MM))
  const availableWidthDots = Math.floor((qrEndPt - qrStartPt) / DOT_POINTS)
  const availableHeightDots = Math.floor((qrTopLimitPt - qrBottomLimitPt) / DOT_POINTS)
  const moduleDots = Math.floor(Math.min(availableWidthDots, availableHeightDots) / matrixSize)

  if (moduleDots < MINIMUM_MODULE_DOTS || textWidthPt <= 0) {
    return null
  }

  const moduleSizePt = moduleDots * DOT_POINTS
  const qrSizePt = matrixSize * moduleSizePt
  const remainingWidthDots = availableWidthDots - matrixSize * moduleDots
  const leftExtraDots = Math.floor(remainingWidthDots / 2)
  const qrLeftPt = qrStartPt + leftExtraDots * DOT_POINTS

  return {
    widthPt,
    heightPt,
    printableWidthMm,
    printableLeftPt,
    moduleDots,
    moduleSizePt,
    qrSizePt,
    qrLeftPt,
    qrBottomPt: floorToDot((heightPt - qrSizePt) / 2),
    textXPt,
    textWidthPt,
    nameFontSize,
    regularFontSize,
  }
}

export function planStockLabelGeometry(
  document: Pick<StockLabelPdfDocument, 'widthMm' | 'heightMm'>,
  matrixSize: number,
  dimensionLines: readonly string[],
  measure: StockLabelTextMeasure,
): StockLabelPdfGeometry | null {
  const widthUm = toPositiveUm(document.widthMm)
  const nameFontSize = widthUm < 50_000 ? 8 : 9
  const baseRegularFontSize = widthUm < 50_000 ? 6 : 7
  const textWidthPt = measure(REFERENCE_DIMENSIONS, baseRegularFontSize, false)

  for (let regularFontSize = baseRegularFontSize; regularFontSize >= MINIMUM_REGULAR_FONT_SIZE; regularFontSize -= REGULAR_FONT_STEP) {
    if (dimensionLines.every(line => measure(line, regularFontSize, false) <= textWidthPt)) {
      return qrGeometry(document, matrixSize, textWidthPt, nameFontSize, regularFontSize)
    }
  }

  const widestDimensionPt = Math.max(textWidthPt, ...dimensionLines.map(line => measure(line, MINIMUM_REGULAR_FONT_SIZE, false)))
  return qrGeometry(document, matrixSize, widestDimensionPt, nameFontSize, MINIMUM_REGULAR_FONT_SIZE)
}

export function planStockLabelText(
  geometry: StockLabelPdfGeometry,
  label: StockLabelPdfItem,
  measure: StockLabelTextMeasure,
): Pick<StockLabelPdfLayout, 'textRows' | 'dimensionRow' | 'textTopPt'> | null {
  const { nameFontSize, regularFontSize, textWidthPt } = geometry
  if (measure(label.dimensions, regularFontSize, false) > textWidthPt) {
    return null
  }
  const nameLines = wrapName(label.materialName, textWidthPt, nameFontSize, measure)
  const typeLines = wrapWords(label.kind === 'offcut' ? 'Offcut' : 'Full panel', textWidthPt, regularFontSize, measure)
  const grainLines = label.grainLabel ? wrapWords(label.grainLabel, textWidthPt, regularFontSize, measure) : []
  if (!nameLines || !typeLines || !grainLines) {
    return null
  }
  const makeRow = (text: string, size: number, bold: boolean): StockLabelTextRow => ({
    text,
    size,
    bold,
    leading: size * 1.35,
    gapBefore: 0,
  })
  const dimensionRow = makeRow(label.dimensions, regularFontSize, false)
  const rows: StockLabelTextRow[] = [
    ...nameLines.map(text => makeRow(text, nameFontSize, true)),
    dimensionRow,
    ...typeLines.map(text => makeRow(text, regularFontSize, false)),
    ...grainLines.map(text => makeRow(text, regularFontSize, false)),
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
  const geometry = planStockLabelGeometry(document, matrixSize, [label.dimensions], measure)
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
        x: layout.qrLeftPt + start * layout.moduleSizePt,
        y: layout.qrBottomPt + (matrix.size - row - 1) * layout.moduleSizePt,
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
  readonly label: StockLabelPdfItem
  readonly matrix: StockLabelQrMatrix
  readonly layout: StockLabelPdfLayout
}

interface LabelCandidate {
  readonly index: number
  readonly label: StockLabelPdfItem
}

interface CorrectionPlan {
  readonly matrices: ReadonlyMap<number, StockLabelQrMatrix>
  readonly geometry: StockLabelPdfGeometry | null
}

function qrVersion(matrix: StockLabelQrMatrix): number {
  return (matrix.size - 17) / 4
}

async function planCorrection(
  candidates: readonly LabelCandidate[],
  document: StockLabelPdfDocument,
  measure: StockLabelTextMeasure,
  level: ErrorCorrection,
  signal?: AbortSignal,
): Promise<CorrectionPlan> {
  const initialMatrices: { candidate: LabelCandidate; matrix: StockLabelQrMatrix }[] = []
  for (const candidate of candidates) {
    checkCancelled(signal)
    const matrix = await encodeStockLabelQr(candidate.label.qrContent, { correction: level })
    checkCancelled(signal)
    initialMatrices.push({ candidate, matrix })
  }
  const commonVersion = Math.max(...initialMatrices.map(candidate => qrVersion(candidate.matrix)))
  const matrices = new Map<number, StockLabelQrMatrix>()
  for (const { candidate } of initialMatrices) {
    checkCancelled(signal)
    matrices.set(candidate.index, await encodeStockLabelQr(candidate.label.qrContent, { correction: level, version: commonVersion }))
  }
  checkCancelled(signal)
  const matrixSize = commonVersion * 4 + 17
  const geometry = planStockLabelGeometry(document, matrixSize, candidates.map(candidate => candidate.label.dimensions), measure)
  return { matrices, geometry }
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
    try {
      await encodeStockLabelQr(label.qrContent)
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
        continue
      }
      throw cause
    }
    candidates.push({ index, label })
  }

  if (!candidates.length) {
    return { ok: false, error: { kind: 'labelIssues', issues: issues.sort((left, right) => left.index - right.index) } }
  }

  const measure = measureWithFonts(regular, bold)
  let selectedPlan: CorrectionPlan
  try {
    selectedPlan = await planCorrection(candidates, document, measure, 'M', signal)
    if (document.allowLowErrorCorrection) {
      const lowCorrectionPlan = await planCorrection(candidates, document, measure, 'L', signal)
      if (lowCorrectionPlan.geometry
        && (!selectedPlan.geometry || lowCorrectionPlan.geometry.moduleDots > selectedPlan.geometry.moduleDots)) {
        selectedPlan = lowCorrectionPlan
      }
    }
  } catch (cause) {
    if (isQrCapacityError(cause)) {
      candidates.forEach(candidate => {
        addIssue(candidate.index, 'labelTooSmall')
      })
      return { ok: false, error: { kind: 'labelIssues', issues: issues.sort((left, right) => left.index - right.index) } }
    }
    throw cause
  }

  const sharedGeometry = selectedPlan.geometry
  if (!sharedGeometry) {
    for (const candidate of candidates) {
      const individualGeometry = planStockLabelGeometry(document, 17 + 4 * Math.max(1, ...[...selectedPlan.matrices.values()].map(qrVersion)), [candidate.label.dimensions], measure)
      if (!individualGeometry || !planStockLabelText(individualGeometry, candidate.label, measure)) {
        addIssue(candidate.index, 'labelTooSmall')
      }
    }
    if (!issues.length) {
      candidates.forEach(candidate => {
        addIssue(candidate.index, 'labelTooSmall')
      })
    }
  }

  const plans: LabelPlan[] = []
  if (sharedGeometry) {
    for (const candidate of candidates) {
      const matrix = selectedPlan.matrices.get(candidate.index)
      const text = planStockLabelText(sharedGeometry, candidate.label, measure)
      if (!matrix || !text) {
        addIssue(candidate.index, 'labelTooSmall')
        continue
      }
      plans.push({ label: candidate.label, matrix, layout: { ...sharedGeometry, ...text } })
    }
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
