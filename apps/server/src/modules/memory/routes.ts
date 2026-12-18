import { Hono } from 'hono'
import { z } from 'zod'
import { AppError, json, query } from '../../core/http.ts'
import type { Db } from '../../core/db.ts'
import type { AgentsService } from '../agents/service.ts'
import type { AuthEnv, authMiddleware } from '../auth/routes.ts'

// The memory a member's sessions get, and their own memory store. The choice is kept here and sent with every session
// launch (claude/service.ts); the memories themselves live only in the member's home, read and changed through their
// own agent (apps/agent/src/recall.ts). Every route acts for the signed-in member alone: there is no way to name another.

export const MEMORY_MODES = ['devdash', 'claude-mem', 'both', 'off'] as const
export type MemoryMode = (typeof MEMORY_MODES)[number]
export type MemorySettings = { mode: MemoryMode; brief: boolean; cards: boolean; restore: boolean; retentionDays: number }
export const MEMORY_DEFAULTS = { brief: true, cards: true, restore: true, retentionDays: 180 }
type Row = { mode: MemoryMode; brief: number; cards: number; restore: number; retention_days: number }
const toSettings = (r: Row): MemorySettings => ({ mode: r.mode, brief: !!r.brief, cards: !!r.cards, restore: !!r.restore, retentionDays: r.retention_days })

export function memoryRepo(db: Db) {
  const get = db.prepare('select * from member_memory where user_id = ?')
  const set = db.prepare(`insert into member_memory (user_id, mode, brief, cards, restore, retention_days, updated_at) values (?, ?, ?, ?, ?, ?, unixepoch())
    on conflict(user_id) do update set mode = excluded.mode, brief = excluded.brief, cards = excluded.cards, restore = excluded.restore,
      retention_days = excluded.retention_days, updated_at = excluded.updated_at`)
  return {
    get: (userId: number) => { const r = get.get(userId) as Row | undefined; return r ? toSettings(r) : null },
    set: (userId: number, s: MemorySettings) => void set.run(userId, s.mode, s.brief ? 1 : 0, s.cards ? 1 : 0, s.restore ? 1 : 0, s.retentionDays),
  }
}

/**
 * What a session launch carries (claude/service.ts): the owner's choice (`saved`, the row as JSON; null: never chosen,
 * and their agent picks the default). Unlisted sessions (Hamasa's, a team role's, a delegated task's) get no brief and no
 * session card: their brief comes from whoever started them, and their cards would bury the member's own.
 */
export function launchMemory(saved: string | null, listed: boolean): Partial<MemorySettings> | null {
  let s: Partial<MemorySettings> | null = null
  if (saved) try {
    const r = JSON.parse(saved) as Row
    s = toSettings(r)
  } catch { s = null }
  return listed ? s : { ...s, brief: false, cards: false }
}

const Settings = z.object({
  mode: z.enum(MEMORY_MODES), brief: z.boolean(), cards: z.boolean(), restore: z.boolean(), retentionDays: z.number().int().min(7).max(3650),
})
const List = z.object({ q: z.string().max(300).optional(), kind: z.string().regex(/^[a-z_-]{1,20}$/).optional(), project: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(100).optional() })
const Id = z.coerce.number().int().positive()
type Status = { stats: { total: number; kinds: Record<string, number> }; backfill: { running: boolean; files: number; entries: number; error: string | null; at: number | null }; claudeMem: { enabled: boolean; data: boolean } }
export type MemoryItem = {
  id: number; kind: string; type: string; title: string; snippet: string; sessionId: string | null; sessionTitle: string | null; project: string | null
  agent: string | null; at: number; superseded: boolean; teammate: boolean
}

export function memoryRoutes(db: Db, agents: Pick<AgentsService, 'request'>, mw: Pick<ReturnType<typeof authMiddleware>, 'requireUser'>) {
  const repo = memoryRepo(db)
  const othersIn = db.prepare(`select m.session_id as session, m.message_uuid as uuid from claude_message_senders m
    join claude_sessions s on s.id = m.session_id where s.owner_id = ? and m.user_id <> ?`)
  // The member's own sessions, as the server knows them: what their older transcripts don't say (folder, project, agent).
  const sessionsOf = db.prepare(`select s.id, s.cwd, s.harness, s.title, p.slug as project from claude_sessions s
    left join projects p on p.id = s.project_id where s.owner_id = ?`)
  const me = (c: { get: (k: 'user') => { id: number; username: string } }) => c.get('user')
  const ask = <T>(username: string, msg: object, timeoutMs = 30_000) => agents.request<T & { ok?: true }>(username, msg, timeoutMs)
  const id = (v: string) => {
    const r = Id.safeParse(v)
    if (!r.success) throw new AppError(400, 'invalid_input', 'Invalid memory id.')
    return r.data
  }
  return new Hono<AuthEnv>()
    .use(mw.requireUser)
    // The choice and what's stored. `status` null: their agent isn't reachable right now (the choice still saves).
    .get('/settings', async (c) => {
      const u = me(c)
      const saved = repo.get(u.id)
      const status = await ask<Status>(u.username, { op: 'memory.status' }, 10_000).catch(() => null)
      const effective: MemorySettings = saved ?? { mode: status?.claudeMem.enabled ? 'both' : 'devdash', ...MEMORY_DEFAULTS }
      return c.json({ saved, effective, status })
    })
    // Applies to new sessions, and to running ones when they next start. Switching never deletes stored memory.
    .put('/settings', json(Settings), async (c) => {
      const u = me(c)
      const s = c.req.valid('json')
      const before = repo.get(u.id)
      repo.set(u.id, s)
      // A shorter retention applies at once (when the agent is reachable); nothing else here touches what's stored.
      if (s.retentionDays !== (before?.retentionDays ?? MEMORY_DEFAULTS.retentionDays)) await ask(u.username, { op: 'memory.configure', retentionDays: s.retentionDays }).catch(() => {})
      return c.json({ saved: s })
    })
    .get('/', query(List), async (c) => {
      const { q, kind, project, limit } = c.req.valid('query')
      return c.json(await ask<{ items: MemoryItem[] }>(me(c).username, { op: 'memory.list', q: q ?? '', kind, project, limit }))
    })
    .get('/:id', async (c) => c.json(await ask<{ text: string }>(me(c).username, { op: 'memory.get', id: id(c.req.param('id')) })))
    .delete('/:id', async (c) => c.json(await ask<{ deleted: boolean }>(me(c).username, { op: 'memory.delete', id: id(c.req.param('id')) })))
    .delete('/', async (c) => c.json(await ask<{ deleted: number }>(me(c).username, { op: 'memory.clear' })))
    .post('/import', async (c) => c.json(await ask<{ observations: number; summaries: number; prompts: number; skipped: number }>(me(c).username, { op: 'memory.import' }, 120_000)))
    // With the messages others sent in the member's sessions (full-access teammates' carry no note): never kept as theirs.
    .post('/backfill', json(z.object({ days: z.number().int().min(1).max(3650) })), async (c) => {
      const u = me(c)
      const others = othersIn.all(u.id, u.id) as { session: string; uuid: string }[]
      const rows = sessionsOf.all(u.id) as { id: string; cwd: string; harness: string; title: string; project: string | null }[]
      const sessions = Object.fromEntries(rows.map(({ id, ...s }) => [id, s]))
      return c.json(await ask<{ started: boolean; backfill: Status['backfill'] }>(u.username, { op: 'memory.backfill', days: c.req.valid('json').days, others, sessions }))
    })
}
