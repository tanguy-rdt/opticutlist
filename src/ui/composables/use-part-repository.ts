import { inject, type InjectionKey } from 'vue'

import type { ProjectPartsRepository } from '@/application/projects/project-service'
import type { Repository } from '@/application/persistence/repositories'
import type { Part } from '@/domain/model/part'

type PartRepository = Repository<Part> & Pick<ProjectPartsRepository, 'deleteAll'>

export const partRepositoryKey: InjectionKey<PartRepository> = Symbol('partRepository')

export function usePartRepository(): PartRepository {
  const repository = inject(partRepositoryKey)
  if (repository === undefined) {
    throw new Error('Part repository was not provided')
  }
  return repository
}
