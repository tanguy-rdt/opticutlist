<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue'
import type {StockItem} from '@/domain/model/stock-item'
import {
  STOCK_LABEL_PRESETS,
  stockLabelSettingsSchema,
  type StockLabelError,
  type StockLabelSettings
} from '@/application/export/stock-label-service'
import {useStockLabelService} from '@/ui/composables/use-stock-label-service'
import {downloadCuttingPlanPdf} from '@/ui/composables/use-pdf-export-service'
import {useToastStore} from '@/ui/stores/toast-store'
import {loadPdfPreview, type PdfPreviewDocument} from '@/ui/pdf/pdf-preview'
import {openPdfPrintView} from '@/ui/pdf/pdf-print-view'
import AppButton from '@/ui/components/common/AppButton.vue'
import AppDialog from '@/ui/components/common/AppDialog.vue'
import AppIcon from '@/ui/components/common/AppIcon.vue'
import FormField from '@/ui/components/common/FormField.vue'

const props = defineProps<{ item: StockItem }>()
const emit = defineEmits<{ close: [] }>()

const service = useStockLabelService()
const toast = useToastStore()
const sizeChoice = ref('40x30')
const widthMmInput = ref<string | number>('40')
const heightMmInput = ref<string | number>('30')
const copiesInput = ref<string | number>(Math.min(props.item.quantity, 100))
const generating = ref(false)
const rendering = ref(false)
const error = ref('')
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
let pdf: PdfPreviewDocument | undefined

function parseInput(value: string | number): number | undefined {
  if (typeof value === 'string' && !value.trim()) {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

const validation = computed(() => stockLabelSettingsSchema.safeParse({
  widthMm: parseInput(widthMmInput.value),
  heightMm: parseInput(heightMmInput.value),
  copies: parseInput(copiesInput.value),
}))

function validationMessage(field: 'widthMm' | 'heightMm' | 'copies'): string {
  const raw = field === 'widthMm' ? widthMmInput.value : field === 'heightMm' ? heightMmInput.value : copiesInput.value
  if (!String(raw).trim()) {
    return field === 'copies' ? 'Enter a whole number from 1 to 100.' : `Enter a ${field === 'widthMm' ? 'width' : 'height'} within the allowed range.`
  }
  if (validation.value.success) {
    return ''
  }
  return validation.value.error.issues.find(issue => issue.path[0] === field)?.message ?? ''
}

const widthError = computed(() => validationMessage('widthMm'))
const heightError = computed(() => validationMessage('heightMm'))
const copiesError = computed(() => validationMessage('copies'))
const settings = computed<StockLabelSettings | null>(() => validation.value.success ? validation.value.data : null)
const presetLabel = computed(() => STOCK_LABEL_PRESETS.find(preset => preset.id === sizeChoice.value)?.label ?? `${String(widthMmInput.value)} × ${String(heightMmInput.value)} mm`)

function messageFor(error: StockLabelError): string {
  switch (error.kind) {
    case 'invalidId':
      return 'The Stock item ID is invalid.'
    case 'invalidSettings':
      return 'Check the label size and copy count.'
    case 'notFound':
      return 'This Stock item no longer exists. Close this dialog and refresh Stock.'
    case 'missingMaterial':
      return 'The material for this Stock item could not be found.'
    case 'labelTooSmall':
      return 'The QR code and text do not fit legibly at the minimum module size. Choose a larger label.'
    case 'unsupportedCharacters':
      return 'The material name contains characters unsupported by the PDF font.'
    case 'storageFailure':
      return `Stock information could not be read. ${error.message}`
    case 'generationFailure':
      return error.message
    case 'cancelled':
      return ''
  }
}

function destroyPdf(): void {
  const current = pdf
  pdf = undefined
  if (current) {
    void current.destroy().catch(() => { /* obsolete preview */
    })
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
  if (!settings.value) {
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
    const result = await service.generate(props.item.id, settings.value, controller.signal)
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

function selectSize(choice: string): void {
  sizeChoice.value = choice
  const preset = STOCK_LABEL_PRESETS.find(option => option.id === choice)
  if (preset) {
    widthMmInput.value = String(preset.widthMm)
    heightMmInput.value = String(preset.heightMm)
  }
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
  clearGenerated()
  emit('close')
}

function download(): void {
  const documentBytes = bytes.value
  if (!documentBytes) {
    return
  }
  try {
    downloadCuttingPlanPdf(documentBytes, 'opticutlist-stock-label.pdf')
    toast.success('Label PDF downloaded.')
  } catch (cause) {
    toast.error('Label PDF could not be downloaded.', cause instanceof Error ? cause.message : undefined)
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
      frameTitle: 'Stock label PDF — use the PDF viewer Print control',
    })
    viewer.show(documentBytes)
    toast.success('Stock label PDF opened for printing.', 'Use the PDF viewer Print control and choose Actual size / 100%.')
  } catch (cause) {
    viewer?.close()
    toast.error('Stock label PDF could not be opened for printing.', cause instanceof Error ? cause.message : undefined)
  }
}

watch([sizeChoice, widthMmInput, heightMmInput, copiesInput], () => {
  void regenerate()
})

onMounted(() => {
  void regenerate()
})

onBeforeUnmount(clearGenerated)
</script>

<template>
  <AppDialog
    title="Print stock label"
    close-label="Close label settings"
    size="large"
    :busy="false"
    @close="close"
  >
    <div class="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,0.8fr)]">
      <section
        class="min-w-0 space-y-4"
        aria-label="Label preview"
      >
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p class="font-semibold">
              {{ presetLabel }}
            </p>
            <p class="text-sm text-muted">
              {{
                pageCount ? `${pageCount} page${pageCount === 1 ? '' : 's'} · one label per page` : 'Generating the PDF preview…'
              }}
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
              class="min-w-16 text-center text-sm tabular-nums"
              aria-live="polite"
            >{{ page }} / {{
              pageCount
            }}</span>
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
            :aria-label="`Actual PDF preview, page ${page} of ${pageCount}`"
          />
          <p
            v-else
            class="text-sm text-muted"
            role="status"
          >
            {{ generating ? 'Generating the actual label PDF…' : 'The PDF preview will appear here.' }}
          </p>
        </div>
        <p
          v-if="error"
          class="text-sm text-danger"
          role="alert"
        >
          {{ error }}
        </p>
        <p
          v-if="loopback"
          class="rounded-lg border border-warning-line bg-warning-surface p-3 text-sm text-ink"
          role="status"
        >
          This QR link points to a loopback address, which resolves back to the scanning device. A phone cannot open it;
          use a reachable server address explicitly configured for this deployment.
        </p>
        <p
          v-else-if="qrKind === 'browser'"
          class="text-sm text-muted"
          role="note"
        >
          Browser mode stores Stock only in this browser. The QR code contains item details and cannot open the Stock
          record on another device.
        </p>
        <p class="rounded-lg bg-subtle p-3 text-sm text-ink">
          Print at <strong>100% / Actual size</strong>, with the same {{ presetLabel }} paper size selected in the
          printer driver. Do not use Fit or Scale to page.
        </p>
      </section>

      <section
        class="min-w-0 space-y-4"
        aria-label="Label settings"
      >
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

        <FormField
          id="stock-label-copies"
          label="Number of copies"
          :error="copiesError"
          :hint="`Default: the StockItem quantity, capped at 100 (${Math.min(item.quantity, 100)}).`"
        >
          <template #default="{ controlAttrs }">
            <input
              v-bind="controlAttrs"
              v-model="copiesInput"
              class="field"
              type="number"
              min="1"
              max="100"
              step="1"
            >
          </template>
        </FormField>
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
        <AppIcon name="export" />
        Download PDF
      </AppButton>
      <AppButton
        variant="primary"
        :disabled="!bytes || generating || rendering || !settings"
        @click="print"
      >
        <AppIcon name="printer" />
        Print
      </AppButton>
    </div>
  </AppDialog>
</template>