import { Hono } from 'hono'
import { z } from 'zod'
import { AppError, json } from '../../core/http.ts'
import type { AuthEnv, authMiddleware } from '../auth/routes.ts'
import { LIMITS, TARGETS, type DelegationService } from './service.ts'

const limit = (l: { max: number }) => z.number().int().min(1).max(l.max)
const SettingsInput = z.object({
  enabled: z.boolean(),
  targets: z.array(z.enum(TARGETS as [string, ...string[]])).max(TARGETS.length),
  hints: z.string().max(2000),
  ask: z.boolean(),
  maxDepth: limit(LIMITS.maxDepth),
  maxRunning: limit(LIMITS.maxRunning),
  maxChildren: limit(LIMITS.maxChildren),
})

export function delegationRoutes(delegation: DelegationService, mw: ReturnType<typeof authMiddleware>) {
  return new Hono<AuthEnv>()
    .use(mw.requireUser)
    // `ready`: agents that can take a task now; turning delegation on needs two (it hands work to another agent).
    .get('/settings', async (c) => c.json({ settings: delegation.settings(c.get('user').id), ready: await delegation.ready(c.get('user')).catch(() => 0) }))
    .put('/settings', json(SettingsInput), async (c) => {
      const user = c.get('user')
      if (c.req.valid('json').enabled && !delegation.settings(user.id).enabled && (await delegation.ready(user)) < 2) {
        throw new AppError(409, 'one_agent', 'Delegation needs at least two of your agents installed and signed in.')
      }
      return c.json({ settings: delegation.saveSettings(user, c.req.valid('json') as Parameters<DelegationService['saveSettings']>[1]) })
    })
    .get('/sessions/:id', (c) => c.json(delegation.list(c.get('user'), c.req.param('id'))))
    .post('/:id/decide', json(z.object({ allow: z.boolean() })), async (c) => {
      await delegation.decide(c.get('user'), Number(c.req.param('id')), c.req.valid('json').allow)
      return c.json({ ok: true })
    })
}
