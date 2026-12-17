<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import type { StockItem } from '@/domain/model/stock-item'
import {
  STOCK_LABEL_COPY_LIMIT,
  STOCK_LABEL_DOCUMENT_LIMIT,
  STOCK_LABEL_PRESETS,
  defaultStockLabelCopies,
  stockLabelCopiesSchema,
  stockLabelSettingsSchema,
  stockLabelSizeSchema,
  type StockLabelError,
  type StockLabelItemIssue,
  type StockLabelSettings,
} from '@/application/export/stock-label-service'
import { useStockLabelService } from '@/ui/composables/use-stock-label-service'
import { downloadCuttingPlanPdf } from '@/ui/composables/use-pdf-export-service'
import { useToastStore } from '@/ui/stores/toast-store'
import { loadPdfPreview, type PdfPreviewDocument } from '@/ui/pdf/pdf-preview'
import { openPdfPrintView } from '@/ui/pdf/pdf-print-view'
import AppButton from '@/ui/components/common/AppButton.vue'
import AppCheckbox from '@/ui/components/common/AppCheckbox.vue'
import AppDialog from '@/ui/components/common/AppDialog.vue'
import AppIcon from '@/ui/components/common/AppIcon.vue'
import FormField from '@/ui/components/common/FormField.vue'

interface StockLabelGroup {
  readonly id: string
  readonly name: string
  readonly items: readonly StockItem[]
}

const props = defineProps<{
  groups: readonly StockLabelGroup[]
  allGroups: readonly StockLabelGroup[]
  filtersActive: boolean
}>()
const emit = defineEmits<{ close: [] }>()

const service = useStockLabelService()
const toast = useToastStore()
const sizeChoice = ref('40x30')
const widthMmInput = ref<string | number>('40')
const heightMmInput = ref<string | number>('30')
const showAllStock = ref(false)
const checkedById = reactive<Record<string, boolean>>({})
const copiesById = reactive<Record<string, string>>({})
const generating = ref(false)
const rendering = ref(false)
const error = ref('')
const itemIssues = ref<readonly StockLabelItemIssue[]>([])
const bytes = shallowRef<Uint8Array<ArrayBuffer> | null>(null)
const page = ref(1)
const pageCount = ref(0)
const preview = ref<HTMLCanvasElement | null>(null)
const previewContainer = ref<HTMLElement | null>(null)
const qrKind = ref<'browser' | 'server' | null>(null)
const loopback = ref(false)
let generation = 0
let renderGeneration = 0
let generationController: AbortController | undefined
let renderController: AbortController | undefined
let debounceTimer: ReturnType<typeof setTimeout> | undefined
let pdf: PdfPreviewDocument | undefined

function allStockItems(): StockItem[] {
  const items = new Map<string, StockItem>()
  for (const group of props.allGroups) {
    for (const item of group.items) {
      items.set(item.id, item)
    }
  }
  for (const group of props.groups) {
    for (const item of group.items) {
      items.set(item.id, item)
    }
  }
  return [...items.values()]
}

for (const item of allStockItems()) {
  checkedById[item.id] = props.groups.some(group => group.items.some(groupItem => groupItem.id === item.id))
  copiesById[item.id] = String(defaultStockLabelCopies(item.quantity))
}

const displayedGroups = computed(() => showAllStock.value ? props.allGroups : props.groups)
const selectedRequests = computed(() => displayedGroups.value.flatMap(group => group.items
  .filter(item => checkedById[item.id])
  .map(item => ({ stockItemId: item.id, copies: Number(copiesById[item.id] ?? '') }))))
const selectedItemCount = computed(() => selectedRequests.value.length)
const totalLabels = computed(() => selectedRequests.value.reduce((sum, entry) => {
  return Number.isInteger(entry.copies) && entry.copies >= 1 && entry.copies <= STOCK_LABEL_COPY_LIMIT ? sum + entry.copies : sum
}, 0))
const overDocumentLimit = computed(() => totalLabels.value > STOCK_LABEL_DOCUMENT_LIMIT)
const copiesErrorById = computed(() => Object.fromEntries(selectedRequests.value.flatMap(entry => {
  const parsed = stockLabelCopiesSchema.safeParse(entry.copies)
  return parsed.success ? [] : [[entry.stockItemId, 'Enter a whole number from 1 to 100.']]
})) as Record<string, string>)
const sizeValidation = computed(() => stockLabelSizeSchema.safeParse({
  widthMm: parseInput(widthMmInput.value),
  heightMm: parseInput(heightMmInput.value),
}))
const widthError = computed(() => sizeError('widthMm'))
const heightError = computed(() => sizeError('heightMm'))
const sizeLabel = computed(() => STOCK_LABEL_PRESETS.find(preset => preset.id === sizeChoice.value)?.label ?? `${String(widthMmInput.value)} × ${String(heightMmInput.value)} mm`)
const settings = computed<StockLabelSettings | null>(() => {
  if (!selectedRequests.value.length || overDocumentLimit.value) {
    return null
  }
  const result = stockLabelSettingsSchema.safeParse({
    widthMm: parseInput(widthMmInput.value),
    heightMm: parseInput(heightMmInput.value),
    items: selectedRequests.value,
  })
  return result.success ? result.data : null
})
const settingsError = computed(() => {
  if (overDocumentLimit.value) {
    return `The selection contains ${String(totalLabels.value)} labels. A PDF can contain no more than ${String(STOCK_LABEL_DOCUMENT_LIMIT)}; reduce copies or clear some items.`
  }
  if (!selectedItemCount.value) {
    return 'Select at least one Stock item to generate labels.'
  }
  if (Object.keys(copiesErrorById.value).length) {
    return 'Correct the selected item copy counts before generating the PDF.'
  }
  return ''
})
const itemIssueDetails = computed(() => itemIssues.value.map(issue => {
  const item = allStockItems().find(stockItem => stockItem.id === issue.stockItemId)
  const group = [...props.allGroups, ...props.groups].find(candidate => candidate.items.some(stockItem => stockItem.id === issue.stockItemId))
  const reference = item
    ? `${group?.name ?? 'Unknown material'} · ${dimensionsFor(item)}`
    : `StockItem ${issue.stockItemId}`
  const explanation = issue.kind === 'notFound'
    ? 'no longer exists'
    : issue.kind === 'missingMaterial'
      ? 'has a missing material'
      : issue.kind === 'labelTooSmall'
        ? 'does not fit this label size; try a wider label'
        : 'contains characters unsupported by the PDF font'
  return `${reference}: ${explanation}.`
}))

function parseInput(value: string | number): number | undefined {
  if (typeof value === 'string' && !value.trim()) {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

function sizeError(field: 'widthMm' | 'heightMm'): string {
  const raw = field === 'widthMm' ? widthMmInput.value : heightMmInput.value
  if (!String(raw).trim()) {
    return `Enter a ${field === 'widthMm' ? 'width' : 'height'} within the allowed range.`
  }
  if (sizeValidation.value.success) {
    return ''
  }
  return sizeValidation.value.error.issues.find(issue => issue.path[0] === field)?.message ?? ''
}

function dimensionsFor(item: StockItem): string {
  return `${String(item.lengthMm)} × ${String(item.widthMm)} × ${String(item.thicknessMm)} mm`
}

function messageFor(resultError: StockLabelError): string {
  switch (resultError.kind) {
    case 'invalidId':
      return 'A selected Stock item has an invalid ID.'
    case 'invalidSettings':
      return 'Check the label size and selected copy counts.'
    case 'tooManyLabels':
      return `The selection contains ${String(resultError.total)} labels. A PDF can contain no more than ${String(resultError.limit)}; reduce copies or clear some items.`
    case 'itemIssues':
      itemIssues.value = resultError.issues
      return 'Some selected items could not be labeled. Uncheck them or try a wider label size.'
    case 'storageFailure':
      return `Stock information could not be read. ${resultError.message}`
    case 'generationFailure':
      return resultError.message
    case 'cancelled':
      return ''
  }
}

function destroyPdf(): void {
  const current = pdf
  pdf = undefined
  if (current) {
    void current.destroy().catch(() => { /* obsolete preview */ })
  }
}

function clearGenerated(): void {
  generation++
  generationController?.abort()
  generationController = undefined
  renderGeneration++
  renderController?.abort()
  renderController = undefined
  destroyPdf()
  bytes.value = null
  page.value = 1
  pageCount.value = 0
  qrKind.value = null
  loopback.value = false
  generating.value = false
  rendering.value = false
  if (preview.value) {
    preview.value.width = 0
    preview.value.height = 0
  }
}

async function renderPage(): Promise<void> {
  const currentPdf = pdf
  const canvas = preview.value
  if (!currentPdf || !canvas) {
    return
  }
  renderController?.abort()
  const controller = new AbortController()
  renderController = controller
  const current = ++renderGeneration
  rendering.value = true
  error.value = ''
  try {
    const width = previewContainer.value?.clientWidth || 640
    await currentPdf.render(page.value, canvas, width, 1, controller.signal)
  } catch (cause) {
    if (!controller.signal.aborted && current === renderGeneration) {
      error.value = cause instanceof Error ? `PDF preview could not be rendered. ${cause.message}` : 'PDF preview could not be rendered.'
    }
  } finally {
    if (current === renderGeneration) {
      rendering.value = false
    }
  }
}

async function regenerate(): Promise<void> {
  clearGenerated()
  error.value = ''
  itemIssues.value = []
  const request = settings.value
  if (!request) {
    error.value = settingsError.value || 'Check the label settings.'
    return
  }
  if (!service) {
    error.value = 'Label generation is unavailable.'
    return
  }

  const current = generation
  const controller = new AbortController()
  generationController = controller
  generating.value = true
  try {
    const result = await service.generate(request, controller.signal)
    if (current !== generation || controller.signal.aborted) {
      return
    }
    if (!result.ok) {
      if (result.error.kind !== 'cancelled') {
        error.value = messageFor(result.error)
      }
      return
    }

    bytes.value = result.bytes
    pageCount.value = result.pageCount
    qrKind.value = result.qr.kind
    loopback.value = result.qr.loopback
    const loaded = await loadPdfPreview(result.bytes, controller.signal)
    if (current !== generation) {
      await loaded.destroy()
      return
    }
    pdf = loaded
    await nextTick()
    await renderPage()
  } catch (cause) {
    if (current === generation && !controller.signal.aborted) {
      error.value = cause instanceof Error ? `Label preview could not be prepared. ${cause.message}` : 'Label preview could not be prepared.'
    }
  } finally {
    if (current === generation) {
      generating.value = false
    }
  }
}

function scheduleRegenerate(): void {
  if (debounceTimer !== undefined) {
    clearTimeout(debounceTimer)
    debounceTimer = undefined
  }
  clearGenerated()
  error.value = ''
  itemIssues.value = []
  if (!settings.value) {
    error.value = settingsError.value || 'Check the label settings.'
    return
  }
  if (!service) {
    error.value = 'Label generation is unavailable.'
    return
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined
    void regenerate()
  }, 300)
}

function selectSize(choice: string): void {
  sizeChoice.value = choice
  const preset = STOCK_LABEL_PRESETS.find(option => option.id === choice)
  if (preset) {
    widthMmInput.value = String(preset.widthMm)
    heightMmInput.value = String(preset.heightMm)
  }
}

function setItemSelected(id: string, selected: boolean): void {
  checkedById[id] = selected
}

function groupSelectedCount(group: StockLabelGroup): number {
  return group.items.filter(item => checkedById[item.id]).length
}

function setGroupSelected(group: StockLabelGroup, selected: boolean): void {
  for (const item of group.items) {
    checkedById[item.id] = selected
  }
}

function selectAll(): void {
  for (const group of displayedGroups.value) {
    setGroupSelected(group, true)
  }
}

function clearSelection(): void {
  for (const item of allStockItems()) {
    checkedById[item.id] = false
  }
}

function showAll(): void {
  showAllStock.value = true
}

function updateCopies(id: string, value: string | number): void {
  copiesById[id] = String(value)
}

function previousPage(): void {
  if (page.value > 1) {
    page.value--
    void renderPage()
  }
}

function nextPage(): void {
  if (page.value < pageCount.value) {
    page.value++
    void renderPage()
  }
}

function close(): void {
  if (debounceTimer !== undefined) {
    clearTimeout(debounceTimer)
    debounceTimer = undefined
  }
  clearGenerated()
  emit('close')
}

function download(): void {
  const documentBytes = bytes.value
  if (!documentBytes) {
    return
  }
  try {
    downloadCuttingPlanPdf(documentBytes, 'opticutlist-stock-labels.pdf')
    toast.success('Stock labels PDF downloaded.')
  } catch (cause) {
    toast.error('Stock labels PDF could not be downloaded.', cause instanceof Error ? cause.message : undefined)
  }
}

function print(): void {
  const documentBytes = bytes.value
  if (!documentBytes) {
    return
  }
  let viewer: ReturnType<typeof openPdfPrintView> | undefined
  try {
    viewer = openPdfPrintView({
      title: 'Print stock labels',
      frameTitle: 'Stock labels PDF — use the PDF viewer Print control',
    })
    viewer.show(documentBytes)
    toast.success('Stock labels PDF opened for printing.', 'Use the PDF viewer Print control and choose Actual size / 100%.')
  } catch (cause) {
    viewer?.close()
    toast.error('Stock labels PDF could not be opened for printing.', cause instanceof Error ? cause.message : undefined)
  }
}

watch([sizeChoice, widthMmInput, heightMmInput, checkedById, copiesById], scheduleRegenerate, { deep: true })

onMounted(scheduleRegenerate)

onBeforeUnmount(() => {
  if (debounceTimer !== undefined) {
    clearTimeout(debounceTimer)
  }
  clearGenerated()
})
</script>

<template>
  <AppDialog
    title="Print stock labels"
    close-label="Close label settings"
    size="large"
    :busy="false"
    @close="close"
  >
    <div class="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(18rem,0.85fr)]">
      <section
        class="min-w-0 space-y-4"
        aria-label="Label preview"
      >
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p class="font-semibold">
              {{ sizeLabel }}
            </p>
            <p class="text-sm text-muted">
              {{ pageCount ? `${selectedItemCount} items, ${pageCount} labels` : `${selectedItemCount} items, ${totalLabels} labels` }}
            </p>
          </div>
          <div
            v-if="pageCount > 1"
            class="flex items-center gap-2"
          >
            <AppButton
              size="small"
              variant="ghost"
              label="Previous label page"
              :disabled="page <= 1 || rendering"
              @click="previousPage"
            >
              <AppIcon
                name="chevron"
                class="rotate-180"
              />
            </AppButton>
            <span
              class="min-w-24 text-center text-sm tabular-nums"
              aria-live="polite"
            >Label {{ page }} of {{ pageCount }}</span>
            <AppButton
              size="small"
              variant="ghost"
              label="Next label page"
              :disabled="page >= pageCount || rendering"
              @click="nextPage"
            >
              <AppIcon name="chevron" />
            </AppButton>
          </div>
        </div>
        <div
          ref="previewContainer"
          class="flex min-h-64 items-center justify-center overflow-auto rounded-lg border border-line bg-canvas p-4"
        >
          <canvas
            v-if="bytes"
            ref="preview"
            role="img"
            :aria-label="`Actual PDF preview, label ${page} of ${pageCount}`"
          />
          <p
            v-else
            class="text-sm text-muted"
            role="status"
          >
            {{ generating ? 'Generating the actual labels PDF…' : 'The PDF preview will appear here.' }}
          </p>
        </div>
        <p
          v-if="error"
          class="text-sm text-danger"
          role="alert"
        >
          {{ error }}
        </p>
        <ul
          v-if="itemIssueDetails.length"
          class="space-y-1 text-sm text-danger"
          aria-label="Items with label errors"
        >
          <li
            v-for="(detail, index) in itemIssueDetails"
            :key="`${itemIssues[index]?.stockItemId}-${itemIssues[index]?.kind}`"
          >
            {{ detail }}
          </li>
        </ul>
        <p
          v-if="loopback"
          class="rounded-lg border border-warning-line bg-warning-surface p-3 text-sm text-ink"
          role="status"
        >
          This QR link points to a loopback address, which resolves back to the scanning device. A phone cannot open it; use a reachable server address explicitly configured for this deployment.
        </p>
        <p
          v-else-if="qrKind === 'browser'"
          class="text-sm text-muted"
          role="note"
        >
          Browser mode stores Stock only in this browser. The QR code contains only the StockItem ID and cannot open the Stock record on another device.
        </p>
        <p class="rounded-lg bg-subtle p-3 text-sm text-ink">
          Print at <strong>100% / Actual size</strong>, with the same {{ sizeLabel }} paper size selected in the printer driver. Do not use Fit or Scale to page.
        </p>
      </section>

      <section
        class="min-w-0 space-y-4"
        aria-label="Label settings"
      >
        <div class="flex flex-wrap items-center gap-2">
          <AppButton
            size="small"
            variant="secondary"
            :disabled="!displayedGroups.some(group => group.items.length)"
            @click="selectAll"
          >
            Select all
          </AppButton>
          <AppButton
            size="small"
            variant="ghost"
            :disabled="!selectedItemCount"
            @click="clearSelection"
          >
            Clear selection
          </AppButton>
        </div>
        <p
          v-if="filtersActive && !showAllStock"
          class="rounded-lg bg-subtle p-3 text-sm text-ink"
          role="status"
        >
          Only stock matching the current material, search, type and grain filters is listed.
          <AppButton
            class="ml-1 inline-flex"
            size="small"
            variant="ghost"
            @click="showAll"
          >
            Show all stock
          </AppButton>
        </p>
        <p
          v-else-if="filtersActive && showAllStock"
          class="text-sm text-muted"
          role="status"
        >
          Showing all stock; only the originally filtered items were selected.
        </p>

        <div
          class="max-h-72 space-y-3 overflow-y-auto pr-1"
          aria-label="Stock items for labels"
        >
          <section
            v-for="group in displayedGroups"
            :key="group.id"
            class="rounded-lg border border-line p-3"
          >
            <header class="mb-2 flex items-center justify-between gap-3">
              <h3 class="min-w-0 truncate text-sm font-semibold">
                {{ group.name }}
              </h3>
              <AppCheckbox
                :id="`stock-label-group-${group.id}`"
                :model-value="groupSelectedCount(group) === group.items.length && group.items.length > 0"
                :label="`Select all ${group.name} stock items`"
                :indeterminate="groupSelectedCount(group) > 0 && groupSelectedCount(group) < group.items.length"
                hide-label
                @update:model-value="setGroupSelected(group, $event)"
              />
            </header>
            <ul class="space-y-3">
              <li
                v-for="(item, index) in group.items"
                :key="item.id"
                class="grid grid-cols-[auto_minmax(0,1fr)_5rem] items-start gap-2 border-t border-line pt-3"
              >
                <AppCheckbox
                  :id="`stock-label-item-${group.id}-${index}`"
                  :model-value="checkedById[item.id] ?? false"
                  :label="`Select ${group.name} ${dimensionsFor(item)} ${item.kind === 'offcut' ? 'offcut' : 'full panel'}`"
                  hide-label
                  @update:model-value="setItemSelected(item.id, $event)"
                />
                <div class="min-w-0">
                  <p class="text-sm font-medium">
                    {{ dimensionsFor(item) }}
                  </p>
                  <p class="text-xs text-muted">
                    {{ item.kind === 'offcut' ? 'Offcut' : 'Full panel' }}<span v-if="item.grainDirection !== 'none'"> · Grain: {{ item.grainDirection === 'length' ? 'Length' : 'Width' }}</span>
                  </p>
                  <p
                    v-if="item.quantity > STOCK_LABEL_COPY_LIMIT"
                    class="mt-1 text-xs text-warning"
                  >
                    Quantity capped at {{ STOCK_LABEL_COPY_LIMIT }} labels.
                  </p>
                </div>
                <label
                  class="grid gap-1 text-xs font-medium text-muted"
                  :for="`stock-label-copies-${group.id}-${index}`"
                >
                  Copies
                  <input
                    :id="`stock-label-copies-${group.id}-${index}`"
                    :value="copiesById[item.id]"
                    class="field min-w-0 px-2 py-1 text-sm tabular-nums"
                    type="number"
                    min="1"
                    :max="STOCK_LABEL_COPY_LIMIT"
                    step="1"
                    :aria-invalid="Boolean(copiesErrorById[item.id])"
                    :aria-describedby="copiesErrorById[item.id] ? `stock-label-copies-error-${group.id}-${index}` : undefined"
                    @input="updateCopies(item.id, ($event.target as HTMLInputElement).value)"
                  >
                  <span
                    v-if="copiesErrorById[item.id]"
                    :id="`stock-label-copies-error-${group.id}-${index}`"
                    class="text-danger"
                  >{{ copiesErrorById[item.id] }}</span>
                </label>
              </li>
            </ul>
          </section>
          <p
            v-if="!displayedGroups.length"
            class="rounded-lg border border-line p-4 text-sm text-muted"
          >
            No stock items match the current filters. Show all stock to choose labels.
          </p>
        </div>

        <p
          class="text-sm font-semibold"
          aria-live="polite"
        >
          {{ selectedItemCount }} {{ selectedItemCount === 1 ? 'item' : 'items' }}, {{ totalLabels }} {{ totalLabels === 1 ? 'label' : 'labels' }}
        </p>
        <p
          v-if="overDocumentLimit"
          class="text-sm text-danger"
          role="alert"
        >
          {{ settingsError }}
        </p>
        <p
          v-else-if="selectedItemCount === 0"
          class="text-sm text-muted"
          role="status"
        >
          Select one or more items to generate a document.
        </p>
        <fieldset class="grid gap-2">
          <legend class="mb-1 text-sm font-semibold">
            Label size
          </legend>
          <div class="grid grid-cols-2 gap-2">
            <AppButton
              v-for="preset in STOCK_LABEL_PRESETS"
              :key="preset.id"
              class="w-full justify-center"
              :variant="sizeChoice === preset.id ? 'primary' : 'secondary'"
              :aria-pressed="sizeChoice === preset.id"
              @click="selectSize(preset.id)"
            >
              {{ preset.label }}
            </AppButton>
            <AppButton
              class="w-full justify-center"
              :variant="sizeChoice === 'custom' ? 'primary' : 'secondary'"
              :aria-pressed="sizeChoice === 'custom'"
              @click="selectSize('custom')"
            >
              Custom
            </AppButton>
          </div>
        </fieldset>

        <div
          v-if="sizeChoice === 'custom'"
          class="grid grid-cols-2 gap-3"
        >
          <FormField
            id="stock-label-width"
            label="Width (mm)"
            :error="widthError"
            hint="20–50 mm"
          >
            <template #default="{ controlAttrs }">
              <input
                v-bind="controlAttrs"
                v-model="widthMmInput"
                class="field"
                type="number"
                min="20"
                max="50"
                step="0.1"
              >
            </template>
          </FormField>
          <FormField
            id="stock-label-height"
            label="Height (mm)"
            :error="heightError"
            hint="20–80 mm"
          >
            <template #default="{ controlAttrs }">
              <input
                v-bind="controlAttrs"
                v-model="heightMmInput"
                class="field"
                type="number"
                min="20"
                max="80"
                step="0.1"
              >
            </template>
          </FormField>
        </div>
        <p
          v-if="selectedItemCount && settingsError && !overDocumentLimit && !settings"
          class="text-sm text-danger"
          role="alert"
        >
          {{ settingsError || widthError || heightError }}
        </p>
      </section>
    </div>

    <div class="dialog-actions mt-6">
      <AppButton
        variant="ghost"
        @click="close"
      >
        Cancel
      </AppButton>
      <AppButton
        variant="secondary"
        :disabled="!bytes || generating || rendering || !settings"
        @click="download"
      >
        <AppIcon name="export" />Download PDF
      </AppButton>
      <AppButton
        variant="primary"
        :disabled="!bytes || generating || rendering || !settings"
        @click="print"
      >
        <AppIcon name="printer" />Print
      </AppButton>
    </div>
  </AppDialog>
</template>
