import { Hono } from 'hono'
import { z } from 'zod'
import { json, query } from '../../core/http.ts'
import type { AuthEnv, authMiddleware } from '../auth/routes.ts'
import type { SharedModelsService } from './service.ts'

const ModelId = z.string().trim().max(160).regex(/^[^/\s]+\/.+$/, 'Choose a T3 Code provider/model ID.')
const Project = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
const MessageText = z.string().trim().min(1).max(16_000)
const ModelSettings = z.object({
  model: ModelId,
  name: z.string().trim().max(80).optional(),
  effort: z.string().trim().min(1).max(160).nullable(),
})

export function sharedModelsRoutes(service: SharedModelsService, mw: ReturnType<typeof authMiddleware>) {
  return new Hono<AuthEnv>()
    .use(mw.requireUser)
    .get('/', (c) => c.json(service.list(c.get('user'))))
    .get('/options', (c) => c.json({ models: service.options(c.get('user')) }))
    .get('/hamasa', query(z.object({ project: Project.optional() })), (c) =>
      c.json(service.hamasa(c.get('user'), c.req.valid('query').project)))
    .put('/hamasa', json(z.object({ shareId: z.uuid().nullable(), project: Project.optional() })), (c) => {
      const { shareId, project } = c.req.valid('json')
      return c.json(service.selectHamasa(c.get('user'), shareId, project))
    })
    .get('/projects/:slug', (c) => c.json(service.listProject(c.get('user'), c.req.param('slug'))))
    .get('/catalog', mw.requireAdmin, query(z.object({ model: ModelId.optional() })), async (c) =>
      c.json({ models: await service.catalog(c.get('user'), c.req.valid('query').model) }))
    .post('/grants', mw.requireAdmin, json(ModelSettings.extend({
      recipientId: z.number().int().positive(),
      project: Project.optional(),
    })), async (c) => c.json({ share: await service.share(c.get('user'), c.req.valid('json')) }))
    .patch('/grants/:id', mw.requireAdmin, json(ModelSettings.partial().strict()), async (c) =>
      c.json({ share: await service.edit(c.get('user'), c.req.param('id'), c.req.valid('json')) }))
    .delete('/grants/:id', mw.requireAdmin, (c) => c.json(service.revoke(c.get('user'), c.req.param('id'))))
    .post('/chats', json(z.object({ shareId: z.uuid(), project: Project.optional(), firstMessage: MessageText.optional() })), (c) => {
      const { shareId, project, firstMessage } = c.req.valid('json')
      return c.json(service.createChat(c.get('user'), shareId, project, firstMessage))
    })
    .get('/chats/:id', (c) => c.json(service.getChat(c.get('user'), c.req.param('id'))))
    .get('/chats/:id/changes', query(z.object({ sessionId: z.string().min(1).max(100).optional(), file: z.string().min(1).max(4096).optional() })), async (c) => {
      c.header('Cache-Control', 'private, no-store')
      const { sessionId, file } = c.req.valid('query')
      return c.json(await service.changes(c.get('user'), c.req.param('id'), sessionId, file))
    })
    .get('/chats/:id/limits', async (c) => {
      c.header('Cache-Control', 'private, no-store')
      return c.json(await service.limits(c.get('user'), c.req.param('id')))
    })
    .post('/chats/:id/messages', json(z.object({ id: z.uuid(), text: MessageText })), (c) => {
      const { id, text } = c.req.valid('json')
      return c.json(service.post(c.get('user'), c.req.param('id'), id, text))
    })
}
