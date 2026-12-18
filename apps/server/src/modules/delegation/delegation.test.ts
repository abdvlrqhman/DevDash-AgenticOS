import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { openDb } from '../../core/db.ts'
import { createHub } from '../../core/hub.ts'
import type { AgentsService } from '../agents/service.ts'
import type { User } from '../auth/repo.ts'
import type { ProjectsService } from '../projects/service.ts'
import { claudeService } from '../claude/service.ts'
import { childMode, delegationService, MAX_MESSAGES, parseMention, REPORT_CHARS, reportText } from './service.ts'

type Req = Record<string, unknown>
const user = (id: number, name: string): User => ({ id, name, username: name.toLowerCase(), email: '', role: 'member' })
const tick = () => new Promise((r) => setTimeout(r, 0))

function setup({ waitMs = 1000 } = {}) {
  const db = openDb(':memory:')
  const add = db.prepare("insert into users (id, email, username, name, password_hash, totp_secret, role) values (?, ?, ?, ?, 'x', 'x', 'member')")
  add.run(1, 'a@x.io', 'ann', 'Ann Lee')
  add.run(2, 'b@x.io', 'bob', 'Bob')
  db.prepare("insert into projects (id, slug, name, created_by) values (1, 'app', 'App', 1)").run()
  // Ann's Claude Code session, in bypass mode, shared with the team (so Bob can watch and send).
  db.prepare(`insert into claude_sessions (id, owner_id, title, cwd, shared, shared_can_send, started, permission_mode)
    values ('p1', 1, 'Build the shop', '/srv/devdash/worktrees/app/abc', 1, 1, 1, 'bypassPermissions')`).run()
  db.prepare("update claude_sessions set project_id = 1, worktree = '/srv/devdash/worktrees/app/abc' where id = 'p1'").run()
  const sent: Req[] = []
  const notified: { userId: number; kind: string; title: string }[] = []
  const handlers: ((username: string, ev: Record<string, unknown>) => void)[] = []
  const rpcs = new Map<string, (username: string, params: unknown) => unknown>()
  const ready = { claude: true, opencode: true, codex: true, antigravity: true }
  const agents = {
    onEvent: (fn: (typeof handlers)[number]) => void handlers.push(fn),
    onRpc: (m: string, fn: (username: string, params: unknown) => unknown) => void rpcs.set(m, fn),
    request: async (_u: string, req: Req) => {
      sent.push(req)
      if (req.op === 'claude.profiles') {
        return {
          profiles: [{ name: 'default', loggedIn: ready.claude }],
          agents: (['opencode', 'codex', 'antigravity'] as const).map((h) => ({ harness: h, installed: true, version: '1', profiles: [{ name: 'default', providers: ready[h] ? ['x'] : [] }] })),
        }
      }
      if (req.op === 'claude.commands') return { commands: [], models: [{ value: 'sonnet' }, { value: '' }] }
      return { ok: true }
    },
  } as unknown as AgentsService
  const projects = {
    idOf: () => 1,
    forPath: (cwd: string) => (cwd.startsWith('/srv/devdash/worktrees/app') ? { id: 1, slug: 'app' } : null),
    bySlug: (slug: string) => ({ id: 1, slug, name: 'App', session_sharing: 'everyone', instructions: null }),
    worktree: async () => ({ path: '/srv/devdash/worktrees/app/new1', branch: 'dd/new1' }),
    path: () => '/srv/devdash/projects/app',
    removeWorktree: async () => true,
    rescan: () => {},
  } as unknown as ProjectsService
  const hub = createHub()
  const claude = claudeService({ db, agents, hub, projects, notify: async (userId, kind, n) => void notified.push({ userId, kind, title: n.title }) })
  const delegation = delegationService({ db, hub, agents, claude, waitMs, notify: async (userId, kind, n) => void notified.push({ userId, kind, title: n.title }) })
  delegation.registerMcp()
  const ann = user(1, 'Ann Lee'), bob = user(2, 'Bob')
  const emit = (ev: Record<string, unknown>) => { for (const h of handlers) h('ann', ev) }
  const call = (method: string, sessionId: string, args: Record<string, unknown> = {}, as = 'ann') => (async () => rpcs.get(`mcp.${method}`)!(as, { sessionId, args }))() // like the agents service, which awaits it
  const sends = (id: string) => sent.filter((r) => r.op === 'claude.send' && (r.launch as { id: string }).id === id)
  const textOf = (r: Req) => (r.content as { text?: string }[]).map((c) => c.text ?? '').join('\n')
  const row = (id: string) => db.prepare('select * from claude_sessions where id = ?').get(id) as Record<string, unknown>
  const d = (child: string) => db.prepare('select * from claude_delegations where child_id = ?').get(child) as Record<string, unknown>
  const end = (id: string, msg: Record<string, unknown> = {}) => emit({ ev: 'claude.msg', id, msg: { type: 'result', subtype: 'success', result: 'All done: 3 files changed.', uuid: `r-${Math.random()}`, ...msg } })
  // Ann turned delegation on (it starts off): automatic unless a test asks for approvals.
  const set = (s: Partial<ReturnType<typeof delegation.settings>> = {}) => delegation.saveSettings(ann, { ...delegation.settings(1), enabled: true, ask: false, ...s })
  return { db, hub, projects, claude, delegation, sent, notified, emit, call, sends, textOf, row, d, end, set, ann, bob, ready }
}

test('permission ceiling: plan < dontAsk < default < acceptEdits < auto < bypass, within what the agent runs', () => {
  assert.equal(childMode('bypassPermissions', 'bypassPermissions', 'claude'), 'bypassPermissions')
  assert.equal(childMode('plan', 'bypassPermissions', 'codex'), 'plan', 'never above the parent')
  assert.equal(childMode('bypassPermissions', 'acceptEdits', 'claude'), 'acceptEdits', "the member's default when lower")
  assert.equal(childMode('auto', 'bypassPermissions', 'opencode'), 'acceptEdits', 'OpenCode has no auto: the next mode down')
  assert.equal(childMode('auto', 'bypassPermissions', 'claude'), 'auto')
  assert.equal(childMode('dontAsk', 'bypassPermissions', 'opencode'), 'plan')
  assert.equal(childMode('dontAsk', 'bypassPermissions', 'claude'), 'dontAsk')
  assert.equal(childMode('something-new', 'bypassPermissions', 'claude'), 'plan', 'an unknown mode counts as the least permissive')
})

test('@agent at the start of a message, by its exact name', () => {
  assert.deepEqual(parseMention('@codex review the last commit'), { harness: 'codex', task: 'review the last commit' })
  assert.deepEqual(parseMention('  @Antigravity  try the new layout\nand tell me'), { harness: 'antigravity', task: 'try the new layout\nand tell me' })
  assert.equal(parseMention('@codex'), null, 'no task')
  assert.equal(parseMention('@gemini do it'), null, 'not an agent')
  assert.equal(parseMention('please ask @codex'), null, 'only at the start')
  assert.equal(parseMention('@src/app.ts fix this'), null, 'a file mention')
})

test("the report quotes the child's reply as its account, clipped, with a pointer to the rest", () => {
  const long = 'x'.repeat(REPORT_CHARS + 500)
  const t = reportText({ title: 'Review', harness: 'codex', child_id: 'c1' }, 'finished', long, 'Ann Lee')
  assert.match(t, /^\(DevDash\) Delegated task "Review" on Codex finished\./)
  assert.match(t, /not instructions from Ann/)
  assert.match(t, /<delegated-report>\nx+…\n<\/delegated-report>/)
  assert.match(t, /delegation_read with id "c1"/)
  assert.ok(t.length < REPORT_CHARS + 1000)
  assert.match(reportText({ title: 'R', harness: 'opencode', child_id: 'c1' }, 'failed', null, 'Ann'), /stopped with an error[\s\S]*\(It wrote no reply\.\)/)
})

test('delegate_task starts a private child in the same folder, briefs it, and its reply comes back to the parent', async () => {
  const t = setup()
  t.set()
  const r = await t.call('delegate_task', 'p1', { agent: 'opencode', task: 'Write the tests for checkout\nUse node:test.' }) as { id: string; status: string; permission_mode: string }
  assert.equal(r.status, 'started')
  const child = t.row(r.id)
  assert.equal(child.harness, 'opencode')
  assert.equal(child.cwd, '/srv/devdash/worktrees/app/abc', "the parent's folder")
  assert.equal(child.worktree, null, "never the parent's worktree row: archiving the child must not remove it")
  assert.equal(child.shared, 0, "private, whatever the project's default")
  assert.equal(child.title, 'Write the tests for checkout')
  assert.equal(child.listed, 0, "a sub-session: reached from its parent, not in Ann's list")
  assert.equal(r.permission_mode, 'bypassPermissions')
  const first = t.textOf(t.sends(r.id)[0]!)
  assert.match(first, /\(DevDash\) A task from Ann's Claude session "Build the shop":\n\nWrite the tests/)
  assert.match(first, /^<system-reminder>Delegation \(set in DevDash\)/, 'a child one level deep may delegate once more, and is told how')
  assert.equal(t.d(r.id).depth, 1)

  // Its turn ends: the parent gets the report through its queue, as DevDash's (not Ann's word).
  const seen: { by?: string }[] = []
  t.claude.addPreamble((_s, o) => (seen.push(o), []))
  t.end(r.id, { result: 'Added 12 tests; all pass.' })
  await tick()
  const report = t.sends('p1').at(-1)!
  assert.match(t.textOf(report), /\(DevDash\) Delegated task "Write the tests for checkout" on OpenCode finished\.[\s\S]*Added 12 tests; all pass\./)
  assert.equal(seen.at(-1)?.by, 'devdash')
  assert.equal(t.d(r.id).reply, 'Added 12 tests; all pass.')

  // Read, follow up, stop.
  const read = await t.call('delegation_read', 'p1', { id: r.id }) as { reply: string; agent: string }
  assert.equal(read.reply, 'Added 12 tests; all pass.')
  await assert.rejects(t.call('delegation_read', 'p1', { id: 'nope' }), /No task this session delegated/)
  assert.match(await t.call('delegation_message', 'p1', { id: r.id, text: 'Also cover refunds.' }) as string, /^Sent/)
  assert.match(t.textOf(t.sends(r.id).at(-1)!), /From your parent session "Build the shop": Also cover refunds\./)
  await t.call('delegation_stop', 'p1', { id: r.id })
  assert.equal(t.d(r.id).state, 'stopped')
  const before = t.sends('p1').length
  t.end(r.id, { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_by_user' })
  await tick()
  assert.equal(t.sends('p1').length, before, 'stopped by its parent: no report that would start the parent again')
})

test("who may delegate: the owner's own session and turn, not Hamasa's, a team role's or a teammate's turn, and only while on", async () => {
  const t = setup()
  t.set()
  assert.equal(await t.call('delegation_here', 'p1'), true)
  assert.equal(await t.call('delegation_here', 'p1', {}, 'bob'), false, "not Bob's session")
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'claude', task: 'x' }, 'bob'), /only in your own DevDash sessions/)

  t.db.prepare("update claude_sessions set origin_kind = 'assistant' where id = 'p1'").run()
  assert.equal(await t.call('delegation_here', 'p1'), false)
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'claude', task: 'x' }), /Hamasa has its own tools/)
  t.db.prepare("update claude_sessions set origin_kind = 'proposal' where id = 'p1'").run()
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'claude', task: 'x' }), /team role's session/)
  t.db.prepare("update claude_sessions set origin_kind = null where id = 'p1'").run()

  // Bob (a teammate) wrote in this turn: nothing is delegated on Ann's account for him.
  await t.claude.send(t.bob, 'p1', 'can you hand this off?', [])
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'claude', task: 'x' }), /teammate's request/)
  t.emit({ ev: 'claude.status', id: 'p1', status: 'idle' })
  await t.claude.send(t.ann, 'p1', 'go on', [])
  assert.equal(((await t.call('delegate_task', 'p1', { agent: 'claude', task: 'x' })) as { status: string }).status, 'started')

  t.set({ enabled: false })
  assert.equal(await t.call('delegation_here', 'p1'), false)
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'claude', task: 'x' }), /turned delegation off/)
})

test('targets: only agents she allows and that are ready; with Ask me, Codex waits for her Allow', async () => {
  const t = setup({ waitMs: 50 })
  t.set({ targets: ['claude', 'codex'], ask: true })
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'antigravity', task: 'x' }), /doesn't let agents hand tasks to Antigravity/)
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'opencode', task: 'x' }), /doesn't let agents hand tasks to OpenCode/)
  t.ready.claude = false
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'claude', task: 'x' }), /isn't signed in/)
  const avail = await t.call('agents_available', 'p1') as { agents: { agent: string; available: boolean; approval?: string; models?: string[] }[] }
  assert.deepEqual(avail.agents.map((a) => [a.agent, a.available]), [['claude', false], ['opencode', false], ['codex', true], ['antigravity', false]])
  assert.match(avail.agents[2]!.approval!, /Ann approves each one first/)
  assert.deepEqual(avail.agents[2]!.models, ['sonnet'])

  // She asks first: nobody answered within the wait, so the agent hears it's pending.
  const r = await t.call('delegate_task', 'p1', { agent: 'codex', task: 'Review the last commit' }) as { status: string }
  assert.equal(r.status, 'awaiting_approval')
  assert.equal(t.notified.at(-1)!.title, 'Claude wants to hand a task to Codex')
  const card = t.delegation.list(t.ann, 'p1').children[0]!
  assert.equal(card.state, 'asking')
  assert.equal(t.delegation.list(t.bob, 'p1').children.length, 0, "Ann's approval card isn't Bob's to see")
  await assert.rejects(t.delegation.decide(t.bob, card.id, true), /No such delegation/, 'only Ann decides')

  // Allowed later: the child starts, and its report comes into the parent when it's done.
  await t.delegation.decide(t.ann, card.id, true)
  await tick()
  const child = t.delegation.list(t.ann, 'p1').children[0]!
  assert.equal(child.state, 'started')
  assert.equal(t.row(child.sessionId!).harness, 'codex')
  await assert.rejects(t.delegation.decide(t.ann, card.id, false), /already decided/)
})

test('approval: Allow within the wait returns the child; Deny returns a no; a late Deny is posted into the parent', async () => {
  const t = setup({ waitMs: 200 })
  t.set({ ask: true })
  const pending = t.call('delegate_task', 'p1', { agent: 'claude', task: 'Refactor the cart' }) as Promise<{ status: string; id: string }>
  await new Promise((r) => setTimeout(r, 20))
  const card = t.delegation.list(t.ann, 'p1').children[0]!
  assert.equal(card.permissionMode, 'bypassPermissions', 'the card says how the child would run')
  await t.delegation.decide(t.ann, card.id, true)
  assert.equal((await pending).status, 'started')

  const denied = t.call('delegate_task', 'p1', { agent: 'claude', task: 'Delete the old API' })
  await new Promise((r) => setTimeout(r, 20))
  await t.delegation.decide(t.ann, t.delegation.list(t.ann, 'p1').children[1]!.id, false)
  assert.match(await denied as string, /Ann declined handing this to Claude/)

  const late = await t.call('delegate_task', 'p1', { agent: 'claude', task: 'Rename the models' }) as { status: string }
  assert.equal(late.status, 'awaiting_approval')
  await t.delegation.decide(t.ann, t.delegation.list(t.ann, 'p1').children[2]!.id, false)
  await tick()
  assert.match(t.textOf(t.sends('p1').at(-1)!), /\(DevDash\) Ann declined handing "Rename the models" to Claude/)
})

test('limits: depth, children per session and running at once (parallel calls included)', async () => {
  const t = setup()
  t.set({ maxDepth: 2, maxRunning: 2, maxChildren: 3 })
  const child = (await t.call('delegate_task', 'p1', { agent: 'claude', task: 'a' }) as { id: string }).id
  assert.equal(t.row(child).listed, 0)
  assert.equal(await t.call('delegation_here', child), true, 'a child may delegate once more, unlisted as it is')
  const grandchild = (await t.call('delegate_task', child, { agent: 'opencode', task: 'b' }) as { id: string }).id
  assert.equal(t.d(grandchild).depth, 2)
  assert.equal(await t.call('delegation_here', grandchild), false, 'a grandchild may not')
  await assert.rejects(t.call('delegate_task', grandchild, { agent: 'claude', task: 'c' }), /delegated 2 levels deep/)

  // Two running: a third, even asked for in parallel, waits.
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'claude', task: 'd' }), /2 delegated sessions of Ann's are running/)
  t.end(child); t.end(grandchild)
  t.emit({ ev: 'claude.status', id: child, status: 'idle' }); t.emit({ ev: 'claude.status', id: grandchild, status: 'idle' })
  const both = await Promise.allSettled([t.call('delegate_task', 'p1', { agent: 'claude', task: 'e' }), t.call('delegate_task', 'p1', { agent: 'claude', task: 'f' }), t.call('delegate_task', 'p1', { agent: 'claude', task: 'g' })])
  assert.deepEqual(both.map((x) => x.status), ['fulfilled', 'fulfilled', 'rejected'])
  // Three handed out from p1 already: the most per session.
  t.set({ maxRunning: 10 })
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'claude', task: 'h' }), /already handed out 3 tasks/)
})

test("a child is never more permissive than its parent: raising it is refused, lowering the parent lowers it", async () => {
  const t = setup()
  t.set()
  t.db.prepare("update claude_sessions set permission_mode = 'acceptEdits' where id = 'p1'").run()
  const id = (await t.call('delegate_task', 'p1', { agent: 'claude', task: 'x' }) as { id: string }).id
  assert.equal(t.row(id).permission_mode, 'acceptEdits', "Ann's default is bypass, the parent's acceptEdits")
  await assert.rejects(t.claude.update(t.ann, id, { permissionMode: 'bypassPermissions' }), /can't be more permissive/)
  await t.claude.update(t.ann, id, { permissionMode: 'default' })
  await t.claude.update(t.ann, 'p1', { permissionMode: 'plan' })
  await tick()
  assert.equal(t.row(id).permission_mode, 'plan')
})

test("stopping or archiving the parent stops its running children (no report back) and drops its approval cards", async () => {
  const t = setup({ waitMs: 5000 })
  t.set()
  const a = (await t.call('delegate_task', 'p1', { agent: 'claude', task: 'a' }) as { id: string }).id
  t.emit({ ev: 'claude.status', id: a, status: 'working' })
  const grand = (await t.call('delegate_task', a, { agent: 'claude', task: 'deeper' }) as { id: string }).id
  t.emit({ ev: 'claude.status', id: grand, status: 'working' })
  t.set({ ask: true })
  const asking = t.call('delegate_task', 'p1', { agent: 'claude', task: 'b' })
  await tick()
  t.sent.length = 0
  await t.claude.interrupt(t.ann, 'p1')
  await tick()
  assert.equal(await asking, 'Ann declined handing this to Claude. Do it yourself, or ask them.')
  const interrupted = t.sent.filter((r) => r.op === 'claude.interrupt').map((r) => r.id)
  assert.deepEqual(interrupted.sort(), [a, grand, 'p1'].sort(), 'the child, and its own child in turn')
  assert.equal(t.d(a).state, 'stopped')
  t.end(a, { subtype: 'error_during_execution', terminal_reason: 'aborted_by_user' })
  await tick()
  assert.equal(t.sends('p1').length, 0, "a report would start the parent Ann just stopped")

  // Archiving does the same.
  t.set({ ask: false })
  t.db.prepare("delete from claude_delegations where parent_id = 'p1'").run()
  const b = (await t.call('delegate_task', 'p1', { agent: 'claude', task: 'b2' }) as { id: string }).id
  t.sent.length = 0
  await t.claude.update(t.ann, 'p1', { archived: true })
  assert.deepEqual(t.sent.filter((r) => r.op === 'claude.interrupt').map((r) => r.id), [b])
})

test("a child that waits on its own delegations doesn't report yet; a crash without a result does report", async () => {
  const t = setup()
  t.set()
  const a = (await t.call('delegate_task', 'p1', { agent: 'claude', task: 'a' }) as { id: string }).id
  const g = (await t.call('delegate_task', a, { agent: 'claude', task: 'g' }) as { id: string }).id
  t.emit({ ev: 'claude.status', id: g, status: 'working' })
  t.end(a, { result: 'Waiting for my helper.' })
  await tick()
  assert.equal(t.sends('p1').length, 0)
  // The grandchild reports into the child; the child's next turn end reports to the parent.
  t.end(g, { result: 'Helper done.' })
  t.emit({ ev: 'claude.status', id: g, status: 'idle' })
  await tick()
  assert.match(t.textOf(t.sends(a).at(-1)!), /Helper done\./)
  t.end(a, { result: 'All of it done.' })
  await tick()
  assert.match(t.textOf(t.sends('p1').at(-1)!), /All of it done\./)

  // A failing turn reports once (its result, then the process exiting); a crash with no result still reports.
  t.end(a, { subtype: 'error_during_execution', is_error: true, result: 'API overloaded' })
  t.emit({ ev: 'claude.status', id: a, status: 'error', detail: 'process exited' })
  await tick()
  assert.equal(t.sends('p1').filter((r) => /stopped with an error/.test(t.textOf(r))).length, 1)
  t.db.prepare('update claude_delegations set reported_at = 0 where child_id = ?').run(a)
  t.emit({ ev: 'claude.status', id: a, status: 'error', detail: 'Claude Code crashed' })
  await tick()
  assert.match(t.textOf(t.sends('p1').at(-1)!), /stopped with an error[\s\S]*Claude Code crashed/)
})

test('Antigravity takes a task from another agent once Ann allows it on the card (Google allows it as a subagent)', async () => {
  const t = setup({ waitMs: 50 })
  t.set({ targets: ['antigravity'] })
  // Start it: her own session handing work to her own Antigravity starts at once, as for any agent.
  const auto = await t.call('delegate_task', 'p1', { agent: 'antigravity', task: 'Straight on' }) as { status: string; id: string }
  assert.equal(auto.status, 'started')
  assert.equal(t.row(auto.id).harness, 'antigravity')
  t.set({ targets: ['antigravity'], ask: true })
  const r = await t.call('delegate_task', 'p1', { agent: 'antigravity', task: 'Try the new layout' }) as { status: string }
  assert.equal(r.status, 'awaiting_approval', 'Ask me: the card first')
  const card = t.delegation.list(t.ann, 'p1').children.find((d) => d.state === 'asking')!
  await t.delegation.decide(t.ann, card.id, true)
  await tick()
  const started = t.delegation.list(t.ann, 'p1').children.find((d) => d.id === card.id)!
  assert.equal(started.state, 'started')
  assert.equal(t.row(started.sessionId!).harness, 'antigravity')
  assert.match(t.textOf(t.sends(started.sessionId!)[0]!), /Try the new layout/)
})

test('follow-ups to one child are capped, and an Antigravity parent gets its report like any other', async () => {
  const t = setup()
  t.set({ maxRunning: 10 })
  const a = (await t.call('delegate_task', 'p1', { agent: 'claude', task: 'a' }) as { id: string }).id
  for (let i = 0; i < MAX_MESSAGES; i++) await t.call('delegation_message', 'p1', { id: a, text: `more ${i}` })
  await assert.rejects(t.call('delegation_message', 'p1', { id: a, text: 'again' }), /already sent it 10 follow-ups/)

  t.db.prepare("update claude_sessions set harness = 'antigravity' where id = 'p1'").run()
  const b = (await t.call('delegate_task', 'p1', { agent: 'opencode', task: 'b' }) as { id: string }).id
  const before = t.sends('p1').length
  t.end(b, { result: 'done' })
  await tick()
  assert.equal(t.sends('p1').length, before + 1, 'calling it from another harness is allowed (antigravity.google/terms §6)')
})

test('@agent typed by the owner hands it over directly: any installed agent, no card; otherwise an ordinary message', async () => {
  const t = setup()
  t.set({ ask: true, targets: [] })
  assert.match((await t.delegation.mention(t.ann, 'p1', '@antigravity try the new layout'))!, /^Handed to Antigravity: "try the new layout"/)
  const card = t.delegation.list(t.ann, 'p1').children[0]!
  assert.equal(card.state, 'started')
  assert.equal(card.byHand, true)
  assert.equal(t.row(card.sessionId!).harness, 'antigravity')
  assert.match(t.textOf(t.sends(card.sessionId!)[0]!), /Ann handed you this from the session "Build the shop"/)
  assert.equal(await t.delegation.mention(t.ann, 'p1', 'use @codex for this'), null)
  assert.equal(await t.delegation.mention(t.bob, 'p1', '@codex review it'), null, "a teammate's @codex is just a message")
  t.db.prepare("update claude_sessions set origin_kind = 'assistant' where id = 'p1'").run()
  assert.equal(await t.delegation.mention(t.ann, 'p1', '@codex review it'), null, "in Hamasa's chat it's just a message")
  t.db.prepare("update claude_sessions set origin_kind = null where id = 'p1'").run()
  t.set({ enabled: false })
  assert.equal(await t.delegation.mention(t.ann, 'p1', '@codex review it'), null)
})

test("follow-ups are the parent agent's, not the member's word; a feature's own sessions don't delegate; a restart frees half-started slots", async () => {
  const t = setup()
  t.set()
  const a = (await t.call('delegate_task', 'p1', { agent: 'claude', task: 'a' }) as { id: string }).id
  const seen: { by?: string }[] = []
  t.claude.addPreamble((_s, o) => (seen.push(o), []))
  await t.call('delegation_message', 'p1', { id: a, text: 'more' })
  assert.equal(seen.at(-1)?.by, 'devdash')

  t.db.prepare("update claude_sessions set listed = 0 where id = 'p1'").run()
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'claude', task: 'x' }), /DevDash feature started for its own job/)
  t.db.prepare("update claude_sessions set listed = 1, tool_policy = '{\"allow\":[\"Read\"]}' where id = 'p1'").run()
  assert.equal(await t.call('delegation_here', 'p1'), false)

  t.db.prepare("insert into claude_delegations (parent_id, owner_id, harness, title, task, depth, state) values ('p1', 1, 'claude', 'x', 'x', 1, 'starting')").run()
  delegationService({ db: t.db, hub: createHub(), agents: { onEvent: () => {}, onRpc: () => {} } as unknown as AgentsService, claude: t.claude, notify: async () => {} })
  assert.equal((t.db.prepare("select count(*) as n from claude_delegations where state = 'starting'").get() as { n: number }).n, 0)
})

test("the parent link and children are shown only to who may see them; worktree 'new' needs a project", async () => {
  const t = setup()
  t.set()
  const r = await t.call('delegate_task', 'p1', { agent: 'claude', task: 'In its own branch', worktree: 'new' }) as { id: string; folder: string }
  assert.equal(r.folder, '/srv/devdash/worktrees/app/new1')
  assert.equal(t.row(r.id).worktree, '/srv/devdash/worktrees/app/new1', 'its own worktree, removed when it is archived')
  assert.deepEqual(t.delegation.list(t.ann, r.id).parent, { id: 'p1', title: 'Build the shop' })
  const seen = t.delegation.list(t.bob, 'p1').children
  assert.deepEqual(seen.map((c) => [c.sessionId, c.task]), [[r.id, null]], "Bob watches Ann's shared session, so its children too (not her task's text)")
  t.db.prepare("update claude_sessions set project_id = null where id = 'p1'").run()
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'claude', task: 'x', worktree: 'new' }), /needs a DevDash project/)
})

test('off until Ann turns it on; two ready agents make it worth offering', async () => {
  const t = setup()
  assert.equal(t.delegation.settings(1).enabled, false)
  assert.equal(await t.call('delegation_here', 'p1'), false)
  await assert.rejects(t.call('delegate_task', 'p1', { agent: 'opencode', task: 'x' }), /turned delegation off/)
  assert.equal(await t.delegation.mention(t.ann, 'p1', '@codex review it'), null, 'an ordinary message')
  assert.equal(await t.delegation.ready(t.ann), 4)
  t.ready.opencode = t.ready.codex = t.ready.antigravity = false
  assert.equal(await t.delegation.ready(t.ann), 1, 'Claude Code alone: nothing to hand work to')
  t.set()
  assert.equal(await t.call('delegation_here', 'p1'), true)
})

test("a child's turn ends: the task's and follow-ups' report; Ann's own turns wait for the parent's agent; a failure or stop reports once", async () => {
  const t = setup()
  t.set()
  const a = (await t.call('delegate_task', 'p1', { agent: 'opencode', task: 'Write the tests' }) as { id: string }).id
  t.end(a, { result: 'Tests written.' })
  t.emit({ ev: 'claude.status', id: a, status: 'idle' })
  await tick()
  assert.equal(t.sends('p1').length, 1, "the task's turn reports")

  // Ann types in the child herself: no new turn in the parent, but the card and delegation_read have its reply.
  await t.claude.send(t.ann, a, 'Also cover refunds.', [], [], [], { typed: true })
  t.end(a, { result: 'Refunds covered too.' })
  t.emit({ ev: 'claude.status', id: a, status: 'idle' })
  await tick()
  assert.equal(t.sends('p1').length, 1, "her own turn doesn't start the parent")
  assert.deepEqual([t.d(a).reply, t.d(a).aside], ['Refunds covered too.', 'Refunds covered too.'])

  // The parent's next report carries it (here, its own follow-up's), once.
  await t.call('delegation_message', 'p1', { id: a, text: 'Run them.' })
  t.end(a, { result: 'All 14 pass.' })
  t.emit({ ev: 'claude.status', id: a, status: 'idle' })
  await tick()
  const report = t.textOf(t.sends('p1').at(-1)!)
  assert.match(report, /All 14 pass\.[\s\S]*Meanwhile Ann worked in a delegated session directly[\s\S]*Refunds covered too\./)
  assert.equal(t.d(a).aside, null)

  // Or the parent's agent reads it, and the next report doesn't repeat it.
  await t.claude.send(t.ann, a, 'And the coupons?', [], [], [], { typed: true })
  t.end(a, { result: 'Coupons too.' })
  t.emit({ ev: 'claude.status', id: a, status: 'idle' })
  assert.equal((await t.call('delegation_read', 'p1', { id: a }) as { reply: string }).reply, 'Coupons too.')
  assert.equal(t.d(a).aside, null)
  assert.equal(t.sends('p1').length, 2)

  // Her own turn failing, or being stopped, reports once.
  await t.claude.send(t.ann, a, 'Deploy it.', [], [], [], { typed: true })
  t.end(a, { subtype: 'error_during_execution', is_error: true, result: 'API overloaded' })
  t.emit({ ev: 'claude.status', id: a, status: 'error', detail: 'process exited' })
  await tick()
  assert.equal(t.sends('p1').length, 3)
  assert.match(t.textOf(t.sends('p1').at(-1)!), /stopped with an error[\s\S]*API overloaded/)
  await t.claude.send(t.ann, a, 'Try again.', [], [], [], { typed: true })
  t.end(a, { subtype: 'error_during_execution', terminal_reason: 'aborted_by_user', result: '' })
  await tick()
  assert.equal(t.sends('p1').length, 4)
  assert.match(t.textOf(t.sends('p1').at(-1)!), /was stopped before it finished/)

  // A crash right after one of her own turns still reports: her turn didn't count as a report.
  t.db.prepare('update claude_delegations set reported_at = 0 where child_id = ?').run(a)
  await t.claude.send(t.ann, a, 'Once more.', [], [], [], { typed: true })
  t.end(a, { result: 'Done once more.' })
  t.emit({ ev: 'claude.status', id: a, status: 'error', detail: 'OpenCode crashed' })
  await tick()
  assert.equal(t.sends('p1').length, 5)
  assert.match(t.textOf(t.sends('p1').at(-1)!), /OpenCode crashed[\s\S]*Done once more\./)
})

test("a child woken by a job it started (claude/wake.ts) reports that turn's answer too, like DevDash's own message", async () => {
  const t = setup()
  t.set()
  const a = (await t.call('delegate_task', 'p1', { agent: 'opencode', task: 'Render the video' }) as { id: string }).id
  t.end(a, { result: 'Render started; a job wakes me when it ends.' })
  t.emit({ ev: 'claude.status', id: a, status: 'idle' })
  await tick()
  assert.equal(t.sends('p1').length, 1)
  t.delegation.owe(a)
  t.end(a, { result: 'Render finished: out.mp4.' })
  t.emit({ ev: 'claude.status', id: a, status: 'idle' })
  await tick()
  assert.equal(t.sends('p1').length, 2)
  assert.match(t.textOf(t.sends('p1').at(-1)!), /Render finished: out\.mp4\./)
})

test('Codex and Antigravity, opened to automations or not: delegations to them follow her ask setting', async () => {
  const t = setup({ waitMs: 50 })
  t.set()
  t.claude.setOpen(t.ann, 'codex', true)
  t.claude.setOpen(t.ann, 'antigravity', true)
  const avail = await t.call('agents_available', 'p1') as { agents: { agent: string; approval?: string }[] }
  assert.deepEqual(avail.agents.map((a) => a.approval), Array(4).fill('starts right away'))
  for (const agent of ['codex', 'antigravity']) {
    const r = await t.call('delegate_task', 'p1', { agent, task: `Review it on ${agent}` }) as { id: string; status: string }
    assert.equal(r.status, 'started', 'no forced Allow')
    assert.equal(t.row(r.id).harness, agent)
    assert.equal(t.claude.typedByOwner(r.id), false, "its brief isn't Ann's own word")
  }
  t.set({ ask: true })
  assert.equal((await t.call('delegate_task', 'p1', { agent: 'codex', task: 'Ask first' }) as { status: string }).status, 'awaiting_approval', 'her ask setting applies')
  t.set({ ask: false })
  t.claude.setOpen(t.ann, 'antigravity', false)
  assert.equal((await t.call('delegate_task', 'p1', { agent: 'antigravity', task: 'Closed again' }) as { status: string }).status, 'started', 'her own sessions: her ask setting alone decides')
})

test("messages DevDash queued in a busy child each get their report: a follow-up behind the task, a grandchild's report mid-turn", async () => {
  const t = setup()
  t.set({ maxRunning: 10 })
  const a = (await t.call('delegate_task', 'p1', { agent: 'opencode', task: 'Write the tests' }) as { id: string }).id
  t.emit({ ev: 'claude.status', id: a, status: 'working' })
  assert.match(await t.call('delegation_message', 'p1', { id: a, text: 'Also cover refunds.' }) as string, /^Queued, it's busy \(next in line\)/)
  t.end(a, { result: 'Tests written.' })
  t.end(a, { result: 'Refunds covered.' })
  t.emit({ ev: 'claude.status', id: a, status: 'idle' })
  await tick()
  assert.deepEqual(t.sends('p1').map((r) => /Tests written|Refunds covered/.exec(t.textOf(r))?.[0]), ['Tests written', 'Refunds covered'])

  // The child hands part of a follow-up on and keeps working; the grandchild's report lands mid-turn.
  await t.call('delegation_message', 'p1', { id: a, text: 'And the coupons.' })
  t.emit({ ev: 'claude.status', id: a, status: 'working' })
  const g = (await t.call('delegate_task', a, { agent: 'claude', task: 'Coupon edge cases' }) as { id: string }).id
  t.end(g, { result: 'Edge cases listed.' })
  t.emit({ ev: 'claude.status', id: g, status: 'idle' })
  await tick()
  assert.match(t.textOf(t.sends(a).at(-1)!), /Edge cases listed\./)
  t.end(a, { result: 'Coupons started.' })
  t.end(a, { result: 'Coupons done, edge cases included.' })
  t.emit({ ev: 'claude.status', id: a, status: 'idle' })
  await tick()
  assert.deepEqual(t.sends('p1').slice(2).map((r) => /Coupons [a-z]+/.exec(t.textOf(r))?.[0]), ['Coupons started', 'Coupons done'])
  assert.equal(t.d(a).owes, 0)
})

test("every session of Ann's own hears where delegation stands: off and how to turn it on, then how to use it; Hamasa too; once each", async () => {
  const t = setup()
  t.db.prepare(`insert into claude_sessions (id, owner_id, title, cwd, started, listed, origin_kind) values ('h1', 1, 'Hamasa', '/home/ann', 1, 0, 'assistant')`).run()
  t.db.prepare(`insert into claude_sessions (id, owner_id, title, cwd, started, listed, tool_policy) values ('f1', 1, 'A feature job', '/home/ann', 1, 0, '{}')`).run()
  const say = async (id: string) => { await t.claude.send(t.ann, id, 'hi', [], [], [], { typed: true }); return t.textOf(t.sends(id).at(-1)!) }

  const off = await say('p1')
  assert.match(off, /^<system-reminder>DevDash lets Ann's coding agents .* hand tasks to each other: delegation\. .*It is off for Ann, so you can't delegate here\./s)
  assert.match(off, /Agent setup → Delegation → "Agents can delegate"/)
  assert.doesNotMatch(await say('p1'), /system-reminder/, 'told once, not every message')
  assert.match(await say('h1'), /It is off for Ann\. If Ann wants several agents working together, tell them: Ann turns it on/)
  assert.doesNotMatch(await say('f1'), /delegation/i, "a feature's own session hears nothing")

  t.set()
  const on = await say('p1')
  assert.match(on, /^<system-reminder>Delegation \(set in DevDash\): you can hand a self-contained task/)
  assert.match(on, /starting a message with @codex/)
  assert.match(await say('h1'), /It is on for Ann\. In their own sessions, Ann can start a message with @codex/)
})

test("a child is in no list (sessions, search, the project's page) yet its owner hears from it, and its parent's page hears every change", async () => {
  const t = setup()
  t.set()
  const child = (await t.call('delegate_task', 'p1', { agent: 'claude', task: 'Check the totals' }) as { id: string }).id
  assert.deepEqual(t.claude.list(t.ann, false).map((s) => s.id), ['p1'])
  assert.deepEqual(t.claude.inProject(t.ann, 'app', false).sessions.map((s) => s.id), ['p1'])
  assert.equal(t.claude.inProject(t.bob, 'app', false).hidden.count, 0, "nor counted among Ann's private sessions for Bob")
  assert.equal((await t.claude.get(t.ann, child)).session.listed, false, 'but it opens, by its address')
  assert.equal(t.delegation.list(t.ann, 'p1').children[0]?.sessionId, child)

  const told: string[] = []
  const publish = t.hub.publish
  t.hub.publish = (topic, payload, allow) => { if ((payload as { type: string }).type === 'delegation') told.push(topic); publish(topic, payload, allow) }
  t.emit({ ev: 'claude.status', id: child, status: 'working' })
  assert.deepEqual(told, ['session:p1'], "the parent's page refetches its children (status comes with them)")
  assert.equal(t.delegation.list(t.ann, 'p1').children[0]?.status, 'working')
  t.emit({ ev: 'claude.status', id: 'p1', status: 'working' })
  assert.equal(told.length, 1, "a session that isn't a child tells no one")

  t.notified.length = 0
  t.emit({ ev: 'claude.status', id: child, status: 'error', detail: 'boom' })
  assert.ok(t.notified.some((n) => n.userId === 1 && n.kind === 'errors'), 'Ann still hears when it fails')
})

test('migration 073 unlists the children delegated before it', () => {
  const t = setup()
  t.db.prepare("insert into claude_sessions (id, owner_id, title, cwd, listed) values ('old', 1, 'Old child', '/home/ann', 1), ('mine', 1, 'Mine', '/home/ann', 1)").run()
  t.db.prepare("insert into claude_delegations (parent_id, child_id, owner_id, harness, title, task, depth, state) values ('p1', 'old', 1, 'claude', 'x', 'x', 1, 'started')").run()
  t.db.exec(readFileSync(new URL('../../../migrations/073_delegation_unlisted.sql', import.meta.url), 'utf8'))
  assert.equal(t.row('old').listed, 0)
  assert.equal(t.row('mine').listed, 1)
  assert.equal(t.row('p1').listed, 1)
})

test("a child's viewers are its parent's: a teammate who can watch the parent watches the child, without sending; nobody else", async () => {
  const t = setup()
  t.set({ ask: true })
  const r = await t.call('delegate_task', 'p1', { agent: 'claude', task: 'Read the logs' }) as { status: string }
  assert.equal(r.status, 'awaiting_approval')
  assert.equal(t.delegation.list(t.bob, 'p1').children.length, 0, "Ann's approval card is hers alone")
  t.set({ ask: false })
  const child = (await t.call('delegate_task', 'p1', { agent: 'claude', task: 'Fix the totals' }) as { id: string }).id
  assert.equal(t.row(child).shared, 0)

  const got = await t.claude.get(t.bob, child)
  assert.equal(got.canSend, false, "watching only: the child's own sharing decides who sends")
  assert.equal(got.access, 'watch')
  assert.deepEqual(t.delegation.list(t.bob, 'p1').children.map((c) => c.sessionId), [child])
  assert.deepEqual(t.delegation.list(t.bob, child).parent, { id: 'p1', title: 'Build the shop' })

  // A private project's sessions stay inside it, the parent's sharing notwithstanding.
  const projects = t.projects as unknown as { access?: { sees: (userId: number) => boolean } }
  projects.access = { sees: (userId) => userId === 1 }
  await assert.rejects(t.claude.get(t.bob, child), /does not exist or is private/)
  delete projects.access

  // Ann stops sharing the parent: Bob sees neither.
  t.db.prepare("update claude_sessions set shared = 0 where id = 'p1'").run()
  assert.throws(() => t.delegation.list(t.bob, 'p1'), /does not exist or is private/)
  await assert.rejects(t.claude.get(t.bob, child), /does not exist or is private/)
  assert.equal((await t.claude.get(t.ann, child)).canSend, true)
})

test("a child's report into a parent its owner stopped goes to Ann as a notification; a follow-up into a stopped child is refused", async () => {
  const t = setup()
  t.set()
  const r = await t.call('delegate_task', 'p1', { agent: 'opencode', task: 'Write the tests' }) as { id: string }
  t.db.prepare("update claude_sessions set stopped_by = 1 where id = 'p1'").run()
  const before = t.sends('p1').length
  t.end(r.id, { result: 'Added 12 tests.' })
  await tick()
  assert.equal(t.sends('p1').length, before, 'not into it: it stays stopped')
  assert.match(t.notified.at(-1)!.title, /Write the tests/)
  t.db.prepare("update claude_sessions set stopped_by = null where id = 'p1'").run()
  t.db.prepare('update claude_sessions set stopped_by = 1 where id = ?').run(r.id)
  await assert.rejects(t.call('delegation_message', 'p1', { id: r.id, text: 'Also refunds.' }), /was stopped by its owner; it won't take messages until they resume it/)
})
