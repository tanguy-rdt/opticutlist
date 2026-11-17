import { pngCover } from '../../../infrastructure/pdf/__tests__/cover-image-fixtures'
import { ref } from 'vue'
import { createPinia } from 'pinia'
import { useToastStore } from '@/ui/stores/toast-store'
import { cuttingWorkspaceStateKey, type CuttingWorkspaceState } from '@/ui/state/cutting-workspace-state'
import { createCurrentResultService } from '../../../application/plans/current-result-service'
import { currentResultServiceKey } from '@/ui/composables/use-current-result-service'
import { panelSnapshotSchema } from '../../../domain/model/saved-cutting-plan'
import { createSavedPlanService } from '../../../application/plans/saved-plan-service'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { createMemoryHistory } from 'vue-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../../app/router'
import { createCatalogRepositories } from '../../../application/catalog/catalog-repositories'
import { createOptimizationService, type OptimizationWorkerPort } from '../../../application/optimization/optimization-service'
import type { OptimizationRequest } from '../../../application/optimization/optimization-protocol'
import { createProjectService } from '../../../application/projects/project-service'
import { cuttingProjectSchema } from '../../../domain/model/cutting-project'
import { partSchema } from '../../../domain/model/part'
import { supplierProductSchema } from '../../../domain/model/supplier-product'
import { validMaterialInput, validPartInput, validStockItemInput, validSupplierInput, validSupplierProductInput } from '../../../domain/model/__tests__/fixtures'
import { optimizeProject } from '../../../domain/optimizer/optimize-project'
import { handleOptimizationRequest } from '@/infrastructure/optimization/handle-optimization-request'
import { createLocalPersistence } from '../../../infrastructure/persistence/local-database'
import { materialRepositoryKey } from '@/ui/composables/use-material-repository'
import { projectIdKey, projectServiceKey } from '@/ui/composables/use-project-service'
import { supplierProductRepositoryKey, supplierRepositoryKey } from '@/ui/composables/use-catalog-repositories'
import OptimizationView from '@/ui/pages/OptimizationView.vue'
import { stockRepositoryKey } from '@/ui/composables/use-stock-repository'
import { createStockRepository } from '../../../application/inventory/stock-repository'
import { stockPanel } from '../../../domain/optimizer/panel-source'
import { stockItemSchema } from '../../../domain/model/stock-item'
import { optimizationServiceFactoryKey } from '@/ui/composables/use-optimization-service'
import { createCuttingPlanPdfService, type ProjectCuttingPdfDocument } from '../../../application/export/cutting-plan-pdf-service'
import { cuttingPlanPdfServiceKey } from '@/ui/composables/use-pdf-export-service'
import type * as PdfExportModule from '@/ui/composables/use-pdf-export-service'
import { downloadCuttingPlanPdf } from '@/ui/composables/use-pdf-export-service'

vi.mock('@/ui/canvas/plan-canvas', () => ({ createPlanCanvas: () => ({ setViewport: vi.fn(), setSelection: vi.fn(), setPalette: vi.fn(), resize: vi.fn(), destroy: vi.fn() }) }))
vi.mock('@/ui/pdf/pdf-preview', () => ({ loadPdfPreview: vi.fn(() => Promise.resolve({ pageCount: 3, render: vi.fn(() => Promise.resolve()), destroy: vi.fn(() => Promise.resolve()) })) }))
vi.mock('@/ui/composables/use-pdf-export-service', async importOriginal => ({ ...await importOriginal<typeof PdfExportModule>(), downloadCuttingPlanPdf: vi.fn() }))

class FakeWorker implements OptimizationWorkerPort {
  onmessage: OptimizationWorkerPort['onmessage'] = null
  onerror: OptimizationWorkerPort['onerror'] = null
  onmessageerror: OptimizationWorkerPort['onmessageerror'] = null
  requests: OptimizationRequest[] = []
  terminate = vi.fn()
  postMessage(message: OptimizationRequest): void { this.requests.push(message) }
  get request(): OptimizationRequest {
    const request = this.requests.at(-1)
    if (request === undefined) throw new Error('No request')
    return request
  }
  complete(): void { this.onmessage?.(new MessageEvent('message', { data: handleOptimizationRequest(this.request) })) }
}
const workspaceStates = new WeakMap<VueWrapper, CuttingWorkspaceState>()
function exportReady(wrapper: VueWrapper): boolean { return workspaceStates.get(wrapper)?.available.value === true }
const wrappers: VueWrapper[] = []
const connections: ReturnType<typeof createLocalPersistence>[] = []
afterEach(() => {
  vi.restoreAllMocks()
  wrappers.forEach(wrapper => { wrapper.unmount() })
  connections.forEach(connection => { connection.close() })
  wrappers.length = 0; connections.length = 0
})
function activeCopy(wrapper: VueWrapper): string { return wrapper.get('[data-panel-index][aria-pressed="true"]').element.closest('li')?.querySelector('[data-copy-key]')?.textContent ?? '' }
async function showExport(wrapper: VueWrapper): Promise<void> {
  await vi.waitFor(() => { expect(exportReady(wrapper)).toBe(true) })
  // This fixture mounts the routed component directly; mirror the Export tab's route prop.
  await wrapper.setProps({ cuttingPlansStep: true })
  await flushPromises()
}
async function showOptimization(wrapper: VueWrapper): Promise<void> {
  await wrapper.setProps({ cuttingPlansStep: false })
  await flushPromises()
}
async function setup() {
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  const indexedDB = new IDBFactory()
  const persistence = createLocalPersistence('optimization-ui', { indexedDB, IDBKeyRange })
  connections.push(persistence)
  const catalog = createCatalogRepositories(persistence)
  const service = createProjectService(persistence)
  const plans = createSavedPlanService(persistence).forProject(cuttingProjectSchema.shape.id.parse('project-one'))
  const current = createCurrentResultService(persistence).forProject(cuttingProjectSchema.shape.id.parse('project-one'))
  const product = supplierProductSchema.parse(validSupplierProductInput)
  const part = partSchema.parse(validPartInput)
  const project = cuttingProjectSchema.parse({ id: 'project-one', name: 'Cabinet', partIds: [], materialIds: [part.materialId], supplierProductIds: [product.id] })
  await catalog.materials.create(validMaterialInput)
  await catalog.suppliers.create(validSupplierInput)
  await catalog.supplierProducts.create(product)
  await service.projects.create(project)
  await service.parts(project.id).create(part)
  await persistence.stockItems.create(validStockItemInput)
  const other = cuttingProjectSchema.parse({ ...project, id: 'project-two', name: 'Another', supplierProductIds: [] })
  await service.projects.create(other)
  await service.parts(other.id).create({ ...part, id: 'other-part', name: 'Other project part' })
  await catalog.supplierProducts.create({ ...product, id: 'unselected-panel', name: 'Unselected panel' })
  const workers: FakeWorker[] = []
  const factory = () => createOptimizationService(() => { const worker = new FakeWorker(); workers.push(worker); return worker })
  const pdfGenerate = vi.fn<(document: ProjectCuttingPdfDocument) => Promise<Uint8Array<ArrayBuffer>>>().mockResolvedValue(new Uint8Array([1]))
  const router = createAppRouter(createMemoryHistory())
  await router.push('/')
  await router.isReady()
  function mountView() {
    const cuttingState = { available: ref(false), invalidated: ref(false) }
    const view = mount(OptimizationView, {
    attachTo: document.body,
    global: { plugins: [router, createPinia()], provide: {
      [cuttingWorkspaceStateKey]: cuttingState,
      [currentResultServiceKey]: { forProject: () => current }, [projectIdKey]: project.id, [projectServiceKey]: service,
      [stockRepositoryKey]: createStockRepository(persistence), [materialRepositoryKey]: catalog.materials, [supplierRepositoryKey]: catalog.suppliers,
      [supplierProductRepositoryKey]: catalog.supplierProducts, [optimizationServiceFactoryKey]: factory,
      [cuttingPlanPdfServiceKey]: createCuttingPlanPdfService({ generate: vi.fn(), generateProject: pdfGenerate }),
    } },
  })
    workspaceStates.set(view, cuttingState)
    wrappers.push(view)
    return view
  }
  const wrapper = mountView()
  async function reopen(previous: VueWrapper) {
    previous.unmount()
    const view = mountView()
    await vi.waitFor(() => { expect(view.text()).not.toContain('Loading project inputs') })
    return view
  }
  await vi.waitFor(() => { expect(wrapper.text()).not.toContain('Loading project inputs') })
  async function start(): Promise<FakeWorker> {
    await vi.waitFor(() => { expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined() })
    const requestCount = workers.reduce((sum, worker) => sum + worker.requests.length, 0)
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => { expect(workers.reduce((sum, worker) => sum + worker.requests.length, 0)).toBeGreaterThan(requestCount) })
    const worker = workers.at(-1)
    if (worker === undefined) throw new Error('Missing worker')
    return worker
  }
  return { wrapper, reopen, mountView, persistence, catalog, service, project, other, product, part, workers, start, pdfGenerate, indexedDB, plans, current, router }
}
async function saveSettings(wrapper: VueWrapper): Promise<void> {
  await wrapper.get('#cutting-settings').trigger('submit')
  await vi.waitFor(() => { expect(wrapper.get('#cutting-settings button[type="submit"]').attributes('disabled')).toBeUndefined() })
  expect(wrapper.get('#cutting-settings').element.closest('dialog')?.hasAttribute('open')).toBe(false)
}
describe('Automatic project optimization', () => {
  it('synchronizes sidebar and inline copy selection without changing the plan', async () => {
    const { wrapper, start, current } = await setup()
    const worker = await start(); worker.complete(); await flushPromises()
    await vi.waitFor(() => { expect(exportReady(wrapper)).toBe(true) })
    const before = await current.load()
    await wrapper.get('[data-copy-key]').trigger('click')
    expect(wrapper.get('[aria-label="Selected part information"] dl').text()).toContain('Side panel · 1/2')
    expect(wrapper.get('[data-copy-key]').attributes('aria-pressed')).toBe('true')
    await wrapper.findAll('[data-copy-key]')[1]?.trigger('click')
    expect(wrapper.findAll('[data-copy-key]')[1]?.attributes('aria-pressed')).toBe('true')
    expect(wrapper.get('[data-panel-index]').attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('[data-copy-key]').isVisible()).toBe(true)
    expect(wrapper.findAll('button').some(control => control.text().includes('placed parts'))).toBe(false)
    expect(wrapper.find('[aria-label="Part inspection"]').exists()).toBe(false)
    expect(await current.load()).toEqual(before)
  })
  it('does not expose the previous result while a replacement is pending or fails', async () => {
    const { wrapper, start, current, persistence } = await setup()
    const first = await start(); first.complete(); await flushPromises()
    await vi.waitFor(() => { expect(exportReady(wrapper)).toBe(true) })
    const inventory = await persistence.stockItems.list()
    const older = await current.load()
    let finish: () => void = () => { throw new Error('Missing pending write') }
    vi.spyOn(current, 'replace').mockImplementationOnce(() => new Promise(resolve => {
      finish = () => { resolve({ ok: false, error: { kind: 'storageFailure', message: 'Unavailable' } }) }
    }))
    const second = await start(); second.complete(); await flushPromises()
    expect(exportReady(wrapper)).toBe(false)
    await wrapper.setProps({ cuttingPlansStep: true })
    expect(wrapper.text()).toContain('No current cutting document available')
    expect(wrapper.find('[aria-label="Complete vector PDF export"]').exists()).toBe(false)
    finish(); await flushPromises()
    expect(wrapper.find('[aria-label="Complete vector PDF export"]').exists()).toBe(false)
    expect(await current.load()).toEqual(older)
    expect(await persistence.stockItems.list()).toEqual(inventory)
  })
  it('shows a compact toolbar, nested panel parts and the interactive canvas without summary cards', async () => {
    const { wrapper, start } = await setup()
    expect(wrapper.get('dialog').attributes('open')).toBeUndefined()
    expect(wrapper.find('[aria-label="Empty cutting workspace"]').exists()).toBe(true)
    const worker = await start(); worker.complete(); await flushPromises()
    expect(wrapper.find('[aria-label="Empty cutting workspace"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="Cutting statistics"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="Overall utilization"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-panel-index]')).toHaveLength(1)
    expect(wrapper.findAll('[data-copy-key]')).toHaveLength(2)
    expect(wrapper.findAll('[aria-label="Cutting plan canvas"]')).toHaveLength(1)
    expect(wrapper.find('details').exists()).toBe(false)
    expect(wrapper.find('[aria-label="Complete vector PDF export"]').exists()).toBe(false)
  })
  it('opens compact settings and reveals invalid fields without starting a worker', async () => {
    const { wrapper, workers } = await setup()
    await wrapper.findAll('button').find(button => button.attributes('aria-label') === 'Cutting settings')?.trigger('click')
    expect(wrapper.get('dialog').attributes('open')).toBeDefined()
    await wrapper.get('#optimization-kerf').setValue(-1)
    await wrapper.get('#cutting-settings').trigger('submit')
    expect(wrapper.get('dialog').attributes('open')).toBeDefined()
    expect(wrapper.get('#optimization-kerf').attributes('aria-invalid')).toBe('true')
    expect(workers).toHaveLength(0)
  })
  it('rejects previously selected source-project offcuts before sending any worker input', async () => {
    const { wrapper, persistence, service, project, workers } = await setup()
    const owner = await service.projects.get(project.id)
    if (!owner.ok) throw new Error('Missing project')
    const own = stockItemSchema.parse({ ...validStockItemInput, provenance: { source: 'cutting', projectId: project.id, savedPlanId: 'old-plan', supplierProductId: validSupplierProductInput.id, panelIndex: 0, wasteIndex: 0 } })
    await persistence.stockItems.update(own.id, own)
    await persistence.projects.update(project.id, { ...owner.value, stockItemIds: [own.id] })
    await vi.waitFor(() => { expect(wrapper.find('form').exists()).toBe(true) })
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => { expect(wrapper.text()).toContain('Remove that stock selection in Materials before optimizing') })
    expect(workers).toHaveLength(0)
    expect(await persistence.stockItems.get(own.id)).toEqual({ ok: true, value: own })
    expect(await persistence.projects.get(project.id)).toMatchObject({ ok: true, value: { stockItemIds: [own.id] } })
  })

  it('cancels cutting settings drafts without changing the project or starting optimization', async () => {
    const { wrapper, workers, service, project } = await setup()
    const original = await service.projects.get(project.id)
    await wrapper.get('[aria-label="Cutting settings"]').trigger('click')
    await wrapper.get('#optimization-kerf').setValue(12)
    await wrapper.get('#cutting-settings').findAll('button').find(button => button.text() === 'Cancel')?.trigger('click')
    expect(await service.projects.get(project.id)).toEqual(original)
    expect(workers).toHaveLength(0)
    await wrapper.get('[aria-label="Cutting settings"]').trigger('click')
    expect(wrapper.get('#optimization-kerf').element).toHaveProperty('value', '3')
  })
  it('caps stock-only runs by real inventory, reports shortages and avoids duplicate consumption on rerun', async () => {
    const { wrapper, persistence, service, project, part, start, current } = await setup()
    const owner = await service.projects.get(project.id)
    if (!owner.ok) throw new Error('Missing project')
    const stock = stockItemSchema.parse({ ...validStockItemInput, lengthMm: 100, widthMm: 100, quantity: 1, grainDirection: 'none' })
    await persistence.stockItems.update(stock.id, stock)
    await service.projects.update(project.id, { ...owner.value, supplierProductIds: [], stockItemIds: [stock.id] })
    await service.parts(project.id).update(part.id, { ...part, lengthMm: 80, widthMm: 80, quantity: 3, grainDirection: 'none' })
    const worker = await start()
    expect(worker.request.type === 'optimizeProject' && worker.request.input.panels).toEqual([{ product: stockPanel(stock), quantity: 1 }])
    worker.complete()
    await vi.waitFor(async () => { expect(await persistence.stockItems.get(stock.id)).toEqual({ ok: false, error: { kind: 'notFound', id: stock.id } }) })
    await vi.waitFor(async () => { const loaded = await current.load(); expect(loaded.ok && loaded.value.result?.plan.metrics.unplacedCount).toBe(2) })
    expect(wrapper.get('#unplaced-parts-heading').text()).toContain('2')
    expect(wrapper.text()).toContain('Available panel supply is insufficient')
    const before = await persistence.projectStock.find(project.id)
    const rerun = await start()
    expect(rerun.request.type === 'optimizeProject' && rerun.request.input.panels[0]?.quantity).toBe(1)
    rerun.complete()
    await vi.waitFor(() => { expect(exportReady(wrapper)).toBe(true) })
    expect(await persistence.stockItems.get(stock.id)).toEqual({ ok: false, error: { kind: 'notFound', id: stock.id } })
    const after = await persistence.projectStock.find(project.id)
    expect(after.ok && after.value?.movements).toEqual(before.ok && before.value?.movements)
  })
  it('persists PDF-only cover settings and explicit Landscape across reopening without changing the project name or inventory', async () => {
    const { wrapper, reopen, workers, service, persistence, project, start, pdfGenerate } = await setup()
    const owner = await service.projects.get(project.id)
    if (!owner.ok) throw new Error('Missing project')
    expect((await service.projects.update(project.id, { ...owner.value, pdfSettings: { coverImage: pngCover } })).ok).toBe(true)
    const worker = await start()
    worker.complete()
    await showExport(wrapper)
    await flushPromises()
    expect(pdfGenerate.mock.calls.at(-1)?.[0]).toMatchObject({ orientation: 'portrait', title: project.name, cover: { image: pngCover } })
    const stock = await persistence.stockItems.list()
    const ledger = await persistence.projectStock.find(project.id)
    await wrapper.get('#pdf-document-title').setValue('Workshop fabrication package')
    await wrapper.get('#pdf-document-title').trigger('change')
    await wrapper.get('#pdf-description').setValue('Assembly notes\nSecond line')
    await wrapper.get('#pdf-description').trigger('change')
    await wrapper.findAll('button').find(button => button.text() === 'Landscape')?.trigger('click')
    await vi.waitFor(async () => {
      expect(await service.projects.get(project.id)).toMatchObject({ ok: true, value: { name: project.name, pdfSettings: { titleOverride: 'Workshop fabrication package', description: 'Assembly notes\nSecond line', orientation: 'landscape', coverImage: pngCover } } })
    })
    expect(workers).toHaveLength(1)
    const restored = await reopen(wrapper)
    await showExport(restored)
    await flushPromises()
    expect(restored.get<HTMLInputElement>('#pdf-document-title').element.value).toBe('Workshop fabrication package')
    expect(restored.get<HTMLTextAreaElement>('#pdf-description').element.value).toBe('Assembly notes\nSecond line')
    expect(pdfGenerate.mock.calls.at(-1)?.[0]).toMatchObject({ orientation: 'landscape', title: project.name, cover: { title: 'Workshop fabrication package', image: pngCover } })
    await restored.get('#pdf-document-title').setValue('')
    await restored.get('#pdf-document-title').trigger('change')
    await vi.waitFor(async () => {
      const saved = await service.projects.get(project.id)
      expect(saved.ok && saved.value.pdfSettings?.titleOverride).toBeUndefined()
    })
    expect(await persistence.stockItems.list()).toEqual(stock)
    expect(await persistence.projectStock.find(project.id)).toEqual(ledger)
  })

  it('defaults old projects to stock preference, discards canceled changes and persists explicit false', async () => {
    const { wrapper, reopen, workers, service, project } = await setup()
    await wrapper.get('[aria-label="Cutting settings"]').trigger('click')
    expect(wrapper.get<HTMLInputElement>('#optimization-prefer-stock').element.checked).toBe(true)
    expect(wrapper.get('#optimization-prefer-stock').attributes('aria-describedby')).toBe('optimization-prefer-stock-description')
    await wrapper.get('#optimization-prefer-stock').setValue(false)
    await wrapper.get('#cutting-settings').findAll('button').find(button => button.text() === 'Cancel')?.trigger('click')
    expect(await service.projects.get(project.id)).not.toHaveProperty('value.cuttingSettings')
    await wrapper.get('[aria-label="Cutting settings"]').trigger('click')
    expect(wrapper.get<HTMLInputElement>('#optimization-prefer-stock').element.checked).toBe(true)
    await wrapper.get('#optimization-prefer-stock').setValue(false)
    await saveSettings(wrapper)
    expect(workers).toHaveLength(0)
    expect(await service.projects.get(project.id)).toMatchObject({ ok: true, value: { cuttingSettings: { kerfMm: 3, edgeMarginMm: 0, preferStockPanels: false } } })
    const restored = await reopen(wrapper)
    await restored.get('[aria-label="Cutting settings"]').trigger('click')
    expect(restored.get<HTMLInputElement>('#optimization-prefer-stock').element.checked).toBe(false)
    await restored.get('#cutting-settings').findAll('button').find(button => button.text() === 'Cancel')?.trigger('click')
    await restored.get('#optimization-controls').trigger('submit')
    await vi.waitFor(() => { expect(workers).toHaveLength(1) })
    expect(workers[0]?.request.input.settings).toEqual({ kerfMm: 3, edgeMarginMm: 0, preferStockPanels: false })
  })
  it.each([undefined, true, false])('uses the saved Stock preference through reload, worker evaluation and reconciliation (%j)', async preference => {
    const { wrapper, reopen, workers, persistence, service, project, product, part, current } = await setup()
    const catalog = supplierProductSchema.parse({ ...product, lengthMm: 800, widthMm: 400, grainDirection: 'none' })
    expect((await persistence.supplierProducts.update(catalog.id, catalog)).ok).toBe(true)
    expect((await service.parts(project.id).update(part.id, { ...part, lengthMm: 200, widthMm: 400, quantity: 2, grainDirection: 'none', rotation: 'allowed' })).ok).toBe(true)
    const first = stockItemSchema.parse({ ...validStockItemInput, kind: 'fullPanel', lengthMm: 800, widthMm: 600, grainDirection: 'none', quantity: 1 })
    const second = stockItemSchema.parse({ ...first, id: 'z-second-owned-panel' })
    expect((await persistence.stockItems.update(first.id, first)).ok).toBe(true)
    expect((await persistence.stockItems.create(second)).ok).toBe(true)
    const owner = await service.projects.get(project.id)
    if (!owner.ok) throw new Error('Missing project')
    expect((await service.projects.update(project.id, { ...owner.value, stockItemIds: [first.id, second.id] })).ok).toBe(true)
    if (preference !== undefined) {
      await wrapper.get('[aria-label="Cutting settings"]').trigger('click')
      await wrapper.get('#optimization-prefer-stock').setValue(preference)
      await saveSettings(wrapper)
      expect(workers).toHaveLength(0)
    }
    const restored = await reopen(wrapper)
    await restored.get('#optimization-controls').trigger('submit')
    await vi.waitFor(() => { expect(workers).toHaveLength(1) })
    const worker = workers[0]
    if (!worker || worker.request.type !== 'optimizeProject') throw new Error('Missing project request')
    expect(worker.request.input.settings).toEqual({ kerfMm: 3, edgeMarginMm: 0, preferStockPanels: preference ?? true })
    expect(worker.request.input.panels).toEqual([{ product: catalog, quantity: 2 }, { product: stockPanel(first), quantity: 1 }, { product: stockPanel(second), quantity: 1 }])
    worker.complete()
    const expectedId = preference === false ? catalog.id : stockPanel(first).id
    await vi.waitFor(async () => {
      const saved = await current.load()
      expect(saved.ok && saved.value.result?.plan.panels.map(panel => panel.supplierProductId)).toEqual([expectedId])
      if (saved.ok && preference !== false) expect(saved.value.result?.contents.sources[0]?.product.stockItemId).toBe(first.id)
    })
    expect(await persistence.stockItems.get(second.id)).toEqual({ ok: true, value: second })
    expect(await persistence.stockItems.get(first.id)).toEqual(preference === false ? { ok: true, value: first } : { ok: false, error: { kind: 'notFound', id: first.id } })
    const before = await persistence.projectStock.find(project.id)
    await restored.get('#optimization-controls').trigger('submit')
    await vi.waitFor(() => { expect(workers.reduce((count, worker) => count + worker.requests.length, 0)).toBe(2) })
    workers.at(-1)?.complete()
    await vi.waitFor(() => { expect(exportReady(restored)).toBe(true) })
    await vi.waitFor(async () => {
      const after = await persistence.projectStock.find(project.id)
      expect(after.ok && after.value?.movements).toEqual(before.ok && before.value?.movements)
    })
    expect(await persistence.stockItems.get(second.id)).toEqual({ ok: true, value: second })
  })

  it('uses exact owned-stock sources and consumes the current plan allocation automatically', async () => {
    const { wrapper, persistence, service, project, start, current } = await setup()
    const owner = await service.projects.get(project.id)
    if (!owner.ok) throw new Error('Missing project')
    const stock = stockItemSchema.parse({ ...validStockItemInput, lengthMm: 2500, widthMm: 1250, quantity: 2 })
    await persistence.stockItems.update(stock.id, stock)
    expect((await service.projects.update(project.id, { ...owner.value, supplierProductIds: [], stockItemIds: [stock.id] })).ok).toBe(true)
    await vi.waitFor(() => { expect(wrapper.find('form').exists()).toBe(true) })
    const worker = await start()
    const request = worker.request
    if (request.type !== 'optimizeProject') throw new Error('Wrong request')
    expect(request.input.panels).toEqual([{ product: stockPanel(stock), quantity: stock.quantity }])
    worker.complete()
    await vi.waitFor(() => { expect(wrapper.find('[aria-label="Overall utilization"]').exists()).toBe(true) })
    expect(wrapper.get('[data-panel-index="0"]').text()).toContain('Panel 1')
    expect(wrapper.get('[data-panel-index="0"]').text()).not.toContain('Owned stock')
    await vi.waitFor(async () => { const saved = await current.load(); expect(saved.ok && saved.value.result?.contents.sources[0]?.product.stockItemId).toBe(stock.id) })
    expect(await persistence.stockItems.list()).toEqual({ ok: true, value: [{ ...stock, quantity: 1 }] })
    const ledger = await persistence.projectStock.find(project.id)
    expect(ledger.ok && ledger.value?.consumed[0]?.quantity).toBe(1)
    expect(await persistence.cuttingConfirmations.list()).toEqual({ ok: true, value: [] })
    const saved = await current.load()
    expect(saved.ok && saved.value.result?.plan.metrics.placedCount).toBe(2)
  })

  it('edits and exports the displayed plan with undo/reset while leaving saved parts, selections and inventory unchanged', async () => {
    const { wrapper, persistence, service, project, workers, start, pdfGenerate } = await setup()
    const stock = await persistence.stockItems.list()
    const savedProject = await service.projects.get(project.id)
    const savedParts = await service.parts(project.id).list()
    const worker = await start()
    const input = structuredClone(worker.request.input)
    worker.complete(); await flushPromises()
    async function click(label: string): Promise<void> {
      if (label === 'Optimization') { await showOptimization(wrapper); return }
      const button = wrapper.findAll('button').find(button => button.text() === label)
      if (button === undefined) throw new Error(`Missing ${label}`)
      await button.trigger('click')
    }
    expect(wrapper.text()).not.toContain('Validate Cutting')
    expect(wrapper.find('[aria-label="Complete vector PDF export"]').exists()).toBe(false)
    expect(wrapper.findAll('button').some(control => control.text() === 'Continue to Export')).toBe(false)
    await showExport(wrapper);
    await click('Download PDF'); await flushPromises()
    await click('Optimization')
    expect(pdfGenerate.mock.calls[0]?.[0].panels[0]).toMatchObject({ edited: false, materialName: validMaterialInput.name })
    expect(pdfGenerate.mock.calls[0]?.[0].panels[0]?.scene.parts[0]?.copyIndex).toBe(0)
    wrapper.get('[data-panel-index][aria-pressed="true"]').element.closest('li')?.querySelector<HTMLButtonElement>('[data-copy-key]')?.click()
    await flushPromises()
    await wrapper.findAll('button').find(control => control.text() === 'Choose swap target')?.trigger('click')
    await wrapper.get('#cutting-viewer-swap').setValue(wrapper.get('#cutting-viewer-swap option:nth-child(2)').attributes('value'))
    await click('Swap selected copies')
    expect(wrapper.text()).toContain('Swap accepted and independently validated')
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(true)
    expect(activeCopy(wrapper)).toContain('Side panel · 2/2')
    await showExport(wrapper)
    await click('Portrait')
    await flushPromises()
    await click('Download PDF'); await flushPromises()
    await click('Optimization')
    expect(pdfGenerate.mock.calls.at(-1)?.[0].panels[0]).toMatchObject({ edited: true, orientation: 'portrait' })
    expect(pdfGenerate.mock.calls.at(-1)?.[0].panels[0]?.scene.parts[0]?.copyIndex).toBe(1)
    await click('Undo edit')
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(true)
    expect(activeCopy(wrapper)).toContain('Side panel · 1/2')
    await showExport(wrapper);
    await click('Download PDF'); await flushPromises()
    await click('Optimization')
    expect(pdfGenerate.mock.calls.at(-1)?.[0].panels[0]?.edited).toBe(false)
    expect(pdfGenerate.mock.calls.at(-1)?.[0].panels[0]?.scene).toEqual(pdfGenerate.mock.calls[0]?.[0].panels[0]?.scene)
    await click('Redo edit')
    await click('Reset to Optimized Plan')
    expect(activeCopy(wrapper)).toContain('Side panel · 1/2')
    expect(worker.request.input).toEqual(input)
    expect(workers).toHaveLength(1)
    expect(await persistence.stockItems.list()).toEqual(stock)
    expect(await service.projects.get(project.id)).toEqual(savedProject.ok ? { ok: true, value: { ...savedProject.value, pdfSettings: { orientation: 'portrait' } } } : savedProject)
    expect(await service.parts(project.id).list()).toEqual(savedParts)
  })
  it('loads only active-project parts and selected catalog products', async () => {
    const { wrapper, start, product, part } = await setup()
    expect(wrapper.find('[data-panel-id]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Unselected panel')
    const worker = await start()
    expect(worker.request.input.parts).toEqual([part])
    expect(worker.request.type).toBe('optimizeProject')
    expect(worker.request.type === 'optimizeProject' && worker.request.input.panels).toEqual([{ product, quantity: part.quantity }])
    expect(worker.request.input.settings).toEqual({ kerfMm: 3, edgeMarginMm: 0, preferStockPanels: true })
    expect(wrapper.text()).toContain('Optimization running')
  })
  it('displays the validated strategy, utilization, waste, dimensions and quantities without modifying inventory or selections', async () => {
    const { wrapper, persistence, service, project, start } = await setup()
    const stock = await persistence.stockItems.list()
    const savedProject = await service.projects.get(project.id)
    const worker = await start(); worker.complete(); await flushPromises()
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(true)
    expect(wrapper.findAll('[aria-label="Panels used"] [data-copy-key]')).toHaveLength(2)
    expect(wrapper.find('[aria-label="Cutting layout"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Cutting layout · Select a placed part')
    expect(wrapper.findAll('button').some(button => button.text() === 'Refresh inputs')).toBe(false)
    expect(wrapper.find('[aria-label="Cutting plan canvas"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="Overall utilization"]').exists()).toBe(true)
    expect(wrapper.get('[aria-label="Panels used"]').text()).toContain('Side panel')
    expect(wrapper.get('[aria-label="Panels used"]').text()).toContain('× 1')
    expect(wrapper.get('[aria-label="Panels used"]').text()).not.toContain('Catalog')
    expect(wrapper.get('[aria-label="Panels used"]').text()).not.toContain('Local Timber Yard')
    expect(wrapper.get('[aria-label="Panels used"]').find('img').exists()).toBe(false)
    expect(wrapper.find('[aria-label="Selected panel"]').exists()).toBe(false)
    expect(wrapper.get('[data-panel-index="0"]').text()).not.toContain('Catalog')
    const inputSnapshot = structuredClone(worker.request.input)
    await wrapper.get('[data-copy-key]').trigger('click')
    const zoom = wrapper.findAll('button').find(button => button.text() === 'Zoom in')
    if (zoom === undefined) throw new Error('Missing zoom control')
    await zoom.trigger('click')
    expect(wrapper.get('[aria-label="Selected part information"] dl').text()).toContain('Side panel · 1/2')
    expect(worker.request.input).toEqual(inputSnapshot)
    expect(await persistence.stockItems.list()).toEqual(stock)
    expect(await service.projects.get(project.id)).toEqual(savedProject)
  })
  it('automatically skips references with a different material or even slightly different thickness', async () => {
    const { wrapper, catalog, service, project, product, start } = await setup()
    await catalog.materials.create({ ...validMaterialInput, id: 'different-material' })
    const wrongMaterial = supplierProductSchema.parse({ ...product, id: 'wrong-material', materialId: 'different-material' })
    const wrongThickness = supplierProductSchema.parse({ ...product, id: 'wrong-thickness', thicknessMm: 18.000001 })
    await catalog.supplierProducts.create(wrongMaterial); await catalog.supplierProducts.create(wrongThickness)
    const saved = await service.projects.get(project.id)
    if (!saved.ok) throw new Error('Missing project')
    await service.projects.update(project.id, { ...saved.value, supplierProductIds: [product.id, wrongMaterial.id, wrongThickness.id] })
    const worker = await start()
    expect(worker.request.type === 'optimizeProject' && worker.request.input.panels).toHaveLength(3)
    worker.complete(); await flushPromises()
    expect(wrapper.text()).toContain('No matching material and exact thickness')
    expect(wrapper.findAll('[aria-label="Panels used"] [data-copy-key]')).toHaveLength(2)
    expect(wrapper.findAll('[data-panel-index]')).toHaveLength(1)
    expect(wrapper.get('[data-panel-index]').text()).toContain(`${String(product.lengthMm)} × ${String(product.widthMm)} × ${String(product.thicknessMm)} mm`)
    expect(wrapper.get('[aria-label="Panels used"]').text()).not.toContain(product.name)
  })
  it('includes incompatible project parts as unplaced instead of silently filtering them', async () => {
    const { wrapper, pdfGenerate, service, project, part, start } = await setup()
    await service.parts(project.id).create({ ...part, id: 'thick-part', name: 'Thick part', thicknessMm: 19, quantity: 3 })
    const worker = await start()
    expect(worker.request.input.parts).toHaveLength(2)
    worker.complete(); await flushPromises()
    await showExport(wrapper)
    expect(pdfGenerate.mock.calls.at(-1)?.[0].unplaced).toEqual(expect.arrayContaining([expect.objectContaining({ count: 3, reason: 'noCompatiblePanel' })]))
    await showOptimization(wrapper)
    expect(wrapper.get('#unplaced-parts-heading').text()).toContain('3')
    const unplaced = wrapper.get('[aria-label="Inspect unplaced part Thick part"]')
    expect(unplaced.text()).toContain('720 × 560 × 19 mm')
    expect(unplaced.text()).toContain('No compatible selected panel.')
    await unplaced.trigger('click')
    const details = wrapper.get('[aria-label="Unplaced part details"]')
    expect(details.text()).toContain('Thick part')
    expect(details.text()).toContain('Unplaced quantity 3')
    expect(wrapper.findAll('[data-copy-key]').every(row => !row.attributes('data-copy-key')?.includes('thick-part'))).toBe(true)
  })
  it('reports oversized parts and grain with forbidden rotation as impossible placements', async () => {
    const { wrapper, pdfGenerate, service, project, part, start } = await setup()
    await service.parts(project.id).create({ ...part, id: 'huge-part', name: 'Oversized', lengthMm: 9000, widthMm: 9000 })
    await service.parts(project.id).create({ ...part, id: 'grain-part', name: 'Cross grain', grainDirection: 'width' })
    const worker = await start(); worker.complete(); await flushPromises()
    await showExport(wrapper)
    expect(pdfGenerate.mock.calls.at(-1)?.[0].unplaced).toEqual(expect.arrayContaining([expect.objectContaining({ count: 2, reason: 'constraintsPreventPlacement' })]))
    await showOptimization(wrapper)
    await showExport(wrapper)
    expect(pdfGenerate.mock.calls.at(-1)?.[0].unplaced).toEqual(expect.arrayContaining([expect.objectContaining({ count: 2, reason: 'constraintsPreventPlacement' })]))
    await showOptimization(wrapper)
  })
  it('supplies multiple catalog panels automatically without consuming physical stock', async () => {
    const { wrapper, pdfGenerate, service, project, part, start, persistence } = await setup()
    const stock = await persistence.stockItems.list()
    await service.parts(project.id).update(part.id, { ...part, quantity: 50 })
    const worker = await start(); worker.complete(); await flushPromises()
    expect(worker.request.type === 'optimizeProject' && worker.request.input.panels[0]?.quantity).toBe(50)
    await showExport(wrapper)
    expect(pdfGenerate.mock.calls.at(-1)?.[0].unplaced).toEqual([])
    expect(pdfGenerate.mock.calls.at(-1)?.[0].panels.length).toBeGreaterThan(1)
    expect(await persistence.stockItems.list()).toEqual(stock)
    await showOptimization(wrapper)
    expect(wrapper.text()).toContain('All parts placed.')
  })
  it('cancels and ignores a late reply before starting a newer request', async () => {
    const { wrapper, start, workers } = await setup()
    const first = await start()
    const lateReply = first.onmessage
    await wrapper.get('form button[type="button"]').trigger('click')
    expect(first.terminate).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain('Optimization cancelled')
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => { expect(workers).toHaveLength(2) })
    lateReply?.(new MessageEvent('message', { data: handleOptimizationRequest(first.request) }))
    await flushPromises()
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(false)
    workers[1]?.complete(); await flushPromises()
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(true)
  })
  it('terminates the worker and removes handlers when leaving the project section', async () => {
    const { wrapper, start } = await setup()
    const worker = await start(); wrapper.unmount()
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(worker.onmessage).toBeNull()
    expect(worker.onerror).toBeNull()
  })
  it('clears old results after changing settings', async () => {
    const { wrapper, start } = await setup()
    const worker = await start(); worker.complete(); await flushPromises()
    await vi.waitFor(() => { expect(wrapper.get('#optimization-kerf').attributes('disabled')).toBeUndefined() })
    await wrapper.get('#optimization-kerf').setValue(4)
    await saveSettings(wrapper)
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(false)
  })
  it.each(['optimization-kerf', 'optimization-margin'])('validates empty and negative %s without starting a worker', async id => {
    const { wrapper, workers } = await setup()
    await wrapper.get('[aria-label="Cutting settings"]').trigger('click')
    for (const value of ['', -1]) {
      await wrapper.get(`#${id}`).setValue(value)
      await wrapper.get('#cutting-settings').trigger('submit')
      expect(wrapper.get(`#${id}`).attributes('aria-invalid')).toBe('true')
      expect(wrapper.get('dialog').attributes('open')).toBeDefined()
    }
    expect(workers).toHaveLength(0)
  })
  it('reports margins that prevent placement without allocating an empty panel', async () => {
    const { wrapper, pdfGenerate, start } = await setup()
    await wrapper.get('#optimization-margin').setValue(2000)
    await saveSettings(wrapper)
    const worker = await start(); worker.complete(); await flushPromises()
    await showExport(wrapper)
    expect(pdfGenerate.mock.calls.at(-1)?.[0].unplaced).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'constraintsPreventPlacement' })]))
    await showOptimization(wrapper)
    expect(wrapper.text()).toContain('No panels allocated')
  })
  it('surfaces worker errors with retry available', async () => {
    const { wrapper, start } = await setup()
    const worker = await start()
    worker.onerror?.(new ErrorEvent('error', { message: 'Worker crashed' })); await flushPromises()
    expect(wrapper.text()).toContain('Optimization failed: Worker crashed')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined()
  })
  it('rejects a worker plan that fails independent validation', async () => {
    const { wrapper, start } = await setup()
    const worker = await start()
    if (worker.request.type !== 'optimizeProject') throw new Error('Expected project request')
    const selection = optimizeProject(worker.request.input)
    if (!selection.ok) throw new Error('Expected valid fixture')
    const panel = selection.plan.panels[0]
    if (!panel) throw new Error('Expected panel')
    const invalid = { ...selection, plan: { ...selection.plan, panels: [{ ...panel, plan: { ...panel.plan, tree: { ...panel.plan.tree, region: { ...panel.plan.tree.region, xMm: 10 } } } }] } }
    worker.onmessage?.(new MessageEvent('message', { data: { type: 'projectResult', requestId: worker.request.requestId, selection: invalid } }))
    await flushPromises()
    expect(wrapper.text()).toContain('failed independent validation')
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(false)
  })
  it('rereads project selections before running and refuses a removed product', async () => {
    const { wrapper, service, project, workers } = await setup()
    const saved = await service.projects.get(project.id)
    if (!saved.ok) throw new Error('Missing project')
    await service.projects.update(project.id, { ...saved.value, supplierProductIds: [] })
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => { expect(wrapper.text()).toContain('Select catalog or stock panels in this project') })
    expect(workers).toHaveLength(0)
  })
  it('handles storage failures and retry without showing previous inputs as a plan', async () => {
    const fixture = await setup()
    const { catalog, reopen } = fixture
    let { wrapper } = fixture
    const spy = vi.spyOn(catalog.supplierProducts, 'list').mockResolvedValueOnce({ ok: false, error: { kind: 'storageFailure', message: 'Disk unavailable' } })
    wrapper = await reopen(wrapper)
    await vi.waitFor(() => { expect(wrapper.text()).toContain('Could not access local storage') })
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
    spy.mockRestore()
    wrapper = await reopen(wrapper)
    await vi.waitFor(() => { expect(wrapper.find('form').exists()).toBe(true) })
  })
  it('shows empty scoped input states without exposing another project’s parts', async () => {
    const fixture = await setup()
    const { service, project, part, reopen } = fixture
    let { wrapper } = fixture
    await service.parts(project.id).delete(part.id)
    const saved = await service.projects.get(project.id)
    if (!saved.ok) throw new Error('Missing project')
    await service.projects.update(project.id, { ...saved.value, supplierProductIds: [] })
    wrapper = await reopen(wrapper)
    await vi.waitFor(() => { expect(wrapper.text()).toContain('No parts in this project') })
    expect(wrapper.text()).toContain('No selected panels')
    expect(wrapper.text()).not.toContain('Other project part')
  })
  it('shows loading and disables controls when reopening repository snapshots', async () => {
    const fixture = await setup()
    const { catalog, mountView } = fixture
    let { wrapper } = fixture
    const saved = await catalog.supplierProducts.list()
    let finish: () => void = () => { throw new Error('Not started') }
    vi.spyOn(catalog.supplierProducts, 'list').mockReturnValueOnce(new Promise(resolve => { finish = () => { resolve(saved) } }))
    wrapper.unmount()
    wrapper = mountView()
    await flushPromises()
    expect(wrapper.text()).toContain('Loading project inputs')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('button').attributes('disabled')).toBeDefined()
    finish()
    await vi.waitFor(() => { expect(wrapper.find('form').exists()).toBe(true) })
  })
  it('cancels input loading before a worker is created and ignores the late load', async () => {
    const { wrapper, service, project, workers } = await setup()
    const saved = await service.projects.get(project.id)
    let finish: () => void = () => { throw new Error('Not started') }
    vi.spyOn(service.projects, 'get').mockReturnValueOnce(new Promise(resolve => { finish = () => { resolve(saved) } }))
    await wrapper.get('form').trigger('submit')
    await wrapper.get('form button[type="button"]').trigger('click')
    finish(); await flushPromises()
    expect(workers).toHaveLength(0)
    expect(wrapper.text()).toContain('Optimization cancelled')
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(false)
  })
  it('ignores responses with the wrong request ID while the current request continues', async () => {
    const { wrapper, start } = await setup()
    const worker = await start()
    worker.onmessage?.(new MessageEvent('message', { data: { ...handleOptimizationRequest(worker.request), requestId: worker.request.requestId + 1 } }))
    await flushPromises()
    expect(wrapper.text()).toContain('Optimization running')
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(false)
    worker.complete(); await flushPromises()
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(true)
  })
  it('reports a valid zero-placement plan without claiming parts were produced', async () => {
    const { wrapper, service, project, part, start } = await setup()
    await service.parts(project.id).update(part.id, { ...part, lengthMm: 9000, widthMm: 9000 })
    const worker = await start(); worker.complete(); await flushPromises()
    expect(wrapper.findAll('[aria-label="Panels used"] [data-copy-key]')).toHaveLength(0)
    expect(wrapper.find('table').exists()).toBe(false)
    expect(wrapper.get('#unplaced-parts-heading').text()).toContain('Unplaced parts')
  })
  it('places a part when the terminal kerf consumes the remaining strip', async () => {
    const { wrapper, catalog, product, start } = await setup()
    await catalog.supplierProducts.update(product.id, { ...product, lengthMm: 723, widthMm: 560 })
    const worker = await start(); worker.complete(); await flushPromises()
    expect(wrapper.findAll('[aria-label="Panels used"] [data-copy-key]').length).toBeGreaterThan(0)
  })
  it('reports parts larger than the usable panel instead of placing them', async () => {
    const { wrapper, pdfGenerate, catalog, product, start } = await setup()
    await catalog.supplierProducts.update(product.id, { ...product, lengthMm: 719, widthMm: 560 })
    const worker = await start(); worker.complete(); await flushPromises()
    await showExport(wrapper)
    expect(pdfGenerate.mock.calls.at(-1)?.[0].unplaced).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'constraintsPreventPlacement' })]))
    await showOptimization(wrapper)
    expect(wrapper.findAll('[aria-label="Panels used"] [data-copy-key]')).toHaveLength(0)
  })
  it('saves only technical parameters without running optimization and uses them on the next Optimize', async () => {
    const { wrapper, start, workers } = await setup()
    await wrapper.get('[aria-label="Cutting settings"]').trigger('click')
    expect(wrapper.get('#cutting-settings').findAll('input[type="number"]')).toHaveLength(2)
    expect(wrapper.get('#cutting-settings').text()).not.toMatch(/supplier|Available quantity|planning limit/i)
    await wrapper.get('#optimization-kerf').setValue(4.5)
    await wrapper.get('#optimization-margin').setValue(10)
    await saveSettings(wrapper)
    expect(workers).toHaveLength(0)
    expect(useToastStore().notifications.at(-1)?.title).toBe('Cutting settings saved')
    const worker = await start()
    expect(worker.request.input.settings).toEqual({ kerfMm: 4.5, edgeMarginMm: 10, preferStockPanels: true })
    worker.complete(); await flushPromises()
    expect(wrapper.find('[data-panel-id]').exists()).toBe(false)
  })
  it('disables unavailable and broken catalog panels without repairing records', async () => {
    const fixture = await setup()
    const { catalog, persistence, product, workers, reopen } = fixture
    let { wrapper } = fixture
    await catalog.supplierProducts.update(product.id, { ...product, availability: 'unavailable' })
    wrapper = await reopen(wrapper)
    await vi.waitFor(() => { expect(wrapper.text()).toContain('Unavailable') })
    expect(wrapper.find('[data-panel-id]').exists()).toBe(false)
    await persistence.suppliers.delete(product.supplierId)
    wrapper = await reopen(wrapper)
    await vi.waitFor(() => { expect(wrapper.text()).toContain('Missing catalog reference') })
    expect(wrapper.find('[data-panel-id]').exists()).toBe(false)
    expect(workers).toHaveLength(0)
    expect((await persistence.supplierProducts.get(product.id)).ok).toBe(true)
  })

  it('explicitly reports missing selected products without changing selections', async () => {
    const fixture = await setup()
    const { persistence, product, service, project, reopen } = fixture
    let { wrapper } = fixture
    await persistence.supplierProducts.delete(product.id)
    wrapper = await reopen(wrapper)
    await vi.waitFor(() => { expect(wrapper.text()).toContain(`Missing selected products: ${product.id}`) })
    const saved = await service.projects.get(project.id)
    expect(saved.ok && saved.value.supplierProductIds).toEqual([product.id])
  })
})

describe('automatic workflow and per-panel integration', () => {
  it('offers one Optimize action without a panel picker or single/multi mode selector', async () => {
    const { wrapper, start } = await setup()
    expect(wrapper.find('#optimization-panel').exists()).toBe(false)
    expect(wrapper.find('select').exists()).toBe(false)
    expect(wrapper.findAll('button').filter(button => button.text() === 'Optimize')).toHaveLength(1)
    expect(wrapper.text()).not.toMatch(/single.panel|multi.panel/i)
    const worker = await start()
    worker.complete(); await flushPromises()
    expect(wrapper.findAll('[data-panel-index]')).toHaveLength(1)
    expect(wrapper.findAll('[aria-label="Panels used"] [data-copy-key]')).toHaveLength(2)
  })
  it('ignores legacy catalog quantity limits, preserving stored fields and other projects unchanged', async () => {
    const fixture = await setup()
    const { wrapper, reopen, persistence, service, project, other, part, start } = fixture
    const stock = await persistence.stockItems.list()
    const untouched = await service.projects.get(other.id)
    const owner = await service.projects.get(project.id)
    if (!owner.ok) throw new Error('Missing project')
    await service.projects.update(project.id, { ...owner.value, panelQuantities: [{ supplierProductId: validSupplierProductInput.id, quantity: 0 }] })
    const configured = await service.projects.get(project.id)
    const worker = await start(); worker.complete(); await flushPromises()
    expect(worker.request.type === 'optimizeProject' && worker.request.input.panels[0]?.quantity).toBe(part.quantity)
    expect(await service.projects.get(project.id)).toEqual(configured)
    expect(await service.projects.get(other.id)).toEqual(untouched)
    expect(await persistence.stockItems.list()).toEqual(stock)
    const restored = await reopen(wrapper)
    await vi.waitFor(() => { expect(restored.find('[aria-label="Panel cutting workspace"]').exists()).toBe(true) })
    expect(restored.find('[data-panel-id]').exists()).toBe(false)
  })
  it('preserves failed settings drafts for retry without launching optimization or success toast', async () => {
    const { wrapper, service, workers } = await setup()
    vi.spyOn(service.projects, 'update').mockResolvedValueOnce({ ok: false, error: { kind: 'storageFailure', message: 'Cannot save' } })
    await wrapper.get('[aria-label="Cutting settings"]').trigger('click')
    await wrapper.get('#optimization-kerf').setValue(5)
    await wrapper.get('#cutting-settings').trigger('submit')
    await vi.waitFor(() => { expect(wrapper.text()).toContain('Could not access local storage') })
    expect(workers).toHaveLength(0)
    expect(useToastStore().notifications).toEqual([])
    expect(wrapper.get('#optimization-kerf').element).toHaveProperty('value', '5')
    await saveSettings(wrapper)
    expect(workers).toHaveLength(0)
  })
  it('navigates layouts and preserves independent edits, undo, viewport and complete-result PDF exports', async () => {
    const { wrapper, catalog, service, project, product, part, start, pdfGenerate, persistence } = await setup()
    await catalog.supplierProducts.update(product.id, { ...product, lengthMm: 1443, widthMm: 560 })
    await service.parts(project.id).update(part.id, { ...part, quantity: 4 })
    const stock = await persistence.stockItems.list()
    const worker = await start()
    const snapshot = structuredClone(worker.request.input)
    worker.complete(); await flushPromises()
    expect(wrapper.findAll('[aria-label="Panels used"] [data-copy-key]')).toHaveLength(4)
    expect(wrapper.findAll('[data-panel-index]')).toHaveLength(2)
    expect(wrapper.text()).toContain('All parts placed.')
    const bars = wrapper.findAll('[role="progressbar"]')
    expect(bars).toHaveLength(2)
    for (const bar of bars) {
      const utilization = Number(bar.attributes('aria-valuenow'))
      expect(utilization).toBeGreaterThan(99)
      expect(utilization).toBeLessThanOrEqual(100)
      expect(bar.get('span').attributes('style')).toContain(`width: ${String(utilization)}%`)
    }
    async function click(label: string): Promise<void> {
      if (label === 'Optimization') { await showOptimization(wrapper); return }
      const button = wrapper.findAll('button').find(button => button.text() === label)
      if (!button) throw new Error(`Missing ${label}`)
      await button.trigger('click')
    }
    wrapper.get('[data-panel-index][aria-pressed="true"]').element.closest('li')?.querySelector<HTMLButtonElement>('[data-copy-key]')?.click()
    await flushPromises()
    await wrapper.findAll('button').find(control => control.text() === 'Choose swap target')?.trigger('click')
    await wrapper.get('#cutting-viewer-swap').setValue(wrapper.get('#cutting-viewer-swap option:nth-child(2)').attributes('value'))
    await click('Swap selected copies')
    expect(activeCopy(wrapper)).toContain('Side panel · 2/4')
    await click('Zoom in')
    expect(wrapper.get('[aria-label="Canvas zoom"]').text()).toBe('125% of fit')
    await showExport(wrapper);
    await click('Download PDF'); await flushPromises()
    await click('Optimization')
    expect(wrapper.get('[aria-label="Canvas zoom"]').text()).toBe('125% of fit')
    expect(pdfGenerate.mock.calls[0]?.[0].panels[0]?.edited).toBe(true)
    expect(pdfGenerate.mock.calls[0]?.[0].panels[0]?.unplaced).toMatchObject([{ firstCopyIndex: 2, count: 2, reason: { kind: 'allocatedElsewhere' } }])
    expect(wrapper.get('#panel-parts-0').isVisible()).toBe(true)
    expect(wrapper.get('#panel-parts-1').isVisible()).toBe(false)
    await wrapper.get('[data-panel-index="1"]').trigger('click')
    expect(activeCopy(wrapper)).toContain('Side panel · 3/4')
    expect(wrapper.get('#panel-parts-0').isVisible()).toBe(false)
    expect(wrapper.get('#panel-parts-1').isVisible()).toBe(true)
    expect(wrapper.get('[data-panel-index="1"]').attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('#cutting-viewer-swap').exists()).toBe(false)
    expect(wrapper.find('#cutting-viewer-swap').exists()).toBe(false)
    expect(wrapper.findAll('[aria-label="Cutting plan canvas"]')).toHaveLength(1)
    await showExport(wrapper);
    await click('Download PDF'); await flushPromises()
    await click('Optimization')
    expect(pdfGenerate.mock.calls[1]?.[0].panels[1]?.edited).toBe(false)
    expect(pdfGenerate.mock.calls[1]?.[0].panels[1]?.scene.parts[0]?.copyIndex).toBe(2)
    await wrapper.get('[data-panel-index="0"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[aria-label="Canvas zoom"]').text()).toBe('100% of fit')
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(true)
    expect(activeCopy(wrapper)).toContain('Side panel · 2/4')
    await click('Undo edit')
    expect(activeCopy(wrapper)).toContain('Side panel · 1/4')
    const downloads = vi.mocked(downloadCuttingPlanPdf).mock.calls.length
    let finish: () => void = () => { throw new Error('Export has not started') }
    pdfGenerate.mockImplementationOnce(() => new Promise(resolve => { finish = () => { resolve(new Uint8Array([2])) } }))
    await showExport(wrapper);
    expect(wrapper.text()).toContain('Generating cutting document')
    await click('Optimization')
    await wrapper.get('[data-panel-index="1"]').trigger('click')
    finish(); await flushPromises()
    expect(vi.mocked(downloadCuttingPlanPdf).mock.calls).toHaveLength(downloads)
    expect(worker.request.input).toEqual(snapshot)
    expect(await persistence.stockItems.list()).toEqual(stock)
  })
  it('restores saved cutting parameters after reopening without changing legacy quantity fields', async () => {
    const { wrapper, reopen, service, project, workers } = await setup()
    await wrapper.get('[aria-label="Cutting settings"]').trigger('click')
    await wrapper.get('#optimization-kerf').setValue(6)
    await wrapper.get('#optimization-margin').setValue(12)
    await saveSettings(wrapper)
    expect(await service.projects.get(project.id)).toMatchObject({ ok: true, value: { cuttingSettings: { kerfMm: 6, edgeMarginMm: 12 } } })
    const restored = await reopen(wrapper)
    await restored.get('[aria-label="Cutting settings"]').trigger('click')
    expect(restored.get('#optimization-kerf').element).toHaveProperty('value', '6')
    expect(restored.get('#optimization-margin').element).toHaveProperty('value', '12')
    expect(workers).toHaveLength(0)
  })
})

describe('automatic current result in the optimization workspace', () => {
  async function click(wrapper: VueWrapper, text: string): Promise<void> {
    if (text === 'Optimization') { await showOptimization(wrapper); return }
    const button = wrapper.findAll('button').find(button => button.text() === text)
    if (!button) throw new Error(`Missing ${text}`)
    await button.trigger('click')
  }
  async function editSwap(wrapper: VueWrapper): Promise<void> {
    wrapper.get('[data-panel-index][aria-pressed="true"]').element.closest('li')?.querySelector<HTMLButtonElement>('[data-copy-key]')?.click()
    await flushPromises()
    await wrapper.findAll('button').find(control => control.text() === 'Choose swap target')?.trigger('click')
    await wrapper.get('#cutting-viewer-swap').setValue(wrapper.get('#cutting-viewer-swap option:nth-child(2)').attributes('value'))
    await click(wrapper, 'Swap selected copies')
  }
  async function persisted(current: ReturnType<ReturnType<typeof createCurrentResultService>['forProject']>, copies?: readonly number[]) {
    await vi.waitFor(async () => {
      const loaded = await current.load()
      expect(loaded.ok && loaded.value.result).toBeTruthy()
      if (copies) expect(loaded.ok && loaded.value.result?.plan.panels.map(panel => panel.plan.placements[0]?.copyIndex)).toEqual(copies)
    })
  }
  it('automatically persists edits on all panels, restores them and reuses viewing and PDF export', async () => {
    const fixture = await setup()
    const { catalog, service, project, product, part, current, start, pdfGenerate, persistence, reopen } = fixture
    let { wrapper } = fixture
    await catalog.supplierProducts.update(product.id, { ...product, lengthMm: 1443, widthMm: 560 })
    await service.parts(project.id).update(part.id, { ...part, quantity: 4 })
    const stock = await persistence.stockItems.list()
    const worker = await start(); worker.complete(); await flushPromises()
    await persisted(current)
    for (const text of ['Save Plan', 'Open Plan', 'Validate Plan', 'Saved plans', 'Unsaved result']) expect(wrapper.text()).not.toContain(text)
    await editSwap(wrapper)
    await wrapper.get('[data-panel-index="1"]').trigger('click')
    await editSwap(wrapper)
    await persisted(current, [1, 3])
    const saved = await current.load()
    expect(saved.ok && saved.value.result?.contents.panels.map(panel => panel.edited)).toEqual([true, true])
    // Reopening exercises restoration without an explicit Open or Save action.
    await vi.waitFor(() => { expect(wrapper.get('button').attributes('disabled')).toBeUndefined() })
    wrapper = await reopen(wrapper)
    await vi.waitFor(() => { expect(wrapper.find('[aria-label="Cutting plan canvas"]').exists()).toBe(true) })
    expect(activeCopy(wrapper)).toContain('Side panel · 2/4')
    await showExport(wrapper);
    await click(wrapper, 'Download PDF'); await flushPromises()
    await click(wrapper, 'Optimization')
    expect(pdfGenerate.mock.calls[0]?.[0].panels[0]?.edited).toBe(true)
    expect(pdfGenerate.mock.calls[0]?.[0].panels[0]?.scene.parts[0]?.copyIndex).toBe(1)
    await wrapper.get('[data-panel-index="1"]').trigger('click')
    expect(activeCopy(wrapper)).toContain('Side panel · 4/4')
    expect(wrapper.findAll('button').some(button => button.text() === 'Reset to Saved Plan')).toBe(true)
    expect(await persistence.stockItems.list()).toEqual(stock)
    const list = await persistence.savedPlanSummaries.listForProject(project.id)
    expect(list.ok && list.value).toHaveLength(1)
  })
  it('warns before discarding edits when automatic persistence fails and restores rejected inputs', async () => {
    const { wrapper, current, start } = await setup()
    const worker = await start(); worker.complete(); await persisted(current)
    vi.spyOn(current, 'replace').mockResolvedValue({ ok: false, error: { kind: 'storageFailure', message: 'Disk unavailable' } })
    await editSwap(wrapper)
    await vi.waitFor(() => { expect(wrapper.text()).toContain('Could not access local storage') })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await wrapper.get('#optimization-kerf').setValue(7)
    await wrapper.get('#cutting-settings').trigger('submit')
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Discard unsaved manual'))
    expect(wrapper.get('#optimization-kerf').element).toHaveProperty('value', '7')
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(true)
    await click(wrapper, 'Reset to Optimized Plan')
    expect(wrapper.find('[aria-label="Panel cutting workspace"]').exists()).toBe(true)
    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)
  })
  it('replaces the previous result after reoptimization without keeping a run history', async () => {
    const { wrapper, current, persistence, project, start } = await setup()
    let worker = await start(); worker.complete(); await persisted(current)
    const first = await current.load()
    await vi.waitFor(() => { expect(wrapper.get('button').attributes('disabled')).toBeUndefined() })
    worker = await start(); worker.complete(); await persisted(current)
    await vi.waitFor(async () => { const loaded = await current.load(); expect(loaded.ok && loaded.value.result?.summary.id).not.toBe(first.ok && first.value.result?.summary.id) })
    const second = await current.load()
    expect(second.ok && second.value.result?.summary.id).not.toBe(first.ok && first.value.result?.summary.id)
    expect(await persistence.currentCuttingResults.list()).toMatchObject({ ok: true, value: [{ id: project.id }] })
    const list = await persistence.savedPlanSummaries.listForProject(project.id)
    expect(list.ok && list.value).toHaveLength(1)
  })
  it('reports ambiguous legacy plans without exposing a saved-plan list or choosing a result', async () => {
    const fixture = await setup()
    const { plans, current, start, reopen } = fixture
    let { wrapper } = fixture
    const worker = await start()
    const request = worker.request
    if (request.type !== 'optimizeProject') throw new Error('Fixture')
    const selection = optimizeProject(request.input); if (!selection.ok) throw new Error('Fixture')
    await click(wrapper, 'Cancel optimization')
    const source = request.input.panels[0]; if (!source) throw new Error('Fixture')
    const { id, name, materialId, lengthMm, widthMm, thicknessMm, grainDirection } = source.product
    const input = { plan: selection.plan, parts: [...request.input.parts], settings: request.input.settings, sources: [{ product: panelSnapshotSchema.parse({ id, name, materialId, lengthMm, widthMm, thicknessMm, grainDirection }), quantity: source.quantity, materialName: 'Material', supplierName: 'Supplier' }], editedPanelIndices: [] }
    const metadata = { id: 'legacy-one', projectId: 'project-one', name: 'Legacy', createdAt: '2026-10-11T12:00:00.000Z' }
    await plans.save(metadata, input); await plans.save({ ...metadata, id: 'legacy-two' }, input)
    wrapper = await reopen(wrapper)
    await vi.waitFor(() => { expect(wrapper.text()).toContain('2 legacy saved plans were preserved') })
    expect(wrapper.find('[aria-label="Overall utilization"]').exists()).toBe(false)
    expect(wrapper.findAll('button').some(button => ['Save Plan', 'Open Plan', 'Validate Plan'].includes(button.text()))).toBe(false)
    expect(await current.load()).toMatchObject({ ok: true, value: { result: null, ambiguousLegacyCount: 2 } })
  })
  it('refuses corrupted stored geometry and restores valid historical context even if current inputs fail', async () => {
    const fixture = await setup()
    const { current, persistence, catalog, start, reopen } = fixture
    let { wrapper } = fixture
    const worker = await start(); worker.complete(); await persisted(current)
    const saved = await current.load()
    if (!saved.ok || !saved.value.result) throw new Error('Missing result')
    const body = saved.value.result.contents
    await persistence.savedPlanContents.update(body.id, { ...body, metrics: { ...body.metrics, placedCount: 900 } })
    wrapper = await reopen(wrapper)
    await vi.waitFor(() => { expect(wrapper.text()).toContain('failed independent validation') })
    expect(wrapper.find('[aria-label="Cutting plan canvas"]').exists()).toBe(false)
    await persistence.savedPlanContents.update(body.id, body)
    vi.spyOn(catalog.supplierProducts, 'list').mockResolvedValueOnce({ ok: false, error: { kind: 'storageFailure', message: 'Disk unavailable' } })
    wrapper = await reopen(wrapper)
    await vi.waitFor(() => { expect(wrapper.find('[aria-label="Cutting plan canvas"]').exists()).toBe(true) })
    expect(wrapper.text()).toContain('Could not access local storage')
  })
})
