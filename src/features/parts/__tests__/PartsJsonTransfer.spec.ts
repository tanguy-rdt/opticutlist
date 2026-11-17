import { createPinia } from 'pinia'
import { useToastStore } from '@/ui/stores/toast-store'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../../app/router'
import { createMemoryHistory } from 'vue-router'
import PartsJsonTransfer from '@/ui/components/parts/PartsJsonTransfer.vue'
import { partsTransferServiceKey } from '@/ui/composables/use-parts-transfer-service'
import { projectIdKey } from '@/ui/composables/use-project-service'
import type { PartsTransferService } from '../../../application/projects/parts-transfer-service'
import { cuttingProjectIdSchema } from '../../../domain/model/ids'
import { materialSchema } from '../../../domain/model/material'
import { validMaterialInput } from '../../../domain/model/__tests__/fixtures'
import { partsTransferSchema } from '../../../application/projects/parts-transfer-format'
const material = materialSchema.parse(validMaterialInput)
const alternateMaterial = materialSchema.parse({ ...validMaterialInput, id: 'mat-maple-plywood', name: 'Maple plywood' })
const projectId = cuttingProjectIdSchema.parse('parts-project')
const file = partsTransferSchema.parse({ format: 'opticutlist-parts', version: 1, parts: [{ name: 'Shelf', material: material.name, length: 500, width: 400, thickness: 18, quantity: 2, grainDirection: 'length', rotation: 'forbidden' }] })
const multiPartFile = partsTransferSchema.parse({ format: 'opticutlist-parts', version: 1, parts: [
  { name: 'Shelf', material: material.name, length: 500, width: 400, thickness: 18, quantity: 2, grainDirection: 'length', rotation: 'forbidden' },
  { name: 'Side panel', material: alternateMaterial.name, length: 700, width: 300, thickness: 18, quantity: 1, grainDirection: 'none', rotation: 'allowed' },
] })
const wrappers: VueWrapper[] = []
afterEach(() => { wrappers.forEach(wrapper => { wrapper.unmount() }); wrappers.length = 0; vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })
function setup() {
  const service = {
    preview: vi.fn<PartsTransferService['preview']>().mockResolvedValue({ ok: true, value: { file, materials: [material], materialIds: [material.id] } }),
    import: vi.fn<PartsTransferService['import']>().mockResolvedValue({ ok: true, value: 1 }),
  }
  const pinia = createPinia()
  const wrapper = mount(PartsJsonTransfer, { props: { disabled: false }, attachTo: document.body, global: { plugins: [pinia, createAppRouter(createMemoryHistory())], provide: { [partsTransferServiceKey]: service, [projectIdKey]: projectId } } }); wrappers.push(wrapper)
  return { wrapper, service, toasts: useToastStore(pinia) }
}
function button(wrapper: VueWrapper, text: string) { const result = wrapper.findAll('button').find(item => item.text() === text); if (!result) throw new Error('Missing button'); return result }
async function select(wrapper: VueWrapper, filename = 'parts.oclparts.json') {
  const input = wrapper.get<HTMLInputElement>('input[type="file"]')
  const upload = new File(['json'], filename, { type: 'application/json' })
  Object.defineProperty(upload, 'text', { value: () => Promise.resolve(JSON.stringify(file)) })
  Object.defineProperty(input.element, 'files', { configurable: true, value: [upload] })
  await input.trigger('change'); await flushPromises()
}
describe('Parts JSON actions', () => {
  it.each(['parts.oclparts.json', 'parts.json'])('previews %s and requires explicit confirmation before importing', async filename => {
    const { wrapper, service, toasts } = setup()
    await button(wrapper, 'Import JSON').trigger('click')
    expect(wrapper.get('input[type="file"]').attributes('accept')).toContain('.json')
    await select(wrapper, filename)
    expect(service.preview).toHaveBeenCalledWith(projectId, JSON.stringify(file))
    expect(wrapper.text()).toContain('500 × 400 × 18 mm · Qty 2')
    expect(service.import).not.toHaveBeenCalled()
    expect(toasts.notifications).toHaveLength(0)
    await wrapper.get('form').trigger('submit'); await flushPromises()
    expect(service.import).toHaveBeenCalledWith(projectId, file, [material.id], true)
    expect(wrapper.emitted('imported')).toHaveLength(1)
    expect(toasts.notifications).toEqual([expect.objectContaining({ title: 'Parts imported', description: '1 part added' })])
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
    expect(wrapper.find('dialog').exists()).toBe(false)
  })
  it('allows cancellation without writing and reports validation/storage failures', async () => {
    const { wrapper, service, toasts } = setup()
    await button(wrapper, 'Import JSON').trigger('click'); await select(wrapper)
    await button(wrapper, 'Cancel').trigger('click')
    expect(service.import).not.toHaveBeenCalled()
    expect(toasts.notifications).toHaveLength(0)
    service.preview.mockResolvedValue({ ok: false, error: { kind: 'invalidRecord', issues: [{ path: ['version'], message: 'Unsupported version' }] } })
    await button(wrapper, 'Import JSON').trigger('click'); await select(wrapper)
    expect(wrapper.get('[role="alert"]').text()).toContain('version: Unsupported version')
    expect(button(wrapper, 'Import parts').attributes('disabled')).toBeDefined()
  })
  it('requires a material choice without creating materials and retains failed previews', async () => {
    const { wrapper, service, toasts } = setup()
    service.preview.mockResolvedValue({ ok: true, value: { file, materials: [material], materialIds: [null] } })
    await button(wrapper, 'Import JSON').trigger('click'); await select(wrapper)
    expect(button(wrapper, 'Import parts').attributes('disabled')).toBeDefined()
    await wrapper.get('#import-part-material-0').trigger('click')
    expect(wrapper.text()).not.toContain('Create custom material')
    await wrapper.get('[role="option"]').trigger('click')
    service.import.mockResolvedValue({ ok: false, error: { kind: 'storageFailure', message: 'Disk full' } })
    await wrapper.get('form').trigger('submit'); await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('Could not access local storage')
    expect(toasts.notifications).toHaveLength(0)
    expect(wrapper.get('#import-part-material-0').text()).toContain(material.name)
  })

  it('applies one selected material to every part and keeps individual assignment available', async () => {
    const { wrapper, service } = setup()
    service.preview.mockResolvedValue({ ok: true, value: { file: multiPartFile, materials: [material, alternateMaterial], materialIds: [alternateMaterial.id, material.id] } })
    service.import.mockResolvedValue({ ok: true, value: 2 })
    await button(wrapper, 'Import JSON').trigger('click')
    await select(wrapper)

    await wrapper.get('#import-all-parts-material').trigger('click')
    await wrapper.get(`[role="option"][data-value="${alternateMaterial.id}"]`).trigger('click')
    expect(wrapper.text()).toContain('2 parts')
    await button(wrapper, 'Apply to all').trigger('click')
    expect(wrapper.get('[role="status"]').text()).toContain('Applied to 2 parts')
    expect(wrapper.get('#import-part-material-0').text()).toContain(alternateMaterial.name)
    expect(wrapper.get('#import-part-material-1').text()).toContain(alternateMaterial.name)

    await wrapper.get('#import-part-material-1').trigger('click')
    await wrapper.get(`[role="option"][data-value="${material.id}"]`).trigger('click')
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(service.import).toHaveBeenCalledWith(projectId, multiPartFile, [alternateMaterial.id, material.id], true)
  })

  it('resets the bulk material when another file is selected', async () => {
    const { wrapper } = setup()
    await button(wrapper, 'Import JSON').trigger('click')
    await select(wrapper)
    await wrapper.get('#import-all-parts-material').trigger('click')
    await wrapper.get(`[role="option"][data-value="${material.id}"]`).trigger('click')
    expect(button(wrapper, 'Apply to all').attributes('disabled')).toBeUndefined()
    await button(wrapper, 'Apply to all').trigger('click')
    expect(wrapper.get('[role="status"]').text()).toContain('Applied to 1 part')

    await select(wrapper, 'replacement.oclparts.json')

    expect(wrapper.get('#import-all-parts-material').text()).toContain('Select a material')
    expect(button(wrapper, 'Apply to all').attributes('disabled')).toBeDefined()
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
  })

  it('shows CAD defaults and requires choosing an omitted material before import', async () => {
    const { wrapper, service } = setup()
    const minimal = partsTransferSchema.parse({ format: 'opticutlist-parts', version: 1, parts: [{ name: 'CAD shelf', length: 600, width: 300, thickness: 18, quantity: 2 }] })
    service.preview.mockResolvedValue({ ok: true, value: { file: minimal, materials: [material], materialIds: [null] } })
    await button(wrapper, 'Import JSON').trigger('click')
    await select(wrapper)
    expect(wrapper.text()).toContain('Material not supplied')
    expect(wrapper.text()).toContain('Grain: none · Rotation: allowed')
    expect(button(wrapper, 'Import parts').attributes('disabled')).toBeDefined()
    expect(service.import).not.toHaveBeenCalled()
    await wrapper.get('#import-part-material-0').trigger('click')
    await wrapper.get('[role="option"]').trigger('click')
    expect(button(wrapper, 'Import parts').attributes('disabled')).toBeUndefined()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(service.import).toHaveBeenCalledWith(projectId, minimal, [material.id], true)
  })

})
