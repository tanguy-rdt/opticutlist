<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import AppButton from './AppButton.vue'

const props = defineProps<{
  id: string
  label: string
  menuLabel?: string
  size: 'small' | 'default'
  variant: 'primary' | 'secondary' | 'ghost' | 'destructive'
  icon: 'horizontal' | 'vertical'
  disabled?: boolean
}>()

const open = ref(false)
const root = ref<HTMLElement | null>(null)
const trigger = ref<{ focus(): void } | null>(null)
const menu = ref<HTMLElement | null>(null)

function close(restoreFocus = false): void {
  open.value = false
  if (restoreFocus) {
    trigger.value?.focus()
  }
}

async function show(): Promise<void> {
  if (props.disabled) {
    return
  }
  open.value = true
  await nextTick()
  menu.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
}

async function toggle(): Promise<void> {
  if (open.value) {
    close()
  } else {
    await show()
  }
}

function keyboard(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close(true)
    return
  }
  const items = [...(menu.value?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])]
  if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    return
  }
  event.preventDefault()
  const index = items.findIndex(item => item === document.activeElement)
  const position = event.key === 'Home'
    ? 0
    : event.key === 'End'
      ? items.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
  items[position]?.focus()
}

function focusOut(event: FocusEvent): void {
  if (!(event.relatedTarget instanceof Node) || !root.value?.contains(event.relatedTarget)) {
    close()
  }
}

function outside(event: PointerEvent): void {
  if (event.target instanceof Node && !root.value?.contains(event.target)) {
    close()
  }
}

function outsideFocus(event: FocusEvent): void {
  if (event.target instanceof Node && !root.value?.contains(event.target)) {
    close()
  }
}

watch(open, value => {
  if (value) {
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outsideFocus)
  } else {
    document.removeEventListener('pointerdown', outside)
    document.removeEventListener('focusin', outsideFocus)
  }
})
watch(() => props.disabled, value => {
  if (value) {
    close()
  }
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', outside)
  document.removeEventListener('focusin', outsideFocus)
})

defineExpose({ focus: () => trigger.value?.focus() })
</script>

<template>
  <div
    ref="root"
    class="relative z-10 shrink-0"
    @focusout="focusOut"
  >
    <AppButton
      ref="trigger"
      type="button"
      :variant="variant"
      :size="size"
      icon-only
      :label="label"
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-controls="id"
      :disabled="disabled"
      @click="toggle"
      @keydown.down.prevent="show"
      @keydown.up.prevent="show"
      @keydown.esc.stop.prevent="close(true)"
    >
      <svg
        viewBox="0 0 24 24"
        class="size-4"
        fill="currentColor"
        aria-hidden="true"
      >
        <template v-if="icon === 'vertical'"><circle
          cx="12"
          cy="5"
          r="1.5"
        /><circle
          cx="12"
          cy="12"
          r="1.5"
        /><circle
          cx="12"
          cy="19"
          r="1.5"
        /></template><template v-else><circle
          cx="5"
          cy="12"
          r="1.5"
        /><circle
          cx="12"
          cy="12"
          r="1.5"
        /><circle
          cx="19"
          cy="12"
          r="1.5"
        /></template>
      </svg>
    </AppButton>
    <div
      v-if="open"
      :id="id"
      ref="menu"
      role="menu"
      :aria-label="menuLabel ?? label"
      class="action-menu absolute right-0 top-full z-20 mt-1 w-56 space-y-1"
      @keydown="keyboard"
    >
      <slot :close="close" />
    </div>
  </div>
</template>