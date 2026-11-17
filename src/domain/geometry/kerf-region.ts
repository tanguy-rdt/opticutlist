import { splitRect, type GuillotineCut, type Rect } from './rect'
import { toMm, toNonNegativeUm, toPositiveUm } from './units'
import type { CuttingSettings } from '../model/cutting-settings'

/** The gap between the two regions of an executable cut. Zero kerf remains a zero-width line. */
export function getKerfRegion(region: Rect, cut: GuillotineCut, settings: Pick<CuttingSettings, 'kerfMm'>): Rect {
  const { first, second } = splitRect(region, cut, settings)
  if (cut.axis === 'length') {
    const start = toNonNegativeUm(first.xMm) + toPositiveUm(first.lengthMm)
    const end = second === null
      ? toNonNegativeUm(region.xMm) + toPositiveUm(region.lengthMm)
      : toNonNegativeUm(second.xMm)
    return { xMm: toMm(start), yMm: region.yMm, lengthMm: toMm(end - start), widthMm: region.widthMm }
  }
  const start = toNonNegativeUm(first.yMm) + toPositiveUm(first.widthMm)
  const end = second === null
    ? toNonNegativeUm(region.yMm) + toPositiveUm(region.widthMm)
    : toNonNegativeUm(second.yMm)
  return { xMm: region.xMm, yMm: toMm(start), lengthMm: region.lengthMm, widthMm: toMm(end - start) }
}
