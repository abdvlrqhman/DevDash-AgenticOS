import { Hono } from 'hono'
import { z } from 'zod'
import { json, query } from '../../core/http.ts'
import type { AuthEnv, authMiddleware } from '../auth/routes.ts'
import type { deployService } from './deploy.ts'
import type { StatusService } from './service.ts'

export function statusRoutes(status: StatusService, deploys: ReturnType<typeof deployService>, mw: ReturnType<typeof authMiddleware>) {
  return new Hono<AuthEnv>()
    .use(mw.requireUser)
    .get('/', async (c) => c.json(await status.get(c.get('user').role === 'admin')))
    // The member's own agent after a deploy: whether it still runs older code, and what it waits for. One that can't be
    // reached (restarting, or no server here) has nothing to say, not an error on every page that asks.
    .get('/agent', async (c) => c.json(await status.agentUpdate(c.get('user').username).catch(() => ({ behind: false, holds: null }))))
    .post('/agents/:username/restart', async (c) => {
      await status.restartAgent(c.get('user'), c.req.param('username'))
      return c.json({ ok: true })
    })
    .post('/claude-update', mw.requireAdmin, async (c) => {
      await status.updateClaude()
      return c.json({ ok: true })
    })
    .post('/opencode-update', mw.requireAdmin, async (c) => {
      await status.updateOpencode()
      return c.json({ ok: true })
    })
    .post('/codex-update', mw.requireAdmin, async (c) => {
      await status.updateCodex()
      return c.json({ ok: true })
    })
    .post('/antigravity-update', mw.requireAdmin, async (c) => {
      await status.updateAntigravity()
      return c.json({ ok: true })
    })
    .post('/compacks-update', mw.requireAdmin, async (c) => {
      await status.updateCompacks()
      return c.json({ ok: true })
    })
    .post('/browser-update', mw.requireAdmin, async (c) => {
      await status.updateBrowser()
      return c.json({ ok: true })
    })
    .post('/backup', mw.requireAdmin, async (c) => {
      await status.backupNow()
      return c.json({ ok: true })
    })
    // Updating DevDash itself: anyone sees and asks, admins deploy (modules/status/deploy.ts).
    .get('/deploy', query(z.object({ refresh: z.enum(['1']).optional() })), async (c) =>
      c.json(await deploys.state(c.get('user').role === 'admin', c.req.valid('query').refresh === '1')))
    .post('/deploy/requests', json(z.object({ commit: z.string().max(40).optional(), note: z.string().max(2000).optional() })), async (c) => {
      const r = await deploys.request(c.get('user'), c.req.valid('json'))
      return c.json({ id: r.id, existing: r.existing })
    })
    .post('/deploy', mw.requireAdmin, json(z.object({ sha: z.string().max(40).optional(), requestId: z.number().int().positive().optional() })), async (c) =>
      c.json(await deploys.start(c.get('user'), c.req.valid('json'))))
    .post('/deploy/requests/:id/decline', mw.requireAdmin, (c) => {
      deploys.decline(c.get('user'), Number(c.req.param('id')))
      return c.json({ ok: true })
    })
}
