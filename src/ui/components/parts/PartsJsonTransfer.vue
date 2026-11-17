<script setup lang="ts">
import AppButton from '@/ui/components/common/AppButton.vue'
import AppIcon from '@/ui/components/common/AppIcon.vue'
import { useToastStore } from '@/ui/stores/toast-store'
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { RouterLink } from 'vue-router'
import { materialIdSchema, type MaterialId } from '@/domain/model/ids'
import type { PartsImportPreview } from '@/application/projects/parts-transfer-service'
import { useProjectId } from '@/ui/composables/use-project-service'
import { usePartsTransferService } from '@/ui/composables/use-parts-transfer-service'
import AppDialog from '@/ui/components/common/AppDialog.vue'
import MaterialSelector from '@/ui/components/materials/MaterialSelector.vue'
import { persistenceErrorMessage } from '@/ui/utils/persistence-error-message'
import type { PersistenceError } from '@/application/persistence/repositories'
const props = defineProps<{ disabled: boolean }>()
const emit = defineEmits<{ imported: [] }>()
const projectId = useProjectId()
const service = usePartsTransferService()
const open = ref(false)
const busy = ref(false)
const error = ref('')
const toasts = useToastStore()
const preview = shallowRef<PartsImportPreview | null>(null)
const materialIds = ref<readonly (MaterialId | null)[]>([])
const options = computed(() => preview.value?.materials.map(material => ({ value: material.id, name: material.name, group: material.category, presetId: material.libraryPresetId })) ?? [])
const allPartsMaterialId = ref<MaterialId | null>(null)
const allPartsMaterial = computed(() => options.value.find(material => material.value === allPartsMaterialId.value))
const unassignedCount = computed(() => materialIds.value.filter(id => id === null).length)
const appliedMaterialId = ref<MaterialId | null>(null)
let generation = 0
onBeforeUnmount(() => {
  generation++
})

function message(failure: PersistenceError): string {
  return failure.kind === 'invalidRecord' ? failure.issues.map(issue => `${issue.path.join('.') || 'File'}: ${issue.message}`).join('; ') : persistenceErrorMessage(failure, 'Part')
}

function start(): void {
  open.value = true;
  preview.value = null;
  error.value = '';
  materialIds.value = []
  allPartsMaterialId.value = null
  appliedMaterialId.value = null
}

function close(): void {
  if (!busy.value) {
    generation++;
    open.value = false
  }
}

async function select(event: Event): Promise<void> {
  if (!service || busy.value || !(event.target instanceof HTMLInputElement)) {
    return
  }
  const file = event.target.files?.[0]
  if (!file) {
    return
  }
  const current = ++generation
  busy.value = true;
  error.value = '';
  preview.value = null
  allPartsMaterialId.value = null
  appliedMaterialId.value = null
  try {
    const result = await service.preview(projectId, await file.text())
    if (current !== generation) {
      return
    }
    if (result.ok) {
      preview.value = result.value;
      materialIds.value = result.value.materialIds
    } else {
      error.value = message(result.error)
    }
  } catch {
    if (current === generation) {
      error.value = 'Could not read the selected JSON file.'
    }
  }
  finally {
    if (current === generation) {
      busy.value = false
    }
  }
}

function choose(index: number, value: string): void {
  const parsed = materialIdSchema.safeParse(value)
  materialIds.value = materialIds.value.map((id, position) => position === index ? parsed.success ? parsed.data : null : id)
  appliedMaterialId.value = null
}

function chooseAllPartsMaterial(value: string): void {
  const parsed = materialIdSchema.safeParse(value)
  allPartsMaterialId.value = parsed.success ? parsed.data : null
  appliedMaterialId.value = null
}

function applyToAllParts(): void {
  const materialId = allPartsMaterialId.value
  if (!preview.value || !materialId || !options.value.some(material => material.value === materialId) || busy.value || props.disabled) {
    return
  }
  materialIds.value = preview.value.file.parts.map(() => materialId)
  appliedMaterialId.value = materialId
}

async function confirm(): Promise<void> {
  if (!service || !preview.value || busy.value || props.disabled) {
    return
  }
  const current = ++generation
  busy.value = true;
  error.value = ''
  const result = await service.import(projectId, preview.value.file, materialIds.value, true)
  if (current !== generation) {
    return
  }
  busy.value = false
  if (!result.ok) {
    error.value = message(result.error);
    return
  }
  close();
  toasts.success('Parts imported', `${String(result.value)} ${result.value === 1 ? 'part' : 'parts'} added`);
  emit('imported')
}
</script>
<template>
  <div class="flex flex-wrap items-center gap-2">
    <slot
      name="import"
      :start="start"
      :disabled="disabled || busy || !service"
    >
      <AppButton
        type="button"
        variant="secondary"
        :disabled="disabled || busy || !service"
        @click="start"
      >
        Import JSON
      </AppButton>
    </slot>
    <span
      v-if="error && !open"
      role="alert"
      class="text-sm text-danger"
    >{{ error }}</span>
    <AppDialog
      v-if="open"
      title="Import Parts JSON"
      :busy="busy"
      @close="close"
    >
      <form
        class="space-y-4"
        @submit.prevent="confirm"
      >
        <label
          class="block text-sm font-medium"
          for="parts-json-file"
        >Parts file (.oclparts.json or .json)</label>
        <input
          id="parts-json-file"
          type="file"
          accept=".oclparts.json,.json,application/json"
          class="field"
          :disabled="busy"
          @change="select"
        >
        <p
          v-if="busy"
          role="status"
          class="text-sm text-muted"
        >
          Processing Parts JSON…
        </p>
        <p
          v-if="error"
          role="alert"
          class="text-sm text-danger"
        >
          {{ error }}
        </p>
        <section
          v-if="preview"
          class="space-y-3"
          aria-label="Parts import preview"
        >
          <p class="text-sm">
            <span class="font-semibold">{{ preview.file.parts.length }} parts will be added</span>
            <span class="text-muted"> · Existing parts stay unchanged</span>
          </p>
          <p class="text-sm text-muted">
            Defaults: no grain, rotation allowed. Assign a project material to every part.
          </p>
          <p
            v-if="preview.file.parts.length && !options.length"
            class="text-sm text-muted"
          >
            Select eligible materials or panels in <RouterLink
              :to="`/projects/${projectId}/materials`"
              class="text-accent underline"
            >
              Materials
            </RouterLink> before importing.
          </p>
          <div
            v-if="preview.file.parts.length && options.length"
            class="rounded-xl border border-line bg-quiet-surface p-3"
          >
            <div class="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <label
                for="import-all-parts-material"
                class="text-sm font-semibold"
              >Material for all parts</label>
              <div class="flex items-center gap-2">
                <span class="rounded-full bg-surface px-2.5 py-1 text-xs font-medium text-muted">
                  {{ preview.file.parts.length }} {{ preview.file.parts.length === 1 ? 'part' : 'parts' }}
                </span>
                <span
                  v-if="unassignedCount"
                  class="text-xs text-muted"
                >{{ unassignedCount }} unassigned</span>
              </div>
            </div>
            <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
              <MaterialSelector
                id="import-all-parts-material"
                class="field-small flex-1"
                :model-value="allPartsMaterialId ?? ''"
                :options="options"
                :disabled="busy || disabled || !options.length"
                :allow-custom-creation="false"
                @update:model-value="chooseAllPartsMaterial"
              />
              <AppButton
                type="button"
                variant="secondary"
                size="small"
                :disabled="busy || disabled || !allPartsMaterial || !preview.file.parts.length"
                @click="applyToAllParts"
              >
                <AppIcon
                  name="check"
                  class="size-4"
                />
                Apply to all
              </AppButton>
            </div>
            <p
              v-if="appliedMaterialId"
              role="status"
              aria-live="polite"
              class="mt-2 flex items-center gap-1.5 text-xs font-medium text-accent"
            >
              <AppIcon
                name="check"
                class="size-3.5"
                aria-hidden="true"
              />
              Applied to {{ preview.file.parts.length }} {{ preview.file.parts.length === 1 ? 'part' : 'parts' }}
            </p>
          </div>
          <ul class="max-h-[45vh] overflow-y-auto rounded-xl border border-line">
            <li
              v-for="(part, index) in preview.file.parts"
              :key="index"
              class="grid min-w-0 items-center gap-x-4 gap-y-2 border-b border-line px-3 py-2 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_15rem]"
            >
              <div class="min-w-0">
                <p class="truncate text-sm font-medium">
                  {{ part.name }}
                </p>
                <p class="mt-0.5 truncate text-xs tabular-nums text-muted">
                  {{ part.length }} × {{ part.width }} × {{ part.thickness }} mm · Qty {{ part.quantity }} · Grain: {{ part.grainDirection }} · Rotation: {{ part.rotation }}
                </p>
                <p class="truncate text-xs text-muted">
                  File: {{ part.material ?? 'Material not supplied' }}
                </p>
              </div>
              <div class="min-w-0">
                <label
                  :for="`import-part-material-${index}`"
                  class="sr-only"
                >Project material for {{ part.name }}</label>
                <MaterialSelector
                  :id="`import-part-material-${index}`"
                  class="field-small"
                  :model-value="materialIds[index] ?? ''"
                  :options="options"
                  :disabled="busy || !options.length"
                  :allow-custom-creation="false"
                  @update:model-value="choose(index, $event)"
                />
              </div>
            </li>
          </ul>
        </section>
        <div class="dialog-actions">
          <AppButton
            type="button"
            variant="secondary"
            :disabled="busy"
            @click="close"
          >
            Cancel
          </AppButton>
          <AppButton
            type="submit"
            variant="primary"
            :disabled="busy || disabled || !preview || materialIds.some(id => id === null)"
          >
            Import parts
          </AppButton>
        </div>
      </form>
    </AppDialog>
  </div>
</template>
