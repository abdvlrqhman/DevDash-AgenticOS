import { queryOptions } from '@tanstack/react-query'
import type { InferResponseType } from 'hono/client'
import { api, unwrap } from '@/lib/api'

export const modelsApi = api.api['shared-models']
export const sharedModelsQuery = queryOptions({
  queryKey: ['shared-models'],
  queryFn: () => unwrap(modelsApi.$get()),
})
export const projectModelsQuery = (slug: string) => queryOptions({
  queryKey: ['shared-models', 'projects', slug],
  queryFn: () => unwrap(modelsApi.projects[':slug'].$get({ param: { slug } })),
  refetchInterval: 15_000,
})
export type SharedModel = InferResponseType<typeof modelsApi.$get>['received'][number]
export type SentModel = InferResponseType<typeof modelsApi.$get>['sent'][number]
export type SharedChat = InferResponseType<typeof modelsApi.$get>['chats'][number]
export type ProjectModels = InferResponseType<typeof modelsApi.projects[':slug']['$get']>
