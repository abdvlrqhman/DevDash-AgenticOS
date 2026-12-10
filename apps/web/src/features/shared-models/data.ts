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
export const sharedModelOptionsQuery = queryOptions({
  queryKey: ['shared-models', 'options'],
  queryFn: () => unwrap(modelsApi.options.$get()),
  refetchInterval: 15_000,
})
export const hamasaSharedModelsQuery = (project?: string) => queryOptions({
  queryKey: ['shared-models', 'hamasa', project ?? null],
  queryFn: () => unwrap(modelsApi.hamasa.$get({ query: { project } })),
  refetchInterval: 15_000,
})
export const sharedModelChatQuery = (id: string) => queryOptions({
  queryKey: ['shared-model-chat', id],
  queryFn: () => unwrap(modelsApi.chats[':id'].$get({ param: { id } })),
})
export const sharedModelChangesQuery = (id: string, sessionId?: string, file?: string) => queryOptions({
  queryKey: ['shared-model-chat-changes', id, sessionId, file],
  queryFn: () => unwrap(modelsApi.chats[':id'].changes.$get({ param: { id }, query: { sessionId, file } })),
  retry: false,
})
export const sharedModelLimitsQuery = (id: string, model: string) => queryOptions({
  queryKey: ['shared-model-chat-limits', id, model],
  queryFn: () => unwrap(modelsApi.chats[':id'].limits.$get({ param: { id } })),
  staleTime: 10_000,
  refetchInterval: 20_000,
  retry: false,
})
export type SharedModel = InferResponseType<typeof modelsApi.$get>['received'][number]
export type SharedModelOption = InferResponseType<typeof modelsApi.options.$get>['models'][number]
export type SentModel = InferResponseType<typeof modelsApi.$get>['sent'][number]
export type SharedChat = InferResponseType<typeof modelsApi.$get>['chats'][number]
export type ProjectModels = InferResponseType<typeof modelsApi.projects[':slug']['$get']>
