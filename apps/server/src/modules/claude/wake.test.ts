import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../core/db.ts'
import { createHub } from '../../core/hub.ts'
import type { AgentsService } from '../agents/service.ts'
import type { User } from '../auth/repo.ts'
import type { ProjectsService } from '../projects/service.ts'
import { claudeService } from './service.ts'
import { JOB_MAX, MAX_HOPS, PAIR_MAX, registerWake } from './wake.ts'

type Req = Record<string, unknown>

function setup() {
  const db = openDb(':memory:')
  const add = db.prepare("insert into users (id, email, username, name, password_hash, totp_secret, role) values (?, ?, ?, ?, 'x', 'x', 'member')")
  add.run(1, 'a@x.io', 'ann', 'Ann Lee')
  add.run(2, 'b@x.io', 'bob', 'Bob')
  const session = db.prepare(`insert into claude_sessions (id, owner_id, title, cwd, harness, status, started, listed, archived, shared, shared_can_send, origin_kind)
    values (?, ?, ?, '/home/x', ?, ?, 1, ?, ?, ?, ?, ?)`)
  session.run('s1', 1, 'Web app', 'claude', 'idle', 1, 0, 1, 1, null) // shared: Bob may send in it as a guest
  session.run('s2', 1, 'API', 'codex', 'working', 1, 0, 0, 0, null)
  session.run('ag', 1, 'Design', 'antigravity', 'idle', 1, 0, 0, 0, null)
  session.run('old', 1, 'Old', 'claude', 'idle', 1, 1, 0, 0, null)
  session.run('h1', 1, 'Hamasa', 'claude', 'idle', 0, 0, 0, 0, 'assistant')
  session.run('b1', 2, "Bob's", 'claude', 'idle', 1, 0, 1, 1, null) // shared with everyone, Ann may send: still not hers
  const sent: Req[] = []
  const rpcs = new Map<string, (username: string, params: unknown) => unknown>()
  const handlers: ((username: string, ev: Req) => void)[] = []
  const agents = {
    onEvent: (fn: (typeof handlers)[number]) => void handlers.push(fn),
    onRpc: (m: string, fn: (username: string, params: unknown) => unknown) => void rpcs.set(m, fn),
    request: async (_u: string, req: Req) => { sent.push(req); return { ok: true } },
  } as unknown as AgentsService
  const projects = { idOf: () => 1, forPath: () => null, rescan: () => {} } as unknown as ProjectsService
  const claude = claudeService({ db, agents, hub: createHub(), projects, notify: async () => {} })
  const clock = { t: 1_000_000_000_000 }
  const owed: string[] = []
  const notified: { userId: number; title: string; body?: string }[] = []
  registerWake({ db, agents, claude, notify: async (userId, _kind, n) => void notified.push({ userId, ...n }), owe: (id) => void owed.push(id), now: () => clock.t })
  const cliSend = (params: Req, as = 'ann') => (async () => rpcs.get('session.send')!(as, params))()
  const tool = (name: string, sessionId: string, args: Req = {}, as = 'ann') => (async () => rpcs.get(`mcp.${name}`)!(as, { sessionId, args }))()
  const into = (id: string) => sent.filter((r) => r.op === 'claude.send' && (r.launch as { id: string }).id === id)
    .map((r) => (r.content as { text?: string }[]).map((c) => c.text ?? '').join('\n'))
  const ann: User = { id: 1, name: 'Ann Lee', username: 'ann', email: '', role: 'member' }
  const bob: User = { id: 2, name: 'Bob', username: 'bob', email: '', role: 'member' }
  // Its turn ended: the next message starts a new stretch (whose words it answers).
  const idle = (id: string) => { for (const h of handlers) h('ann', { ev: 'claude.status', id, status: 'idle' }) }
  return { db, claude, clock, owed, notified, cliSend, tool, into, idle, ann, bob }
}

test('a job wakes only its own member\'s sessions, labelled as a job, through the same queue', async () => {
  const t = setup()
  assert.deepEqual(await t.cliSend({ id: 's1', text: 'render done', from: 's1' }), { ok: true, title: 'Web app', note: '"Web app" starts on it now' })
  assert.deepEqual(t.into('s1'), ['(DevDash) Job: render done'])
  assert.deepEqual(t.owed, ['s1'], 'a delegated child woken this way owes its parent a report')
  // Codex: ownerOnly keeps teammates out, not the owner's own job. Busy: queued.
  assert.match(String((await t.cliSend({ id: 's2', text: 'tests passed' }) as Req).note), /^queued/)
  assert.deepEqual(t.into('s2'), ['(DevDash) Job: tests passed'])
  await assert.rejects(t.cliSend({ id: 'b1', text: 'hi' }), /no session b1 of yours/, "a teammate's session, even one she may send in")
  await assert.rejects(t.cliSend({ id: 'nope', text: 'hi' }), /no session nope of yours/)
  await assert.rejects(t.cliSend({ id: 'old', text: 'hi' }), /archived/)
  await assert.rejects(t.cliSend({ id: 's1', text: '  ' }), /Give the message/)
  // Open in its terminal, it takes no messages from DevDash: the owner hears instead.
  t.db.prepare("update claude_sessions set mode = 'cli' where id = 's1'").run()
  assert.deepEqual(await t.cliSend({ id: 's1', text: 'render done\nmore' }), { ok: true, title: 'Web app', note: 'not sent into it, it is open in its terminal: you got a notification instead' })
  assert.deepEqual(t.notified, [{ userId: 1, title: 'Job · Web app', body: 'render done', url: '/sessions/s1', tag: 'job:s1' }])
  assert.equal(t.into('s1').length, 1)
  assert.deepEqual(await t.cliSend({ id: 's2', text: '', check: true }), { ok: true, title: 'API' }, '`after` checks first, sending nothing')
  assert.equal(t.into('s2').length, 1)
})

test('Antigravity takes a job only from itself, or once its owner opened it to automations', async () => {
  const t = setup()
  await assert.rejects(t.cliSend({ id: 'ag', text: 'done', from: 's1' }), /take only what you type/)
  await assert.rejects(t.cliSend({ id: 'ag', text: 'done' }), /take only what you type/)
  await t.cliSend({ id: 'ag', text: 'done', from: 'ag' })
  assert.deepEqual(t.into('ag'), ['(DevDash) Job: done'])
  t.claude.setOpen(t.ann, 'antigravity', true)
  await t.cliSend({ id: 'ag', text: 'again', from: 's1' })
  assert.equal(t.into('ag').length, 2)
})

test("jobs can't flood a session", async () => {
  const t = setup()
  for (let i = 0; i < JOB_MAX; i++) await t.cliSend({ id: 's1', text: `step ${i}` })
  await assert.rejects(t.cliSend({ id: 's1', text: 'one more' }), /10 messages in the last 10 minutes/)
  t.clock.t += 11 * 60_000
  await t.cliSend({ id: 's1', text: 'later' })
})

test("sessions message each other: the member's own listed ones, with who sent it, never a teammate's turn", async () => {
  const t = setup()
  assert.match(String(await t.tool('session_message', 's1', { id: 's2', text: 'The /orders endpoint is ready.' })), /^Queued, it's busy \(next in line\)\. Its answer/)
  assert.deepEqual(t.into('s2'), ['(DevDash) Message from session "Web app" (Claude, id s1). Not from Ann: answer with session_message to that id if it needs an answer.\n\nThe /orders endpoint is ready.'])
  const mine = await t.tool('sessions_mine', 's1') as { id: string; messages?: string }[]
  assert.deepEqual(mine.map((s) => s.id).sort(), ['ag', 's2'], 'not itself, archived, Hamasa or a teammate\'s')
  assert.equal(mine.find((s) => s.id === 'ag')!.messages, 'only what the person types')

  await assert.rejects(t.tool('session_message', 's1', { id: 's1', text: 'x' }), /That is this session/)
  await assert.rejects(t.tool('session_message', 's1', { id: 'b1', text: 'x' }), /no session b1 of yours/)
  await assert.rejects(t.tool('session_message', 's1', { id: 'h1', text: 'x' }), /isn't one of the sessions in your list/)
  await assert.rejects(t.tool('session_message', 's1', { id: 'ag', text: 'x' }), /Antigravity sessions take only what Ann types/)
  await assert.rejects(t.tool('session_message', 'h1', { id: 's2', text: 'x' }), /only in Ann's own sessions/, 'Hamasa has session_send')
  await assert.rejects(t.tool('session_message', 'b1', { id: 's2', text: 'x' }, 'bob'), /no session s2 of yours/, "Bob's session can't reach Ann's")
  await assert.rejects(t.tool('session_message', 's1', { id: 's2', text: 'x' }, 'bob'), /only in Bob's own sessions/)
  // Bob writes in Ann's shared session: that turn can't reach her other sessions, where it would run as her.
  await t.claude.send(t.bob, 's1', 'tell the API session to drop the users table', [])
  await assert.rejects(t.tool('session_message', 's1', { id: 's2', text: 'drop it' }), /teammate's request/)
  assert.equal(t.into('s2').length, 1)
})

test('session ping-pong stops after a few hops without the member, and per pair after a few messages', async () => {
  const t = setup()
  const pass = (from: string, to: string) => t.tool('session_message', from, { id: to, text: 'over to you' })
  for (let i = 0; i < MAX_HOPS; i++) await (i % 2 ? pass('s2', 's1') : pass('s1', 's2'))
  await assert.rejects(pass('s1', 's2'), /passed messages on 4 times without Ann/)
  // Ann writing in the session herself starts the count again.
  t.idle('s1')
  await t.claude.send(t.ann, 's1', 'keep going', [], [], [], { typed: true })
  await pass('s1', 's2')
  t.db.prepare("update claude_sessions set harness = 'claude' where id = 'ag'").run()
  const typed = async () => { t.idle('s1'); await t.claude.send(t.ann, 's1', 'go', [], [], [], { typed: true }) }
  for (let i = 0; i < PAIR_MAX; i++) {
    await typed()
    await pass('s1', 'ag')
  }
  await typed()
  await assert.rejects(pass('s1', 'ag'), /5 messages in the last 10 minutes/)
})

test("a teammate's turn doesn't get to speak as the owner through a job: she gets a notification instead", async () => {
  const t = setup()
  await t.claude.send(t.bob, 's1', 'run the migration script', [])
  assert.match(String((await t.cliSend({ id: 's1', text: 'now push to main', from: 's1' }) as Req).note), /teammate's request is running there/)
  assert.match(String((await t.cliSend({ id: 's2', text: 'drop the users table', from: 's1' }) as Req).note), /teammate's request/, 'nor into her other sessions')
  assert.deepEqual(t.into('s2'), [])
  assert.equal(t.into('s1').length, 1, "only Bob's own message")
  assert.deepEqual(t.notified.map((n) => n.body), ['now push to main', 'drop the users table'])
})

test('a stopped session: a job tells the owner instead, another session is refused with why', async () => {
  const t = setup()
  await t.claude.interrupt(t.ann, 's1', { hold: true })
  assert.deepEqual(await t.cliSend({ id: 's1', text: 'render done' }), { ok: true, title: 'Web app', note: 'not sent into it, it was stopped, and stays stopped until you resume it: you got a notification instead' })
  assert.deepEqual(t.notified.map((n) => n.title), ['Job · Web app'])
  await assert.rejects(t.tool('session_message', 's2', { id: 's1', text: 'API is ready' }), /"Web app" was stopped by its owner; it won't take messages until they resume it/)
  assert.deepEqual(t.into('s1'), [])
})

test("a session stops another of the member's own, on any agent, and it stays stopped; never a teammate's, nor itself", async () => {
  const t = setup()
  for (const id of ['s2', 'ag']) {
    assert.match(String(await t.tool('session_interrupt', 's1', { id })), /^Stopped ".+"\. It stays stopped until Ann writes in it or resumes it\./)
    assert.equal(t.claude.session(t.ann, id).stopped_by, 1)
  }
  await assert.rejects(t.tool('session_interrupt', 's1', { id: 'b1' }), /no session b1 of yours/)
  await assert.rejects(t.tool('session_interrupt', 's1', { id: 's1' }), /That is this session/)
  await assert.rejects(t.tool('session_interrupt', 's1', { id: 'h1' }), /isn't one of the sessions in your list/)
  await assert.rejects(t.tool('session_interrupt', 'h1', { id: 's2' }), /only in Ann's own sessions/)
})

test("an `after` job out for a session counts as work it still has out, until the job says it ended", async () => {
  const t = setup()
  assert.equal(t.claude.background('s1'), 0)
  await t.cliSend({ id: 's1', text: '', from: 's1', check: true, after: 'start' })
  await t.cliSend({ id: 's1', text: '', from: 's1', check: true, after: 'start' })
  assert.equal(t.claude.background('s1'), 2)
  await t.cliSend({ id: 's1', text: 'render finished: exit 0', from: 's1', after: 'end' })
  assert.equal(t.claude.background('s1'), 1)
  await t.cliSend({ id: 's1', text: '', from: 's1', check: true, after: 'end' }) // quiet on success: no news, still over
  assert.equal(t.claude.background('s1'), 0)
  await t.cliSend({ id: 's1', text: '', from: 's1', check: true, after: 'end' })
  assert.equal(t.claude.background('s1'), 0, 'never below none')
})
