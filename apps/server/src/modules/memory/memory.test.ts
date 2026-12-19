import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { openDb } from '../../core/db.ts'
import { AppError } from '../../core/http.ts'
import { claudeRepo } from '../claude/repo.ts'
import { launchMemory, memoryRoutes } from './routes.ts'

// Account → Memory: every route acts for the signed-in member, through their own agent; there is no way to name another.
function setup(signedIn: { id: number; username: string } | null) {
  const db = openDb(':memory:')
  for (const [id, u] of [[1, 'ann'], [2, 'bob']] as const) {
    db.prepare("insert into users (id, email, username, name, password_hash, totp_secret, role) values (?, ?, ?, ?, 'x', 'x', 'member')").run(id, `${u}@x.io`, u, u)
  }
  const asked: { username: string; msg: Record<string, unknown> }[] = []
  const agents = {
    request: async <T>(username: string, msg: object) => {
      asked.push({ username, msg: msg as Record<string, unknown> })
      const op = (msg as { op: string }).op
      return (op === 'memory.status' ? { stats: { total: 0, kinds: {} }, compacks: { installed: true, version: '0.1.5', pins: 0, migrated: null }, claudeMem: { enabled: username === 'bob' } }
        : op === 'memory.list' ? { items: [] } : op === 'memory.pins' ? { pins: [] } : { deleted: 1 }) as T
    },
  }
  const mw = {
    requireUser: async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
      if (!signedIn) throw new AppError(401, 'unauthenticated', 'Please sign in.')
      c.set('user', signedIn)
      await next()
    },
  }
  const app = new Hono().route('/api/memory', memoryRoutes(db, agents, mw as never))
  app.onError((err, c) => c.json({ error: (err as Error).message }, err instanceof AppError ? (err.status as 400) : 500))
  return { app, db, asked }
}
const req = (app: Hono, path: string, method = 'GET', body?: unknown) =>
  app.request(path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })

test('memory routes: only the signed-in member, through their own agent; nobody else can be named', async () => {
  const { app, asked } = setup({ id: 1, username: 'ann' })
  for (const [path, method] of [['/api/memory?q=x&user=bob', 'GET'], ['/api/memory/3?username=bob', 'DELETE'], ['/api/memory', 'DELETE'], ['/api/memory/pins?username=bob', 'GET'], ['/api/memory/settings', 'GET']] as const) {
    assert.equal((await req(app, path, method)).status, 200, path)
  }
  assert.equal((await req(app, '/api/memory/pins/retire', 'POST', { id: 'note-1', file: '/home/ann/.compacks/projects/x/pins.jsonl', username: 'bob' })).status, 200)
  assert.deepEqual(asked.at(-1)!.msg, { op: 'memory.pin.delete', id: 'note-1', file: '/home/ann/.compacks/projects/x/pins.jsonl' }, 'only what it validated reaches the agent')
  assert.equal((await req(app, '/api/memory/pins/retire', 'POST', { id: '' })).status, 400)
  assert.ok(asked.length >= 6 && asked.every((a) => a.username === 'ann'), 'every request went to the member\'s own agent')
  assert.equal((await req(app, '/api/memory/abc', 'DELETE')).status, 400)
  assert.equal((await req(setup(null).app, '/api/memory')).status, 401, 'signed out: nothing')
})

test("memory settings: the default follows the member's claude-mem; saving never deletes memories and reaches the launch", async () => {
  const ann = setup({ id: 1, username: 'ann' })
  assert.deepEqual((await (await req(ann.app, '/api/memory/settings')).json() as { effective: { mode: string } }).effective.mode, 'devdash')
  const bob = setup({ id: 2, username: 'bob' })
  assert.equal((await (await req(bob.app, '/api/memory/settings')).json() as { effective: { mode: string } }).effective.mode, 'both', 'had claude-mem on: both')

  assert.equal((await req(ann.app, '/api/memory/settings', 'PUT', { mode: 'telepathy', brief: true, cards: true, restore: true, retentionDays: 180 })).status, 400)
  for (const mode of ['off', 'claude-mem', 'devdash'] as const) {
    assert.equal((await req(ann.app, '/api/memory/settings', 'PUT', { mode, brief: false, cards: true, restore: true, retentionDays: 90 })).status, 200)
  }
  assert.ok(!ann.asked.some((a) => a.msg.op === 'memory.clear' || a.msg.op === 'memory.delete'), 'switching never deletes')
  assert.deepEqual(ann.asked.filter((a) => a.msg.op === 'memory.configure').map((a) => a.msg.retentionDays), [90], 'only a retention change reaches the agent')
  const n = ann.asked.length
  await req(ann.app, '/api/memory/settings', 'PUT', { mode: 'off', brief: false, cards: true, restore: true, retentionDays: 90 })
  assert.equal(ann.asked.length, n, 'a mode switch asks nothing of the agent')
  await req(ann.app, '/api/memory/settings', 'PUT', { mode: 'devdash', brief: false, cards: true, restore: true, retentionDays: 90 })

  // The launch carries the owner's choice; unlisted sessions (Hamasa's, delegated) get no brief or card.
  ann.db.prepare("insert into claude_sessions (id, owner_id, harness, profile, title, cwd, mode, permission_mode) values ('s1', 1, 'claude', 'default', 't', '/x', 'chat', 'default')").run()
  const row = claudeRepo(ann.db).byId('s1')!
  assert.deepEqual(launchMemory(row.owner_memory, true), { mode: 'devdash', brief: false, cards: true, restore: true, retentionDays: 90 })
  assert.deepEqual(launchMemory(row.owner_memory, false), { mode: 'devdash', brief: false, cards: false, restore: true, retentionDays: 90 })
  assert.equal(launchMemory(null, true), null, 'never chosen: the agent picks the default')
  assert.deepEqual(launchMemory(null, false), { brief: false, cards: false })
})
