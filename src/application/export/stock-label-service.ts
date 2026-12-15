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

export const stockLabelSettingsSchema = z.strictObject({
  widthMm: labelDimensionSchema(50_000, 'Width must be between 20 and 50 mm.'),
  heightMm: labelDimensionSchema(80_000, 'Height must be between 20 and 80 mm.'),
  copies: z.number().int().min(1).max(100),
})
export type StockLabelSettings = z.infer<typeof stockLabelSettingsSchema>

export const STOCK_LABEL_PRESETS = [
  { id: '40x30', label: '40 × 30 mm', widthMm: 40, heightMm: 30 },
  { id: '50x30', label: '50 × 30 mm', widthMm: 50, heightMm: 30 },
  { id: '50x40', label: '50 × 40 mm', widthMm: 50, heightMm: 40 },
] as const

export interface StockLabelPdfDocument {
  readonly widthMm: number
  readonly heightMm: number
  readonly copies: number
  readonly qrContent: string
  readonly materialName: string
  readonly dimensions: string
  readonly kind: StockItem['kind']
  readonly grainLabel?: string
}

export type StockLabelPdfError =
  | { readonly kind: 'labelTooSmall' }
  | { readonly kind: 'unsupportedCharacters' }

export type StockLabelPdfResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly error: StockLabelPdfError }

export interface StockLabelPdfPort {
  generate(document: StockLabelPdfDocument, signal?: AbortSignal): Promise<StockLabelPdfResult>
}

export type StockLabelError =
  | { readonly kind: 'invalidId' }
  | { readonly kind: 'invalidSettings' }
  | { readonly kind: 'notFound' }
  | { readonly kind: 'missingMaterial' }
  | StockLabelPdfError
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
  generate(stockItemId: string, settings: unknown, signal?: AbortSignal): Promise<StockLabelGenerationResult>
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
    async generate(stockItemId, settings, signal) {
      const parsedId = stockItemIdSchema.safeParse(stockItemId)
      const parsedSettings = stockLabelSettingsSchema.safeParse(settings)
      if (!parsedId.success) {
        return { ok: false, error: { kind: 'invalidId' } }
      }
      if (!parsedSettings.success) {
        return { ok: false, error: { kind: 'invalidSettings' } }
      }
      if (isCancelled(signal)) {
        return { ok: false, error: { kind: 'cancelled' } }
      }

      try {
        const stockResult = await dependencies.stockItems.get(parsedId.data)
        if (isCancelled(signal)) {
          return { ok: false, error: { kind: 'cancelled' } }
        }
        if (!stockResult.ok) {
          return stockResult.error.kind === 'notFound'
            ? { ok: false, error: { kind: 'notFound' } }
            : storageFailure(stockResult.error.kind === 'storageFailure' ? stockResult.error.message : 'Stock item could not be read.')
        }

        const item = stockResult.value
        const materialResult = await dependencies.materials.get(item.materialId)
        if (isCancelled(signal)) {
          return { ok: false, error: { kind: 'cancelled' } }
        }
        if (!materialResult.ok) {
          return materialResult.error.kind === 'notFound'
            ? { ok: false, error: { kind: 'missingMaterial' } }
            : storageFailure(materialResult.error.kind === 'storageFailure' ? materialResult.error.message : 'Material could not be read.')
        }

        const location = dependencies.location()
        const labelGrain = grainLabel(item)
        const qrContent = qrContentFor(item, materialResult.value, dependencies.mode, location)
        const result = await dependencies.pdf.generate({
          ...parsedSettings.data,
          qrContent,
          materialName: materialResult.value.name,
          dimensions: dimensionsText(item),
          kind: item.kind,
          ...(labelGrain ? { grainLabel: labelGrain } : {}),
        }, signal)
        if (isCancelled(signal)) {
          return { ok: false, error: { kind: 'cancelled' } }
        }
        if (!result.ok) {
          return { ok: false, error: result.error }
        }

        return {
          ok: true,
          bytes: result.bytes,
          pageCount: parsedSettings.data.copies,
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