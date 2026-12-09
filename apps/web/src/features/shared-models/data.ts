import { queryOptions } from '@tanstack/react-query'
import type { InferResponseType } from 'hono/client'
import { api, unwrap } from '@/lib/api'

export const modelsApi = api.api['shared-models']
export const sharedModelsQuery = queryOptions({
  queryKey: ['shared-models'],
  queryFn: () => unwrap(modelsApi.$get()),
})
export type SharedModel = InferResponseType<typeof modelsApi.$get>['received'][number]
