import { Hono } from 'hono'
import { z } from 'zod'
import { json, query } from '../../core/http.ts'
import type { Db } from '../../core/db.ts'
import type { AgentsService } from '../agents/service.ts'
import type { AuthEnv, authMiddleware } from '../auth/routes.ts'

// The memory a member's sessions get, and what it keeps. The choice is kept here and sent with every session launch
// (claude/service.ts): Compacks (stored as 'devdash', its name from before), claude-mem, both, or none. What it keeps
// lives only in the member's home, read and changed through their own agent: Compacks' pins and archive, where the
// memory before Compacks went (apps/agent/src/compacks.ts). Every route acts for the signed-in member alone.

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
const List = z.object({ q: z.string().max(300).optional(), kind: z.string().regex(/^[a-z_-]{1,40}$/).optional(), limit: z.coerce.number().int().min(1).max(100).optional() })
// One entry: its id in one of the member's Compacks files (the agent checks the file is theirs).
const Entry = z.object({ id: z.string().min(1).max(200), file: z.string().min(1).max(1000) })
type Status = {
  compacks: {
    installed: boolean; version: string | null; pins: number; archive: number; kinds: Record<string, number>
    migrated: { project: number; session: number; skipped: number; failed: number } | null
    archived: { moved: number; skipped: number; failed: number; done: boolean; projects: Record<string, number> } | null
  }
  claudeMem: { enabled: boolean }
}
export type MemoryItem = {
  id: string; source: 'pin' | 'archive'; kind: string; text: string; snippet: string | null; at: number | null; project: string
  scope: 'project' | 'session' | 'archive'; file: string
}

export function memoryRoutes(db: Db, agents: Pick<AgentsService, 'request'>, mw: Pick<ReturnType<typeof authMiddleware>, 'requireUser'>) {
  const repo = memoryRepo(db)
  const me = (c: { get: (k: 'user') => { id: number; username: string } }) => c.get('user')
  const ask = <T>(username: string, msg: object, timeoutMs = 30_000) => agents.request<T & { ok?: true }>(username, msg, timeoutMs)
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
    // (retentionDays is still stored, as the memory before Compacks read it: nothing prunes any more.)
    .put('/settings', json(Settings), async (c) => {
      const s = c.req.valid('json')
      repo.set(me(c).id, s)
      return c.json({ saved: s })
    })
    // Compacks: pins and archive in one list, searched and filtered; one read in full; deleting one retires a pin (its
    // history stays, Compacks' own way) or removes an archive entry; deleting all does both.
    .get('/', query(List), async (c) => {
      const { q, kind, limit } = c.req.valid('query')
      return c.json(await ask<{ items: MemoryItem[]; total: number }>(me(c).username, { op: 'memory.list', q: q ?? '', kind, limit }))
    })
    .get('/entry', query(Entry), async (c) => c.json(await ask<{ text: string | null }>(me(c).username, { op: 'memory.get', ...c.req.valid('query') })))
    .post('/delete', json(Entry), async (c) => c.json(await ask<{ deleted: boolean }>(me(c).username, { op: 'memory.delete', ...c.req.valid('json') })))
    .delete('/', async (c) => c.json(await ask<{ deleted: number }>(me(c).username, { op: 'memory.clear' })))
}
