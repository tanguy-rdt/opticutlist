import { z } from 'zod'
import type { Material } from '@/domain/model/material'
import type { StockItem } from '@/domain/model/stock-item'
import { stockItemIdSchema } from '@/domain/model/ids'
import { tryToMicrometres } from '@/domain/geometry/units'
import type { Repository } from '@/application/persistence/repositories'

function labelDimensionSchema(maximumUm: number, message: string): z.ZodNumber {
  return z.number().refine(value => {
    const micrometres = tryToMicrometres(value, 1)
    return micrometres !== null && micrometres >= 20_000 && micrometres <= maximumUm
  }, { message })
}

export const STOCK_LABEL_COPY_LIMIT = 100
export const STOCK_LABEL_DOCUMENT_LIMIT = 500

export const stockLabelSizeSchema = z.strictObject({
  widthMm: labelDimensionSchema(50_000, 'Width must be between 20 and 50 mm.'),
  heightMm: labelDimensionSchema(80_000, 'Height must be between 20 and 80 mm.'),
})
export const stockLabelCopiesSchema = z.number().int().min(1).max(STOCK_LABEL_COPY_LIMIT)

export const stockLabelSettingsSchema = z.strictObject({
  ...stockLabelSizeSchema.shape,
  items: z.array(z.strictObject({
    stockItemId: z.string(),
    copies: stockLabelCopiesSchema,
  })).min(1),
}).superRefine((settings, context) => {
  const ids = new Set<string>()
  settings.items.forEach((item, index) => {
    if (ids.has(item.stockItemId)) {
      context.addIssue({ code: 'custom', path: ['items', index, 'stockItemId'], message: 'A StockItem may appear only once.' })
    }
    ids.add(item.stockItemId)
  })
})
export type StockLabelSettings = z.infer<typeof stockLabelSettingsSchema>

export function defaultStockLabelCopies(quantity: number): number {
  return Math.min(quantity, STOCK_LABEL_COPY_LIMIT)
}

export const STOCK_LABEL_PRESETS = [
  { id: '40x30', label: '40 × 30 mm', widthMm: 40, heightMm: 30 },
  { id: '50x30', label: '50 × 30 mm', widthMm: 50, heightMm: 30 },
  { id: '50x40', label: '50 × 40 mm', widthMm: 50, heightMm: 40 },
] as const

export interface StockLabelPdfItem {
  readonly copies: number
  readonly qrContent: string
  readonly materialName: string
  readonly dimensions: string
  readonly kind: StockItem['kind']
  readonly grainLabel?: string
}

export interface StockLabelPdfDocument {
  readonly widthMm: number
  readonly heightMm: number
  readonly labels: readonly StockLabelPdfItem[]
}

export type StockLabelPdfItemError = 'labelTooSmall' | 'unsupportedCharacters'

export type StockLabelPdfResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly error: { readonly kind: 'labelIssues'; readonly issues: readonly { readonly index: number; readonly kind: StockLabelPdfItemError }[] } }

export interface StockLabelPdfPort {
  generate(document: StockLabelPdfDocument, signal?: AbortSignal): Promise<StockLabelPdfResult>
}

export type StockLabelItemIssueKind = 'notFound' | 'missingMaterial' | StockLabelPdfItemError
export interface StockLabelItemIssue {
  readonly stockItemId: string
  readonly kind: StockLabelItemIssueKind
}

export type StockLabelError =
  | { readonly kind: 'invalidId' }
  | { readonly kind: 'invalidSettings' }
  | { readonly kind: 'tooManyLabels'; readonly total: number; readonly limit: number }
  | { readonly kind: 'itemIssues'; readonly issues: readonly StockLabelItemIssue[] }
  | { readonly kind: 'storageFailure'; readonly message: string }
  | { readonly kind: 'generationFailure'; readonly message: string }
  | { readonly kind: 'cancelled' }

export interface StockLabelGeneration {
  readonly ok: true
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly pageCount: number
  readonly qr: { readonly kind: 'browser' | 'server'; readonly loopback: boolean }
}

export type StockLabelGenerationResult = StockLabelGeneration | { readonly ok: false; readonly error: StockLabelError }

export interface StockLabelService {
  generate(settings: unknown, signal?: AbortSignal): Promise<StockLabelGenerationResult>
}

export interface StockLabelLocation {
  readonly origin: string
  readonly basePath: string
}

export interface StockLabelServiceDependencies {
  readonly stockItems: Pick<Repository<StockItem>, 'get'>
  readonly materials: Pick<Repository<Material>, 'get'>
  readonly mode: 'browser' | 'server'
  readonly location: () => StockLabelLocation
  readonly pdf: StockLabelPdfPort
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    const hostname = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '::1') {
      return true
    }
    const parts = hostname.split('.')
    const octets = parts.map(Number)
    return parts.length === 4
      && parts.every(part => /^\d+$/u.test(part))
      && octets[0] === 127
      && octets.every(octet => Number.isInteger(octet) && octet >= 0 && octet <= 255)
  } catch {
    return false
  }
}

function dimensionsText(item: StockItem): string {
  return `${String(item.lengthMm)} × ${String(item.widthMm)} × ${String(item.thicknessMm)} mm`
}

function labelDimensionsText(item: StockItem): string {
  return `${String(item.lengthMm)}×${String(item.widthMm)}×${String(item.thicknessMm)} mm`
}

function qrContentFor(item: StockItem, material: Material, mode: 'browser' | 'server', location: StockLabelLocation): string {
  if (mode === 'server') {
    const origin = new URL(location.origin).origin
    const basePath = new URL(location.basePath, origin).pathname
    const routeBase = basePath.endsWith('/') ? basePath : `${basePath}/`
    return `${origin}${routeBase}#/stock?item=${encodeURIComponent(item.id)}`
  }

  const details = [
    `Material: ${material.name}`,
    `Dimensions: ${dimensionsText(item)}`,
    `Type: ${item.kind === 'offcut' ? 'Offcut' : 'Full panel'}`,
  ]
  if (item.grainDirection !== 'none') {
    details.push(`Grain: ${item.grainDirection === 'length' ? 'Length' : 'Width'}`)
  }
  details.push(`StockItem ID: ${item.id}`)
  return details.join('\n')
}

function grainLabel(item: StockItem): string | undefined {
  if (item.grainDirection === 'none') {
    return undefined
  }
  return item.grainDirection === 'length' ? 'Grain: Length' : 'Grain: Width'
}

function isCancelled(signal?: AbortSignal): boolean {
  return signal?.aborted ?? false
}

function storageFailure(message: string): StockLabelGenerationResult {
  return { ok: false, error: { kind: 'storageFailure', message } }
}

export function createStockLabelService(dependencies: StockLabelServiceDependencies): StockLabelService {
  return {
    async generate(settings, signal) {
      const parsedSettings = stockLabelSettingsSchema.safeParse(settings)
      if (!parsedSettings.success) {
        return { ok: false, error: { kind: 'invalidSettings' } }
      }
      const parsedIds = parsedSettings.data.items.map(entry => stockItemIdSchema.safeParse(entry.stockItemId))
      if (parsedIds.some(parsed => !parsed.success)) {
        return { ok: false, error: { kind: 'invalidId' } }
      }
      if (isCancelled(signal)) {
        return { ok: false, error: { kind: 'cancelled' } }
      }

      const total = parsedSettings.data.items.reduce((sum, entry) => sum + entry.copies, 0)
      if (total > STOCK_LABEL_DOCUMENT_LIMIT) {
        return { ok: false, error: { kind: 'tooManyLabels', total, limit: STOCK_LABEL_DOCUMENT_LIMIT } }
      }

      try {
        const stockRecords: (StockItem | undefined)[] = []
        const readIssues: StockLabelItemIssue[] = []
        for (let index = 0; index < parsedSettings.data.items.length; index++) {
          if (isCancelled(signal)) {
            return { ok: false, error: { kind: 'cancelled' } }
          }
          const parsedId = parsedIds[index]
          const requestItem = parsedSettings.data.items[index]
          if (!parsedId?.success || !requestItem) {
            return { ok: false, error: { kind: 'invalidSettings' } }
          }
          const stockResult = await dependencies.stockItems.get(parsedId.data)
          if (isCancelled(signal)) {
            return { ok: false, error: { kind: 'cancelled' } }
          }
          if (!stockResult.ok) {
            if (stockResult.error.kind === 'notFound') {
              readIssues.push({ stockItemId: parsedId.data, kind: 'notFound' })
              stockRecords.push(undefined)
              continue
            }
            return storageFailure(stockResult.error.kind === 'storageFailure' ? stockResult.error.message : 'Stock item could not be read.')
          }
          stockRecords.push(stockResult.value)
        }

        const materialResults = new Map<string, Material | null>()
        for (const item of stockRecords) {
          if (!item || materialResults.has(item.materialId)) {
            continue
          }
          if (isCancelled(signal)) {
            return { ok: false, error: { kind: 'cancelled' } }
          }
          const result = await dependencies.materials.get(item.materialId)
          if (isCancelled(signal)) {
            return { ok: false, error: { kind: 'cancelled' } }
          }
          if (!result.ok) {
            if (result.error.kind === 'notFound') {
              materialResults.set(item.materialId, null)
              continue
            }
            return storageFailure(result.error.kind === 'storageFailure' ? result.error.message : 'Material could not be read.')
          }
          materialResults.set(item.materialId, result.value)
        }

        const documentLabels: StockLabelPdfDocument['labels'][number][] = []
        const sourceIds: string[] = []
        for (let index = 0; index < stockRecords.length; index++) {
          const item = stockRecords[index]
          const requestItem = parsedSettings.data.items[index]
          const parsedId = parsedIds[index]
          if (!item || !requestItem || !parsedId?.success) {
            continue
          }
          const material = materialResults.get(item.materialId)
          if (!material) {
            readIssues.push({ stockItemId: parsedId.data, kind: 'missingMaterial' })
            continue
          }
          const labelGrain = grainLabel(item)
          documentLabels.push({
            copies: requestItem.copies,
            qrContent: qrContentFor(item, material, dependencies.mode, dependencies.location()),
            materialName: material.name,
            dimensions: labelDimensionsText(item),
            kind: item.kind,
            ...(labelGrain ? { grainLabel: labelGrain } : {}),
          })
          sourceIds.push(parsedId.data)
        }

        const pdfIssues: StockLabelItemIssue[] = []
        let pdfBytes: Uint8Array<ArrayBuffer> | undefined
        if (documentLabels.length) {
          const result = await dependencies.pdf.generate({
            widthMm: parsedSettings.data.widthMm,
            heightMm: parsedSettings.data.heightMm,
            labels: documentLabels,
          }, signal)
          if (isCancelled(signal)) {
            return { ok: false, error: { kind: 'cancelled' } }
          }
          if (!result.ok) {
            pdfIssues.push(...result.error.issues.flatMap(issue => {
              const stockItemId = sourceIds[issue.index]
              return stockItemId ? [{ stockItemId, kind: issue.kind }] : []
            }))
          } else {
            pdfBytes = result.bytes
          }
        }
        if (readIssues.length || pdfIssues.length) {
          const issuesById = new Map([...readIssues, ...pdfIssues].map(issue => [issue.stockItemId, issue]))
          const issues = parsedSettings.data.items.flatMap(entry => {
            const issue = issuesById.get(entry.stockItemId)
            return issue ? [issue] : []
          })
          return { ok: false, error: { kind: 'itemIssues', issues } }
        }
        if (!pdfBytes) {
          return { ok: false, error: { kind: 'generationFailure', message: 'The label PDF was not generated.' } }
        }

        const location = dependencies.location()
        return {
          ok: true,
          bytes: pdfBytes,
          pageCount: total,
          qr: {
            kind: dependencies.mode,
            loopback: dependencies.mode === 'server' && isLoopbackOrigin(location.origin),
          },
        }
      } catch (cause) {
        if (isCancelled(signal)) {
          return { ok: false, error: { kind: 'cancelled' } }
        }
        return {
          ok: false,
          error: {
            kind: 'generationFailure',
            message: cause instanceof Error ? cause.message : 'The label PDF could not be generated.',
          },
        }
      }
    },
  }
}
