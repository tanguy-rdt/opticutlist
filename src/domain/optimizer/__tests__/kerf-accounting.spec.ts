import { describe, expect, it } from 'vitest'
import { partSchema } from '../../model/part'
import { supplierProductSchema } from '../../model/supplier-product'
import { validPartInput, validSupplierProductInput } from '../../model/__tests__/fixtures'
import { planWithStrategy, PLACEMENT_STRATEGIES } from '../plan-with-strategy'

import { validateCuttingTree } from '../../cutting-tree/validate-cutting-tree'

const settings = { kerfMm: 2.2, edgeMarginMm: 0 }
const panel300 = supplierProductSchema.parse({ ...validSupplierProductInput, lengthMm: 1000, widthMm: 300, grainDirection: 'none' })
const parts148 = partSchema.parse({ ...validPartInput, lengthMm: 1000, widthMm: 148, quantity: 4, grainDirection: 'none', rotation: 'forbidden' })

describe('kerf accounting', () => {
  it.each(PLACEMENT_STRATEGIES)('fits two 148 mm parts on a 300 mm board with a 2.2 mm kerf using %s', (strategy) => {
    const part = { ...parts148, quantity: 2 }
    const result = planWithStrategy({ panel: panel300, parts: [part], settings }, strategy)

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.kind)
    expect(result.plan.placements).toHaveLength(2)
    expect(validateCuttingTree(result.plan.tree, { panel: panel300, parts: [part], settings })).toEqual({ valid: true })
  })

  it('keeps the largest-area baseline tree exact for the shared-cut case', () => {
    const part = { ...parts148, quantity: 2 }
    const result = planWithStrategy({ panel: panel300, parts: [part], settings }, 'largestAreaFirst')

    if (!result.ok) throw new Error(result.error.kind)
    expect(result.plan.tree).toEqual({
      kind: 'cut',
      region: { xMm: 0, yMm: 0, lengthMm: 1000, widthMm: 300 },
      cut: { axis: 'width', offsetMm: 148 },
      first: { kind: 'part', region: { xMm: 0, yMm: 0, lengthMm: 1000, widthMm: 148 }, partId: part.id, copyIndex: 0, orientation: 'normal' },
      second: {
        kind: 'cut',
        region: { xMm: 0, yMm: 150.2, lengthMm: 1000, widthMm: 149.8 },
        cut: { axis: 'width', offsetMm: 148 },
        first: { kind: 'part', region: { xMm: 0, yMm: 150.2, lengthMm: 1000, widthMm: 148 }, partId: part.id, copyIndex: 1, orientation: 'normal' },
      },
    })
  })

  it.each([
    { name: 'exactly filled board', boardWidth: 298.2, partCount: 2, expectedPlaced: 2 },
    { name: 'three adjacent parts', boardWidth: 450, partCount: 3, expectedPlaced: 3 },
    { name: 'two-by-two grid', boardWidth: 300, boardLength: 300, partLength: 148, partWidth: 148, partCount: 4, expectedPlaced: 4 },
    { name: 'one part on a board too short for two', boardWidth: 297, partCount: 2, expectedPlaced: 1 },
  ])('accounts for kerf once with $name', ({ boardWidth, boardLength = 1000, partLength = 1000, partWidth = 148, partCount, expectedPlaced }) => {
    const panel = supplierProductSchema.parse({ ...validSupplierProductInput, lengthMm: boardLength, widthMm: boardWidth, grainDirection: 'none' })
    const part = partSchema.parse({ ...parts148, lengthMm: partLength, widthMm: partWidth, quantity: partCount })
    const result = planWithStrategy({ panel, parts: [part], settings }, 'largestAreaFirst')

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.kind)
    expect(result.plan.placements).toHaveLength(expectedPlaced)
    expect(validateCuttingTree(result.plan.tree, { panel, parts: [part], settings })).toEqual({ valid: true })
  })

  it('uses zero kerf without charging space at adjacent boundaries', () => {
    const panel = supplierProductSchema.parse({ ...validSupplierProductInput, lengthMm: 1000, widthMm: 296, grainDirection: 'none' })
    const part = partSchema.parse({ ...parts148, quantity: 2 })
    const result = planWithStrategy({ panel, parts: [part], settings: { kerfMm: 0, edgeMarginMm: 0 } }, 'largestAreaFirst')

    expect(result.ok && result.plan.placements).toHaveLength(2)
  })

  it('accounts for rotated adjacent parts along the panel width', () => {
    const panel = supplierProductSchema.parse({ ...validSupplierProductInput, lengthMm: 1000, widthMm: 300, grainDirection: 'none' })
    const part = partSchema.parse({ ...validPartInput, lengthMm: 148, widthMm: 1000, quantity: 2, grainDirection: 'none', rotation: 'allowed' })
    const result = planWithStrategy({ panel, parts: [part], settings }, 'largestAreaFirst')

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.kind)
    expect(result.plan.placements).toHaveLength(2)
    expect(result.plan.placements.every(placement => placement.orientation === 'rotated')).toBe(true)
  })
})
