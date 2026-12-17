<script setup lang="ts">
import AppActionMenu from '@/ui/components/common/AppActionMenu.vue'
import { RouterLink } from 'vue-router'
import type { CuttingProject } from '@/domain/model/cutting-project'
import { useProjectNavigation } from '@/ui/state/project-navigation'
import ProjectExport from './ProjectExport.vue'
defineProps<{ project: CuttingProject; disabled: boolean }>()
const emit = defineEmits<{ edit: [project: CuttingProject]; delete: [project: CuttingProject] }>()
const navigation = useProjectNavigation()
</script>
<template>
  <li class="relative flex items-center gap-3 rounded-lg px-4 py-5 transition-colors hover:bg-hover sm:gap-5 sm:px-5 motion-reduce:transition-none">
    <RouterLink
      :to="navigation?.tabs.get(project.id) ?? { name: 'project-materials', params: { projectId: project.id } }"
      :aria-label="`Open project ${project.name}`"
      class="min-w-0 flex-1 after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-accent"
    >
      <h2 class="text-lg font-semibold leading-snug [overflow-wrap:anywhere]">
        {{ project.name }}
      </h2>
      <p
        v-if="project.description"
        class="mt-1 line-clamp-2 whitespace-pre-line text-sm leading-relaxed text-muted [overflow-wrap:anywhere]"
      >
        {{ project.description }}
      </p>
      <p class="mt-1 text-sm text-muted">
        {{ project.partIds.length }} part references · {{ project.materialIds.length }} selected materials
      </p>
    </RouterLink>
    <AppActionMenu
      :id="`project-actions-${project.id}`"
      v-slot="{ close }"
      :label="`Actions for ${project.name}`"
      size="small"
      variant="ghost"
      icon="horizontal"
      :disabled="disabled"
    >
      <button
        type="button"
        role="menuitem"
        class="action-menu-item"
        @click="close(true); emit('edit', project)"
      >
        Edit project
      </button>
      <ProjectExport
        :project-id="project.id"
        menu-item
      />
      <button
        type="button"
        role="menuitem"
        class="action-menu-item text-danger hover:bg-danger-surface"
        @click="close(true); emit('delete', project)"
      >
        Delete project
      </button>
    </AppActionMenu>
  </li>
</template>
