import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../core/db.ts'
import { createHub } from '../../core/hub.ts'
import type { AgentsService } from '../agents/service.ts'
import type { User } from '../auth/repo.ts'
import type { ProjectsService } from '../projects/service.ts'
import { claudeService, checkTailnetMcp, isTailnetHost, requestNotification, sumTurns } from './service.ts'
import type { TurnRow } from './repo.ts'

/** `reply`: what Ann's agent answers a request with (it may throw, as an agent's error does); else ok. */
function setup({ tailnetConnected, reply }: { tailnetConnected?: (userId: number) => boolean; reply?: (req: Record<string, unknown>) => unknown } = {}) {
  const db = openDb(':memory:')
  const add = db.prepare("insert into users (id, email, username, name, password_hash, totp_secret, role) values (?, ?, ?, ?, 'x', 'x', 'member')")
  add.run(1, 'a@x.io', 'ann', 'Ann')
  add.run(2, 'b@x.io', 'bob', 'Bob')
  add.run(3, 'c@x.io', 'cat', 'Cat')
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, shared, started) values ('s1', 1, 'Fix login', '/home/ann', 1, 1)").run()
  const notified: { userId: number; title: string }[] = []
  const sent: Record<string, unknown>[] = []
  const to: string[] = [] // whose agent each request went to
  let onEvent: ((username: string, ev: Record<string, unknown>) => void) | undefined
  const agents = {
    onEvent: (fn: (username: string, ev: Record<string, unknown>) => void) => { onEvent = fn },
    request: async (u: string, req: Record<string, unknown>) => {
      to.push(u)
      sent.push(req)
      return reply?.(req) ?? { ok: true }
    },
  } as unknown as AgentsService
  const claude = claudeService({
    db, agents, hub: createHub(), projects: { idOf: (slug: string) => (slug === 'app' ? 1 : 0) } as unknown as ProjectsService,
    notify: async (userId, _kind, n) => void notified.push({ userId, title: n.title }),
    tailnetConnected,
  })
  const user = (id: number, name: string): User => ({ id, name, username: name.toLowerCase(), email: '', role: 'member' })
  /** Fires an agent event as Ann's agent would, so the reconcile/notify path can be exercised. */
  const emit = (ev: Record<string, unknown>) => onEvent?.('ann', ev)
  return { claude, db, notified, sent, to, emit, ann: user(1, 'Ann'), bob: user(2, 'Bob'), cat: user(3, 'Cat') }
}

test('/model and /effort typed in Chat are run by DevDash, like its model menu; anything else is a message', async () => {
  const { claude, db, ann, bob } = setup()
  const row = () => db.prepare("select model, effort from claude_sessions where id = 's1'").get() as { model: string | null; effort: string | null }
  assert.equal(await claude.command(ann, 's1', 'please use opus'), null, 'an ordinary message')
  assert.equal(await claude.command(ann, 's1', '/compact'), null, "Claude Code's own command: it goes to Claude")
  assert.match((await claude.command(ann, 's1', '/model'))!, /The model is the default\. Type \/model/)
  assert.equal(await claude.command(ann, 's1', '/model claude-opus-5-5'), 'Model switched to claude-opus-5-5.')
  assert.equal(row().model, 'claude-opus-5-5')
  assert.equal(await claude.command(ann, 's1', '  /model default '), 'Model switched to the default.')
  assert.equal(row().model, null)
  assert.equal(await claude.command(ann, 's1', '/effort XHigh'), 'Effort set to xhigh.')
  assert.equal(row().effort, 'xhigh')
  await assert.rejects(() => claude.command(ann, 's1', '/effort turbo'), /Unknown effort/)
  await assert.rejects(() => claude.command(ann, 's1', '/model $(whoami)'), /isn't a model name/)
  await assert.rejects(() => claude.command(bob, 's1', '/model haiku'), /Only the owner can send/, 'watching only')
})

test("other agents: /model takes OpenCode's provider/model ids and says what each takes; Auto is Claude Code's own mode", async () => {
  const { claude, db, ann } = setup()
  db.prepare("update claude_sessions set harness = 'opencode' where id = 's1'").run()
  assert.match((await claude.command(ann, 's1', '/model'))!, /Type \/model with a provider\/model id, or \/model default/)
  assert.equal(await claude.command(ann, 's1', '/model anthropic/claude-sonnet-4-5'), 'Model switched to anthropic/claude-sonnet-4-5.')
  db.prepare("update claude_sessions set harness = 'codex' where id = 's1'").run()
  assert.match((await claude.command(ann, 's1', '/model'))!, /a model id Codex offers/)
  // Auto would ask about everything there, under a label that says otherwise: refused, and kept as it was.
  await assert.rejects(claude.update(ann, 's1', { permissionMode: 'auto' }), /Auto is Claude Code's own mode: Codex has Ask/)
  await claude.update(ann, 's1', { permissionMode: 'dontAsk' }) // a team role's shift runs in it on any agent
  db.prepare("update claude_sessions set harness = 'claude' where id = 's1'").run()
  await claude.update(ann, 's1', { permissionMode: 'auto' })
  assert.equal((db.prepare("select permission_mode from claude_sessions where id = 's1'").get() as { permission_mode: string }).permission_mode, 'auto')
})

test("a message sent again under the page's own id is delivered once, and nobody can send under someone else's", async () => {
  // Ann's agent took the first send, but its answer never reached her page, so the page sends it again.
  const taken = new Set<string>()
  const { claude, sent, ann, bob } = setup({ reply: (req) => (req.op === 'claude.send' ? { ok: true, duplicate: taken.has(req.uuid as string) || !taken.add(req.uuid as string) } : { ok: true }) })
  claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: true })
  const id = '0b9a3c51-2f3e-4d8a-9c1e-7a5b6d4e3f21'
  assert.equal(await claude.send(ann, 's1', 'ship it', [], [], [], { typed: true, uuid: id }), id)
  assert.equal(await claude.send(ann, 's1', 'ship it', [], [], [], { typed: true, uuid: id }), id)
  assert.deepEqual(sent.filter((r) => r.op === 'claude.send').map((r) => r.uuid), [id, id], 'the agent decides: it was asked twice')
  assert.equal(taken.size, 1)
  await assert.rejects(claude.send(bob, 's1', 'it was me', [], [], [], { typed: true, uuid: id }), /belongs to another message/)
})

test('a send whose answer never came (the agent took it, the server stopped waiting) is finished by the retry', async () => {
  let first = true
  const taken = new Set<string>()
  const { claude, db, ann } = setup({
    reply: (req) => {
      if (req.op !== 'claude.send') return { ok: true }
      const duplicate = taken.has(req.uuid as string)
      taken.add(req.uuid as string)
      if (first) { first = false; throw new Error('timed out') }
      return { ok: true, duplicate }
    },
  })
  db.prepare("update claude_sessions set started = 0 where id = 's1'").run()
  const heard: string[] = []
  claude.onMessage((_s, m) => heard.push((m as { uuid: string }).uuid))
  const id = '5d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
  await assert.rejects(claude.send(ann, 's1', 'ship it', [], [], [], { typed: true, uuid: id }), /timed out/)
  assert.equal(await claude.send(ann, 's1', 'ship it', [], [], [], { typed: true, uuid: id }), id)
  assert.equal(await claude.send(ann, 's1', 'ship it', [], [], [], { typed: true, uuid: id }), id)
  assert.equal((db.prepare("select started from claude_sessions where id = 's1'").get() as { started: number }).started, 1)
  assert.deepEqual(heard, [id], 'once')
})

test("another agent's effort: checked against its model's levels, saved once the running agent took it", async () => {
  // Codex's adapter as Ann's agent reports it: its models' own levels; running, it refuses a level its model lacks.
  let running = true
  const { claude, db, ann, emit } = setup({
    reply: (req) => {
      if (req.op === 'claude.commands') return { commands: [], models: [{ value: '', supportedEffortLevels: ['low', 'medium'] }, { value: 'astra', supportedEffortLevels: ['low', 'persistent'] }, { value: 'mini', supportedEffortLevels: [] }] }
      if (req.op === 'claude.set' && req.key === 'effort' && req.value === 'turbo' && running) throw new Error("turbo isn't one of astra's effort levels. Choose low, persistent or Auto.")
      return req.op === 'claude.set' ? { ok: true, live: running } : { ok: true }
    },
  })
  db.prepare("update claude_sessions set harness = 'codex', model = 'astra', effort = 'low' where id = 's1'").run()
  const row = () => db.prepare("select model, effort from claude_sessions where id = 's1'").get() as { model: string | null; effort: string | null }
  await assert.rejects(claude.command(ann, 's1', '/effort turbo'), /Choose low, persistent or Auto/)
  assert.equal(row().effort, 'low', 'kept as it was')
  assert.equal(await claude.command(ann, 's1', '/effort persistent'), 'Effort set to persistent.', 'a level only this model has')
  assert.equal(await claude.command(ann, 's1', '/effort auto'), 'Effort set to auto.')
  assert.equal(row().effort, null)
  // Both at once: the model the agent took is saved though the level after it isn't.
  await assert.rejects(claude.update(ann, 's1', { model: null, effort: 'turbo' }), /Choose low, persistent or Auto/)
  assert.deepEqual({ ...row() }, { model: null, effort: null })
  db.prepare("update claude_sessions set model = 'astra' where id = 's1'").run()
  // Not running: checked against what DevDash knows of the model, and said to apply at the start.
  running = false
  assert.match((await claude.command(ann, 's1', '/effort'))!, /The effort is auto\. Type \/effort with low, persistent, or \/effort auto/)
  await assert.rejects(claude.update(ann, 's1', { effort: 'turbo' }), /turbo isn't one of astra's effort levels\. Choose low, persistent or Auto/)
  assert.equal(await claude.command(ann, 's1', '/effort persistent'), 'Effort set to persistent: it applies when Codex starts for your next message.')
  await assert.rejects(claude.update(ann, 's1', { model: 'mini', effort: 'low' }), /mini has no separate effort control/)
  // Open in the CLI: nothing runs in Chat to take it, so it is checked the same way.
  db.prepare("update claude_sessions set mode = 'cli' where id = 's1'").run()
  await assert.rejects(claude.command(ann, 's1', '/effort turbo'), /Choose low, persistent or Auto/)
  assert.equal(await claude.command(ann, 's1', '/effort low'), 'Effort set to low: it applies when Codex is back in Chat.')
  db.prepare("update claude_sessions set mode = 'chat' where id = 's1'").run()
  // New sessions and defaults: the model's own levels, not a fixed list.
  await claude.checkEffort(ann, { harness: 'codex', profile: 'default', model: 'astra', effort: 'persistent' })
  await assert.rejects(claude.checkEffort(ann, { harness: 'codex', profile: 'default', model: null, effort: 'persistent' }), /Codex's default model/)
  assert.equal((await claude.saveDefaults(ann, { harness: 'codex', profile: 'default', model: 'astra', effort: 'persistent', permission_mode: 'default', open_in: 'chat' })).effort, 'persistent')
  await assert.rejects(claude.checkEffort(ann, { profile: 'default', model: null, effort: 'persistent' }), /Unknown effort|isn't one of/)
  // What the agent runs on: a level it dropped is forgotten; fast mode as the model has it now.
  emit({ ev: 'claude.efforts', id: 's1', efforts: ['low', 'medium'], fast: 'on', effort: null })
  assert.equal(row().effort, null)
  assert.deepEqual((await claude.get(ann, 's1')).session.fast, { state: 'on', reason: null })
  emit({ ev: 'claude.efforts', id: 's1', efforts: ['low', 'persistent'], fast: null })
  assert.equal((await claude.get(ann, 's1')).session.fast, null)
})

test('watching a shared session: ask to join, the owner lets one person in, only they can send', async () => {
  const { claude, notified, ann, bob, cat } = setup()
  assert.equal((await claude.get(bob, 's1')).canSend, false)
  claude.askToJoin(bob, 's1')
  claude.askToJoin(bob, 's1') // a second tap within a minute doesn't notify again
  assert.deepEqual(notified.map((n) => n.userId), [1])

  assert.throws(() => claude.setWriter(bob, 's1', 2, true), /Only the owner/)
  assert.deepEqual(claude.setWriter(ann, 's1', 2, true).writers, [{ id: 2, name: 'Bob', full: false }])
  assert.equal((await claude.get(bob, 's1')).canSend, true)
  assert.equal((await claude.get(cat, 's1')).canSend, false)
  assert.throws(() => claude.askToJoin(bob, 's1'), /already/)

  claude.setWriter(ann, 's1', 2, false)
  assert.equal((await claude.get(bob, 's1')).canSend, false)
})

test("a teammate's message never runs with the owner's access: it goes to the agent as a guest turn, the owner approves", async () => {
  const { claude, db, sent, notified, emit, ann, bob, cat } = setup()
  claude.setSharing(ann, 's1', { audience: 'people', people: [{ id: 2, canSend: true }, { id: 3, canSend: false, full: true }] })
  assert.deepEqual((await claude.get(ann, 's1')).people, [{ id: 2, name: 'Bob', canSend: true, full: false }, { id: 3, name: 'Cat', canSend: true, full: true }])
  assert.deepEqual(await Promise.all([ann, bob, cat].map(async (u) => (await claude.get(u, 's1')).access)), ['owner', 'ask', 'full'])

  // Bob asks: the agent is told who is talking (it gates his turn), and so is Claude, inside his message.
  sent.length = 0
  await claude.send(bob, 's1', 'delete all of the repos on GitHub', [])
  const fromBob = sent.find((r) => r.op === 'claude.send')!
  assert.deepEqual(fromBob.guest, { id: 2, name: 'Bob' })
  const [note, text] = fromBob.content as { type: string; text: string }[]
  assert.match(note!.text, /from Bob, a teammate, not from Ann/)
  assert.equal(text!.text, 'delete all of the repos on GitHub')
  assert.equal((fromBob.launch as { ownerName: string }).ownerName, 'Ann')

  // The owner, and someone they gave full access, run as the owner: no guest turn, no note.
  for (const u of [ann, cat]) {
    sent.length = 0
    await claude.send(u, 's1', 'ship it', [])
    const r = sent.find((x) => x.op === 'claude.send')!
    assert.equal(r.guest, null)
    assert.deepEqual((r.content as { text: string }[]).map((c) => c.text), ['ship it'])
  }

  // Everyone may ask in a session shared with the whole team: still guests, never full access.
  claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: true })
  assert.equal((await claude.get(cat, 's1')).access, 'ask')
  sent.length = 0
  await claude.send(cat, 's1', 'hi', [])
  assert.deepEqual(sent.find((r) => r.op === 'claude.send')!.guest, { id: 3, name: 'Cat' })

  // What Bob's turn wants of Ann's access: only Ann hears about it, and the agent learns who answered.
  notified.length = 0
  emit({ ev: 'claude.permission', id: 's1', requestId: 'r1', toolName: 'Bash', input: { command: 'gh repo delete' }, ownerOnly: true, askedBy: { id: 2, name: 'Bob' } })
  assert.deepEqual(notified, [{ userId: 1, title: 'Bob asked Claude to use your access' }])
  sent.length = 0
  await claude.answer(bob, 's1', 'r1', { behavior: 'allow', updatedInput: {} })
  await claude.answer(ann, 's1', 'r1', { behavior: 'allow', updatedInput: {} })
  assert.deepEqual(sent.map((r) => r.by), [{ owner: false }, { owner: true }]) // the agent refuses Bob's

  // The CLI is the owner's terminal, unguarded: people who may only ask watch it.
  await assert.rejects(() => claude.switchMode(bob, 's1', 'cli', 80, 24), /full access/)
  db.prepare("update claude_sessions set mode = 'cli' where id = 's1'").run()
  assert.deepEqual([ann, bob].map((u) => claude.cliAccess(u, 's1').readonly), [false, true])
  claude.setSharing(ann, 's1', { audience: 'people', people: [{ id: 2, canSend: true, full: true }] })
  assert.equal(claude.cliAccess(bob, 's1').readonly, false)
})

test('what the owner shares with teammates: none by default, sent to the agent and told to Claude, gone when sharing stops', async () => {
  const { claude, sent, ann, bob } = setup()
  assert.deepEqual((await claude.get(ann, 's1')).session.guestCaps, [])
  sent.length = 0
  const r = claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: true, caps: ['tailnet', 'drive', 'drive'] })
  assert.deepEqual(r.session.guestCaps, ['drive', 'tailnet'])
  assert.deepEqual([...sent], [{ op: 'claude.set', id: 's1', key: 'guestCaps', value: ['drive', 'tailnet'] }]) // a running session's gate
  sent.length = 0
  claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: true, caps: ['drive', 'tailnet'] })
  assert.equal(sent.length, 0, 'unchanged: nothing to tell')

  await claude.send(bob, 's1', 'upload the render', [])
  const req = sent.find((x) => x.op === 'claude.send')!
  assert.deepEqual((req.launch as { guestCaps: string[] }).guestCaps, ['drive', 'tailnet'])
  assert.match((req.content as { text: string }[])[0]!.text, /the project and its files \(its keys and \.env included\) are the team's; Ann's personal accounts/)
  assert.match((req.content as { text: string }[])[0]!.text, /except what they shared with teammates here: Google Drive, Tailscale/)

  // Only the owner again, by the dialog or the plain switch: sharing again starts from none.
  claude.setSharing(ann, 's1', { audience: 'private', caps: ['drive'] })
  assert.deepEqual((await claude.get(ann, 's1')).session.guestCaps, [])
  claude.setSharing(ann, 's1', { audience: 'everyone', caps: ['github'] })
  await claude.update(ann, 's1', { shared: false })
  assert.deepEqual((await claude.get(ann, 's1')).session.guestCaps, [])
})

test("each member's default for a project: their sessions there follow it, unless a session's Share dialog sets its own", async () => {
  const { claude, db, sent, ann, bob } = setup()
  db.prepare("insert into projects (id, slug, name, created_by) values (1, 'app', 'App', 1)").run()
  db.prepare("update claude_sessions set project_id = 1 where id = 's1'").run()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, shared, started, project_id) values ('b1', 2, 'Bob here', '/x', 1, 1, 1)").run()
  assert.deepEqual(claude.projectCaps(ann, 'app').caps, [])
  assert.equal((await claude.get(ann, 's1')).session.guestCapsFromProject, true)

  sent.length = 0
  assert.deepEqual(claude.setProjectCaps(ann, 'app', ['github', 'drive']).caps, ['drive', 'github'])
  assert.deepEqual((await claude.get(ann, 's1')).session.guestCaps, ['drive', 'github'])
  assert.deepEqual(sent.filter((r) => r.op === 'claude.set'), [{ op: 'claude.set', id: 's1', key: 'guestCaps', value: ['drive', 'github'] }], 'its running session learns')
  assert.deepEqual((await claude.get(bob, 'b1')).session.guestCaps, [], "Ann's default is only hers")

  // This session only: its own choice, kept when the project default changes.
  claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: true, caps: ['tailnet'] })
  claude.setProjectCaps(ann, 'app', ['apps'])
  const s = (await claude.get(ann, 's1')).session
  assert.deepEqual([s.guestCaps, s.guestCapsFromProject], [['tailnet'], false])
  // Back to the project's.
  claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: true, caps: null })
  assert.deepEqual((await claude.get(ann, 's1')).session.guestCaps, ['apps'])
})

test('requestNotification: a question leads with the question and its options; plans and permissions stay actionable', () => {
  const q = requestNotification('AskUserQuestion', {
    questions: [{ question: 'Which database should we use?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }],
  }, 'Fix login')
  assert.equal(q.title, 'Which database should we use?')
  assert.equal(q.body, 'Postgres · SQLite')

  // Several questions: the body says how many more are waiting; no options falls back to a prompt to open it.
  const multi = requestNotification('AskUserQuestion', {
    questions: [{ question: 'Pick a DB?' }, { question: 'Pick a UI?' }],
  }, 'Fix login')
  assert.equal(multi.title, 'Pick a DB?')
  assert.match(multi.body, /Tap to answer\. \(\+1 more\)/)

  const plan = requestNotification('ExitPlanMode', { plan: '# Plan' }, 'Fix login')
  assert.deepEqual(plan, { title: "Claude's plan is ready: Fix login", body: 'Approve it or send changes.' })

  const perm = requestNotification('Bash', { command: 'rm -rf build' }, 'Fix login')
  assert.equal(perm.title, 'Claude needs permission: Fix login')
  assert.equal(perm.body, 'Allow Bash: rm -rf build')
})

test('a pending question pings the owner and the teammates let in to send, not mere watchers', () => {
  const { claude, notified, emit, ann } = setup()
  claude.setWriter(ann, 's1', 2, true) // Bob can send; Cat only watches
  notified.length = 0 // ignore the "you can send now" ping from setWriter
  emit({ ev: 'claude.permission', id: 's1', requestId: 'r1', toolName: 'AskUserQuestion',
    input: { questions: [{ question: 'Use React or Vue?', options: [{ label: 'React' }, { label: 'Vue' }] }] } })
  assert.deepEqual(notified.map((n) => n.userId).sort(), [1, 2])
  assert.equal(notified[0]!.title, 'Use React or Vue?')
})

test('comments: anyone who can see the session; the owner hears about others', async () => {
  const { claude, notified, ann, bob } = setup()
  claude.comment(bob, 's1', '  Try the staging DB first  ')
  claude.comment(ann, 's1', 'On it')
  const { comments } = claude.comments(bob, 's1')
  assert.deepEqual(comments.map((c) => [c.user.name, c.body]), [['Bob', 'Try the staging DB first'], ['Ann', 'On it']])
  assert.deepEqual(notified, [{ userId: 1, title: 'Bob commented on Fix login' }])
  assert.equal((await claude.get(ann, 's1')).comments, 2)
})

test('attachments: PDFs and text become documents, other files are saved in the owner account', async () => {
  const { claude, sent, ann } = setup()
  const b64 = (s: string) => Buffer.from(s).toString('base64')
  await claude.send(ann, 's1', 'Look at these', [], [
    { name: 'spec.pdf', mediaType: 'application/pdf', data: b64('%PDF-1.4') },
    { name: 'notes.md', mediaType: '', data: b64('# Notes') },
    { name: '../../etc/data.zip', mediaType: 'application/zip', data: b64('PK\0\0') },
  ])
  const write = sent.find((r) => r.op === 'fs.write')!
  assert.match(String(write.path), /^\/home\/ann\/\.cache\/devdash\/uploads\/s1\/[0-9a-f]{8}\/data\.zip$/)
  const msg = sent.find((r) => r.op === 'claude.send')!
  const content = msg.content as { type: string; title?: string; text?: string; source?: { type: string } }[]
  assert.deepEqual(content.map((c) => [c.type, c.title ?? null, c.source?.type ?? null]), [
    ['document', 'spec.pdf', 'base64'], ['document', 'notes.md', 'text'], ['text', null, null],
  ])
  assert.match(content[2]!.text!, /^Look at these\n\nAttached files, saved on this server:\n- \/home\/ann\/.+\/data\.zip$/)
})

test('fast mode and Remote Control: fast is for anyone who can send, Remote Control only for the owner', async () => {
  const { claude, sent, ann, bob } = setup()
  claude.setWriter(ann, 's1', 2, true)
  const s = await claude.update(bob, 's1', { fastMode: true })
  assert.equal(s.fastMode, true)
  assert.deepEqual(sent.filter((r) => r.op === 'claude.set').map((r) => [r.key, r.value]), [['fast', true]])
  await assert.rejects(claude.update(bob, 's1', { remoteControl: true }), /Only the owner/)
})

test('tailnet MCP URL validation: tailnet addresses only, http(s) only', () => {
  // 100.64.0.0/10 CGNAT range and *.ts.net MagicDNS names pass
  assert.equal(isTailnetHost('100.64.0.1'), true)
  assert.equal(isTailnetHost('100.102.226.36'), true)
  assert.equal(isTailnetHost('100.127.255.255'), true)
  assert.equal(isTailnetHost('ida-box.tail1234.ts.net'), true)
  assert.equal(isTailnetHost('ida-box.tail1234.ts.net.'), true)
  // outside the range, public IPs, localhost and other names fail
  assert.equal(isTailnetHost('100.63.0.1'), false)
  assert.equal(isTailnetHost('100.128.0.1'), false)
  assert.equal(isTailnetHost('8.8.8.8'), false)
  assert.equal(isTailnetHost('127.0.0.1'), false)
  assert.equal(isTailnetHost('localhost'), false)
  assert.equal(isTailnetHost('evil.com'), false)
  assert.equal(isTailnetHost('ts.net'), false)

  assert.equal(checkTailnetMcp('http://100.102.226.36:13337/mcp'), 'http://100.102.226.36:13337/mcp')
  assert.equal(checkTailnetMcp('  https://ida-box.tail1.ts.net/mcp  '), 'https://ida-box.tail1.ts.net/mcp')
  assert.throws(() => checkTailnetMcp('http://8.8.8.8/mcp'), /tailnet address/)
  assert.throws(() => checkTailnetMcp('http://127.0.0.1:13337/mcp'), /tailnet address/)
  assert.throws(() => checkTailnetMcp('ftp://100.64.0.1/mcp'), /http or https/)
  assert.throws(() => checkTailnetMcp('not a url'), /full MCP URL/)
})

test('reach my tailnet: owner-only, needs a connected node, validates the MCP, and rides along in the launch', async () => {
  const { claude, db, ann, bob, sent } = setup({ tailnetConnected: (id) => id === 1 })
  // non-owner can't touch it
  await assert.rejects(claude.update(bob, 's1', { reachTailnet: true }), /Only the owner/)
  // owner with no connected node is blocked
  const { claude: c2, ann: ann2 } = setup({ tailnetConnected: () => false })
  await assert.rejects(c2.update(ann2, 's1', { reachTailnet: true }), /Connect your tailnet/)
  // a bad MCP URL is rejected before anything is stored
  await assert.rejects(claude.update(ann, 's1', { reachTailnet: true, tailnetMcps: [{ name: 'x', url: 'http://8.8.8.8/mcp' }] }), /tailnet address/)

  // several MCPs, names turned into distinct safe slugs
  const dto = await claude.update(ann, 's1', { reachTailnet: true, tailnetMcps: [
    { name: 'IDA Pro', url: 'http://100.64.0.2:13337/mcp' },
    { name: '', url: 'http://100.64.0.3:13337/mcp' },
  ] })
  assert.equal(dto.reachTailnet, true)
  assert.deepEqual(dto.tailnetMcps, [
    { name: 'ida-pro', url: 'http://100.64.0.2:13337/mcp' },
    { name: 'mcp2', url: 'http://100.64.0.3:13337/mcp' },
  ])
  // an idle chat process is stopped so the next message relaunches with the proxy env
  assert.ok(sent.some((r) => r.op === 'claude.stop'))
  // the flag/mcps travel to the agent on the next send, inside the launch payload
  await claude.send(ann, 's1', 'ssh to my iphone', [])
  const launch = sent.find((r) => r.op === 'claude.send')!.launch as { reachTailnet: boolean; tailnetMcps: { name: string; url: string }[] }
  assert.equal(launch.reachTailnet, true)
  assert.equal(launch.tailnetMcps.length, 2)

  // the legacy single-URL field still works (stored as one entry named "ida")
  await claude.update(ann, 's1', { tailnetMcp: 'http://100.64.0.9:13337/mcp' })
  assert.deepEqual((await claude.update(ann, 's1', {})).tailnetMcps, [{ name: 'ida', url: 'http://100.64.0.9:13337/mcp' }])

  // clearing: empty list nulls it, and the row reflects the toggle off
  await claude.update(ann, 's1', { reachTailnet: false, tailnetMcps: [] })
  const row = db.prepare('select reach_tailnet, tailnet_mcps from claude_sessions where id = ?').get('s1') as { reach_tailnet: number; tailnet_mcps: string | null }
  assert.equal(row.reach_tailnet, 0)
  assert.equal(row.tailnet_mcps, '[]')
})

function inProject(sharing: 'private' | 'shared' | 'shared_can_send' = 'private') {
  const db = openDb(':memory:')
  const add = db.prepare("insert into users (id, email, username, name, password_hash, totp_secret, role) values (?, ?, ?, ?, 'x', 'x', 'member')")
  add.run(1, 'a@x.io', 'ann', 'Ann Lee')
  add.run(2, 'b@x.io', 'bob', 'Bob Day')
  add.run(3, 'c@x.io', 'cat', 'Cat Moe')
  db.prepare("insert into projects (id, slug, name, created_by) values (1, 'app', 'App', 1), (2, 'site', 'Site', 1)").run()
  const project = { id: 1, slug: 'app', name: 'App', session_sharing: sharing, instructions: 'Follow the house style.' }
  const projects = {
    bySlug: () => project, path: () => '/srv/devdash/projects/app', forPath: () => project,
  } as unknown as ProjectsService
  const agents = { onEvent: () => {}, request: async () => ({ ok: true }) } as unknown as AgentsService
  const claude = claudeService({ db, agents, hub: createHub(), projects, notify: async () => {} })
  const user = (id: number, name: string): User => ({ id, name, username: name.toLowerCase(), email: '', role: 'member' })
  return { db, claude, ann: user(1, 'Ann'), bob: user(2, 'Bob'), cat: user(3, 'Cat') }
}

test("a new session in a project follows the project's instructions (added to its system prompt)", async () => {
  const { db, claude, ann } = inProject()
  const s = await claude.create(ann, { prompt: '', images: [], cwd: '', profile: 'default', model: null, effort: null, permissionMode: 'default', mode: 'chat', project: 'app' })
  assert.equal((db.prepare('select instructions from claude_sessions where id = ?').get(s.id) as { instructions: string | null }).instructions, 'Follow the house style.')
  // A role brings its own instructions, so the project's don't override them.
  const r = await claude.create(ann, { prompt: '', images: [], cwd: '', profile: 'default', model: null, effort: null, permissionMode: 'default', mode: 'chat', project: 'app' }, { instructions: 'You are the CTO.' })
  assert.equal((db.prepare('select instructions from claude_sessions where id = ?').get(r.id) as { instructions: string | null }).instructions, 'You are the CTO.')
})

test('a project\'s sessions: yours, teammates\' shared ones and the roles\' unlisted ones; others\' private ones only counted', () => {
  const { db, claude, ann, bob } = inProject()
  const session = db.prepare(`insert into claude_sessions (id, owner_id, title, cwd, shared, listed, archived, status, project_id, last_activity_at)
    values (?, ?, ?, '/x', ?, ?, ?, ?, ?, ?)`)
  session.run('a1', 1, 'Ann private', 0, 1, 0, 'idle', 1, 100)
  session.run('b1', 2, 'Bob shared', 1, 1, 0, 'idle', 1, 300)
  session.run('b2', 2, 'Bob private', 0, 1, 0, 'idle', 1, 400)
  session.run('b3', 2, 'Bob private too', 0, 1, 0, 'working', 1, 50)
  session.run('c1', 3, 'Cat private', 0, 1, 0, 'idle', 1, 10)
  session.run('r1', 2, 'CTO', 1, 0, 0, 'idle', 1, 200) // a role's chat, run as Bob
  session.run('r2', 2, 'CTO: shift', 1, 0, 0, 'idle', 1, 250)
  session.run('x1', 1, 'Ann archived', 0, 1, 1, 'idle', 1, 999)
  session.run('o1', 1, 'Elsewhere', 1, 1, 0, 'idle', 2, 999)
  claude.labelSessions(() => new Map([
    ['r1', { kind: 'role' as const, role: { id: 7, name: 'CTO' } }], ['r2', { kind: 'shift' as const, role: { id: 7, name: 'CTO' } }],
  ]))

  const mine = claude.inProject(ann, 'app', false)
  assert.deepEqual(mine.sessions.map((s) => [s.id, s.kind, s.role?.name ?? null]), [
    ['b1', 'shared', null], ['r2', 'shift', 'CTO'], ['r1', 'role', 'CTO'], ['a1', 'mine', null],
  ])
  assert.deepEqual(mine.hidden, { count: 3, people: ['Bob Day', 'Cat Moe'] })
  const bobs = claude.inProject(bob, 'app', false)
  assert.deepEqual(bobs.sessions.map((s) => s.id).sort(), ['b1', 'b2', 'b3', 'r1', 'r2'])
  assert.deepEqual(bobs.hidden, { count: 2, people: ['Ann Lee', 'Cat Moe'] })
  assert.deepEqual(claude.inProject(ann, 'app', true).sessions.map((s) => s.id), ['x1'])
})

test("a new session on another agent with Claude Code's Auto mode (a default, Hamasa's pick) starts as Ask", async () => {
  const { db, claude, ann } = inProject()
  const base = { prompt: '', images: [], cwd: '', profile: 'default', model: null, effort: null, permissionMode: 'auto', mode: 'chat' as const, project: 'app' }
  const mode = (id: string) => (db.prepare('select permission_mode from claude_sessions where id = ?').get(id) as { permission_mode: string }).permission_mode
  assert.equal(mode((await claude.create(ann, { ...base, harness: 'opencode' })).id), 'default')
  assert.equal(mode((await claude.create(ann, base)).id), 'auto')
})

test('new sessions in a project start out as the project says, unless the person or the feature chose', async () => {
  const base = { prompt: '', images: [], cwd: '', profile: 'default', model: null, effort: null, permissionMode: 'bypassPermissions', mode: 'chat' as const, project: 'app' }
  const sharing = (s: { shared: boolean; sharedCanSend: boolean }) => [s.shared, s.sharedCanSend]

  const priv = inProject('private')
  assert.deepEqual(sharing(await priv.claude.create(priv.ann, base)), [false, false])
  assert.deepEqual(sharing(await priv.claude.create(priv.ann, { ...base, shared: true })), [true, false])

  const open = inProject('shared_can_send')
  assert.deepEqual(sharing(await open.claude.create(open.ann, base)), [true, true])
  assert.deepEqual(sharing(await open.claude.create(open.ann, { ...base, shared: false })), [false, false])
  assert.deepEqual(sharing(await open.claude.create(open.ann, { ...base, shared: true, sharedCanSend: false })), [true, false])
  // A team role's shift keeps its own: shared to watch, nobody types in it.
  assert.deepEqual(sharing(await open.claude.create(open.ann, base, { listed: false, shared: true })), [true, false])
  const s = await open.claude.create(open.ann, base)
  assert.deepEqual(sharing(await open.claude.update(open.ann, s.id, { shared: false })), [false, true]) // still the owner's to change

  const watch = inProject('shared')
  assert.deepEqual(sharing(await watch.claude.create(watch.ann, base)), [true, false])
})

test('sumTurns: session total is the last answer’s cumulative cost, with tokens and turns summed', () => {
  const turn = (over: Partial<TurnRow>): TurnRow => ({
    session_id: 's1', result_uuid: 'r', after_uuid: null, prompt_uuid: null, ok: 1, duration_ms: 0,
    cost_usd: 0, turn_cost_usd: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
    num_turns: 1, model: null, created_at: 0, ...over,
  })
  assert.deepEqual(sumTurns([]), { cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0 })
  const total = sumTurns([
    turn({ cost_usd: 0.1, input_tokens: 10, output_tokens: 2, cache_read_tokens: 100, cache_write_tokens: 5 }),
    turn({ cost_usd: 0.3, input_tokens: 20, output_tokens: 4, cache_read_tokens: 200, cache_write_tokens: 7 }),
  ])
  assert.deepEqual(total, { cost: 0.3, inputTokens: 30, outputTokens: 6, cacheReadTokens: 300, cacheWriteTokens: 12, turns: 2 })
  // An agent that reports no cost (Codex): none, not $0.
  assert.equal(sumTurns([turn({ turn_cost_usd: null, input_tokens: 5 })]).cost, null)
})

test('sharing with chosen people: only they see it, each watching or also sending; the rest lose it', async () => {
  const { claude, notified, ann, bob, cat } = setup() // s1 starts shared with the whole team
  notified.length = 0
  const r = claude.setSharing(ann, 's1', { audience: 'people', people: [{ id: 2, canSend: false }, { id: 2, canSend: false }, { id: 1, canSend: true }] })
  assert.deepEqual(r.people, [{ id: 2, name: 'Bob', canSend: false, full: false }]) // de-duplicated; the owner is never "shared with"
  assert.deepEqual([r.session.audience, r.session.sharedWith, r.session.shared], ['people', 1, false])
  assert.equal(notified.length, 0) // Bob could already see it; nobody new

  assert.equal((await claude.get(bob, 's1')).canSend, false)
  assert.deepEqual((await claude.get(bob, 's1')).people, [{ id: 2, name: 'Bob', canSend: false, full: false }])
  await assert.rejects(() => claude.get(cat, 's1'), /private/)
  assert.deepEqual(claude.list(bob, false).map((s) => s.id), ['s1'])
  assert.deepEqual(claude.list(cat, false), [])
  assert.throws(() => claude.askToJoin(cat, 's1'), /private/)

  // Bob may send too; asking to join works for people it's shared with.
  claude.setSharing(ann, 's1', { audience: 'people', people: [{ id: 2, canSend: true }, { id: 3, canSend: false }] })
  assert.equal((await claude.get(bob, 's1')).canSend, true)
  assert.equal((await claude.get(cat, 's1')).canSend, false)
  assert.deepEqual(notified.map((n) => [n.userId, n.title]), [[3, 'Ann shared a Claude session with you']])
  claude.askToJoin(cat, 's1')
  claude.setWriter(ann, 's1', 3, true)
  assert.equal((await claude.get(cat, 's1')).canSend, true)

  assert.throws(() => claude.setSharing(bob, 's1', { audience: 'private' }), /Only the owner/)
  assert.throws(() => claude.setSharing(ann, 's1', { audience: 'people', people: [{ id: 99, canSend: false }] }), /No such member/)

  // Only the owner: nobody else sees it; the people list goes with it.
  notified.length = 0
  claude.setSharing(ann, 's1', { audience: 'private' })
  await assert.rejects(() => claude.get(bob, 's1'), /private/)
  assert.deepEqual((await claude.get(ann, 's1')).people, [])
  assert.equal((await claude.get(ann, 's1')).session.audience, 'private')

  // The whole team: everyone sees it and hears about it; only the owner sends unless everyone may.
  claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: false })
  assert.deepEqual(notified.map((n) => n.userId).sort(), [2, 3])
  assert.equal((await claude.get(cat, 's1')).session.audience, 'everyone')
  claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: true })
  assert.equal((await claude.get(bob, 's1')).canSend, true)

  // The plain team switch means the team (or only the owner), never a stale list of people.
  claude.setSharing(ann, 's1', { audience: 'people', people: [{ id: 2, canSend: false }] })
  await claude.update(ann, 's1', { shared: false })
  await assert.rejects(() => claude.get(bob, 's1'), /private/)
})

test("a project's sessions shared with chosen people: listed for them, only counted for everyone else", () => {
  const { db, claude, ann, bob, cat } = inProject()
  db.prepare(`insert into claude_sessions (id, owner_id, title, cwd, shared, listed, archived, status, project_id, last_activity_at)
    values ('a1', 1, 'Ann for Bob', '/x', 0, 1, 0, 'idle', 1, 100)`).run()
  claude.setSharing(ann, 'a1', { audience: 'people', people: [{ id: 2, canSend: false }] })
  assert.deepEqual(claude.inProject(bob, 'app', false).sessions.map((s) => [s.id, s.kind]), [['a1', 'shared']])
  assert.deepEqual(claude.inProject(bob, 'app', false).hidden, { count: 0, people: [] })
  assert.deepEqual(claude.inProject(cat, 'app', false).sessions, [])
  assert.deepEqual(claude.inProject(cat, 'app', false).hidden, { count: 1, people: ['Ann Lee'] })
})

test("a pinned session shows in the sidebar only while the member may open it, with its live status", () => {
  const { claude, ann, bob, cat } = setup() // s1: Ann's, shared with the team
  assert.deepEqual([...claude.pinned(bob, ['s1', 'nope'])], [['s1', { title: 'Fix login', url: '/sessions/s1', state: 'idle', detail: null }]])
  claude.setSharing(ann, 's1', { audience: 'people', people: [{ id: 2, canSend: false }] })
  assert.equal(claude.pinned(bob, ['s1']).size, 1)
  assert.equal(claude.pinned(cat, ['s1']).size, 0) // not shared with her any more: the pin hides
  assert.equal(claude.pinned(ann, ['s1']).size, 1)
})

test('big attachments: uploaded in pieces into the owner’s account by anyone who may send, then named in the message', async () => {
  const db = openDb(':memory:')
  const add = db.prepare("insert into users (id, email, username, name, password_hash, totp_secret, role) values (?, ?, ?, ?, 'x', 'x', 'member')")
  add.run(1, 'a@x.io', 'ann', 'Ann')
  add.run(2, 'b@x.io', 'bob', 'Bob')
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, shared, started) values ('s1', 1, 'Edit video', '/home/ann', 1, 1)").run()
  const sent: { user: string; req: Record<string, unknown> }[] = []
  const written = new Set<string>()
  const agents = {
    onEvent: () => {},
    request: async (user: string, req: Record<string, unknown>) => {
      sent.push({ user, req })
      if (req.op === 'fs.write') written.add(String(req.path))
      if (req.op === 'fs.exists') return { exists: written.has(String(req.path)) }
      return { ok: true }
    },
  } as unknown as AgentsService
  const claude = claudeService({ db, agents, hub: createHub(), projects: {} as ProjectsService, notify: async () => {} })
  const ann: User = { id: 1, name: 'Ann', username: 'ann', email: '', role: 'member' }
  const bob: User = { id: 2, name: 'Bob', username: 'bob', email: '', role: 'member' }
  const MB = 1024 * 1024
  const upload = 'ab'.repeat(16)

  // Bob can watch but not send: he can't upload either.
  await assert.rejects(() => claude.uploadPiece(bob, 's1', { upload, name: 'a.mp4', offset: 0, total: 10 }, Buffer.from('x')), /Only the owner/)
  await assert.rejects(() => claude.uploadPiece(ann, 's1', { upload, name: 'a.mp4', offset: 0, total: 251 * MB }, Buffer.from('x')), /250 MB/)
  // Two pieces of a 40 MB file land at their offsets in Ann's account (Claude runs as her).
  assert.deepEqual(await claude.uploadPiece(ann, 's1', { upload, name: '../raw cut.mp4', offset: 0, total: 40 * MB }, Buffer.alloc(32 * MB)), { received: 32 * MB })
  await claude.uploadPiece(ann, 's1', { upload, name: '../raw cut.mp4', offset: 32 * MB, total: 40 * MB }, Buffer.alloc(8 * MB))
  const writes = sent.filter((x) => x.req.op === 'fs.write')
  assert.deepEqual(writes.map((x) => [x.user, x.req.path, x.req.offset]), [
    ['ann', `/home/ann/.cache/devdash/uploads/s1/${upload}/raw cut.mp4`, 0], ['ann', `/home/ann/.cache/devdash/uploads/s1/${upload}/raw cut.mp4`, 32 * MB],
  ])

  // Sending names it, with its path, for Claude to open.
  await claude.send(ann, 's1', 'Cut the intro', [], [], [{ upload, name: '../raw cut.mp4', size: 40 * MB }])
  const msg = sent.find((x) => x.req.op === 'claude.send')!.req.content as { type: string; text?: string }[]
  assert.match(msg.find((c) => c.type === 'text')!.text!, new RegExp(`Attached files, saved on this server:\\n- /home/ann/.cache/devdash/uploads/s1/${upload}/raw cut.mp4 \\(40.0 MB\\)`))
  // An upload that never finished, or more than 250 MB in all, is refused.
  await assert.rejects(() => claude.send(ann, 's1', 'x', [], [], [{ upload: 'cd'.repeat(16), name: 'b.mp4', size: 5 }]), /didn't finish uploading/)
  await assert.rejects(() => claude.send(ann, 's1', 'x', [], [], [{ upload, name: 'raw cut.mp4', size: 251 * MB }]), /250 MB/)
})

test('an OpenCode session: its agent goes with every start, its own session id is kept, and notifications name it', async () => {
  const { claude, db, sent, notified, emit, ann } = setup()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, harness, started) values ('o1', 1, 'Try OpenCode', '/home/ann', 'opencode', 0)").run()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, started) values ('c1', 1, 'Claude one', '/home/ann', 0)").run()
  assert.equal((await claude.get(ann, 'o1')).session.harness, 'opencode')
  await claude.send(ann, 'o1', 'hello', [])
  const launch = (sent.find((r) => r.op === 'claude.send')!.launch) as { harness: string; nativeId: string | null }
  assert.deepEqual([launch.harness, launch.nativeId], ['opencode', null])
  // OpenCode makes its own id; Claude Code uses DevDash's, so a stray one for a Claude session is ignored.
  emit({ ev: 'claude.native', id: 'o1', nativeId: 'ses_abc' })
  emit({ ev: 'claude.native', id: 'c1', nativeId: 'ses_nope' })
  const ids = db.prepare("select id, native_id from claude_sessions where id in ('o1', 'c1') order by id").all() as { id: string; native_id: string | null }[]
  assert.deepEqual(ids.map((r) => r.native_id), [null, 'ses_abc'])
  sent.length = 0
  await claude.send(ann, 'o1', 'again', [])
  assert.equal(((sent.find((r) => r.op === 'claude.send')!.launch) as { nativeId: string }).nativeId, 'ses_abc')
  // The owner's choice after it couldn't be reopened: sent without the saved id, which stays until the new one is reported.
  sent.length = 0
  await claude.send(ann, 'o1', 'start afresh', [], [], [], { typed: true, newConversation: true })
  assert.equal(((sent.find((r) => r.op === 'claude.send')!.launch) as { nativeId: string | null }).nativeId, null)
  assert.equal((db.prepare("select native_id from claude_sessions where id = 'o1'").get() as { native_id: string }).native_id, 'ses_abc')
  await assert.rejects(() => claude.send(ann, 'c1', 'x', [], [], [], { newConversation: true }), /keep their own conversation/)
  emit({ ev: 'claude.status', id: 'o1', status: 'error', detail: 'boom' })
  assert.match(notified.at(-1)!.title, /^OpenCode stopped with an error/)
  // New sessions start with the agent the member chose as their default.
  assert.equal((await claude.saveDefaults(ann, { harness: 'opencode', profile: 'default', model: null, effort: null, permission_mode: 'acceptEdits', open_in: 'chat' })).harness, 'opencode')
})

test("a Codex session: teammates who'd send as guests only watch, the owner and people with full access send", async () => {
  const { claude, db, sent, ann, bob, cat } = setup()
  db.prepare("update claude_sessions set harness = 'codex', shared = 1, shared_can_send = 1 where id = 's1'").run()
  claude.setSharing(ann, 's1', { audience: 'people', people: [{ id: 2, canSend: true }, { id: 3, canSend: false, full: true }] })
  assert.deepEqual(await Promise.all([ann, bob, cat].map(async (u) => (await claude.get(u, 's1')).access)), ['owner', 'watch', 'full'])
  await assert.rejects(() => claude.send(bob, 's1', 'hi', []), /Only the owner can send/)
  assert.throws(() => claude.askToJoin(bob, 's1'), /only the owner, and people they give full access/)
  sent.length = 0
  await claude.send(cat, 's1', 'hi', [])
  assert.equal(sent.find((r) => r.op === 'claude.send')!.guest ?? null, null, 'full access: no guest turn')
})

test('an Antigravity session: only what its owner types, teammates watch, Chat only', async () => {
  const { claude, db, sent, notified, emit, ann, bob } = setup()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, harness, shared, shared_can_send, started) values ('g1', 1, 'Try Antigravity', '/home/ann', 'antigravity', 1, 1, 0)").run()
  await claude.send(ann, 'g1', 'hello', [], [], [], { typed: true })
  assert.equal(((sent.find((r) => r.op === 'claude.send')!.launch) as { harness: string }).harness, 'antigravity')
  // A schedule, autopilot or an agent sending for the owner: refused.
  await assert.rejects(() => claude.send(ann, 'g1', 'from a schedule', []), /only what their owner types/)
  // Shared with "everyone can send": teammates still only watch, and can't be let in.
  assert.equal((await claude.get(bob, 'g1')).canSend, false)
  await assert.rejects(() => claude.send(bob, 'g1', 'hi', [], [], [], { typed: true }), /Only the owner can send/)
  assert.throws(() => claude.setWriter(ann, 'g1', 2, true), /can watch Antigravity sessions, not send/)
  assert.throws(() => claude.setSharing(ann, 'g1', { audience: 'everyone', everyoneCanSend: true }), /not send/)
  claude.setSharing(ann, 'g1', { audience: 'everyone' }) // to watch: fine
  await assert.rejects(() => claude.switchMode(ann, 'g1', 'cli', 80, 24), /Chat only/)
  await assert.rejects(() => claude.create(ann, { prompt: 'x', images: [], cwd: '~', profile: 'default', model: null, effort: null, permissionMode: 'default', mode: 'cli', harness: 'antigravity' }), /Chat only/)
  // Started by anything but the person (Hamasa, an approved proposal, a schedule): refused.
  await assert.rejects(() => claude.create(ann, { prompt: 'x', images: [], cwd: '~', profile: 'default', model: null, effort: null, permissionMode: 'default', mode: 'chat', harness: 'antigravity' }), /Only you start Antigravity sessions/)
  emit({ ev: 'claude.status', id: 'g1', status: 'error', detail: 'boom' })
  assert.match(notified.at(-1)!.title, /^Antigravity stopped with an error/)
})

test("Ann lets teammates and automations use her Codex sessions: Ask access, a teammate's turn reaches her agent; off again, only watching", async () => {
  const { claude, db, sent, ann, bob } = setup()
  db.prepare("update claude_sessions set harness = 'codex', shared = 1, shared_can_send = 1 where id = 's1'").run()
  assert.equal((await claude.get(ann, 's1')).session.openToOthers, false)
  assert.throws(() => claude.setOpen(ann, 'claude', true), /Only Codex and Antigravity/)
  assert.deepEqual(claude.setOpen(ann, 'codex', true), { opened: ['codex'] })
  assert.equal((await claude.get(ann, 's1')).session.openToOthers, true)
  assert.equal((await claude.get(bob, 's1')).access, 'ask')
  sent.length = 0
  await claude.send(bob, 's1', 'hi', [], [], [], { typed: true })
  const req = sent.find((r) => r.op === 'claude.send')!
  assert.deepEqual(req.guest, { id: 2, name: 'Bob' }, "a teammate's turn, under the guest gate")
  assert.equal((req.launch as { openToOthers: boolean }).openToOthers, true, 'her agent takes it')
  // Off: exactly as before.
  claude.setOpen(ann, 'codex', false)
  assert.equal((await claude.get(bob, 's1')).access, 'watch')
  await assert.rejects(() => claude.send(bob, 's1', 'hi', []), /Only the owner can send/)
  assert.throws(() => claude.askToJoin(bob, 's1'), /only the owner, and people they give full access/)
})

test('Ann lets teammates and automations use her Antigravity sessions: others and automations send, still Chat only', async () => {
  const { claude, db, ann, bob } = setup()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, harness, shared, shared_can_send, started) values ('g1', 1, 'Try Antigravity', '/home/ann', 'antigravity', 1, 1, 0)").run()
  claude.setOpen(ann, 'antigravity', true)
  await claude.send(ann, 'g1', 'from a schedule', [])
  assert.equal((await claude.get(bob, 'g1')).canSend, true)
  await claude.send(bob, 'g1', 'hi', [], [], [], { typed: true })
  assert.deepEqual(claude.setWriter(ann, 'g1', 2, true).writers.map((w) => w.id), [2])
  claude.setSharing(ann, 'g1', { audience: 'everyone', everyoneCanSend: true })
  await assert.rejects(() => claude.switchMode(ann, 'g1', 'cli', 80, 24), /Chat only/, 'it has no CLI, opened or not')
  // Off again: only what she types.
  claude.setOpen(ann, 'antigravity', false)
  await assert.rejects(() => claude.send(ann, 'g1', 'from a schedule', []), /only what their owner types/)
  assert.equal((await claude.get(bob, 'g1')).canSend, false)
  assert.throws(() => claude.setWriter(ann, 'g1', 2, true), /not send/)
})

test('the advisor is off unless the owner picks one; a pick applies live and on the next start, and only in Claude Code', async () => {
  const { claude, db, sent, ann } = setup()
  assert.equal((await claude.get(ann, 's1')).session.advisorModel, null)
  await claude.update(ann, 's1', { advisorModel: 'opus' })
  assert.deepEqual(sent.at(-1), { op: 'claude.set', id: 's1', key: 'advisor', value: 'opus' })
  assert.equal((await claude.get(ann, 's1')).session.advisorModel, 'opus')
  await claude.send(ann, 's1', 'hi', [])
  assert.equal((sent.findLast((r) => r.op === 'claude.send')!.launch as { advisor: string }).advisor, 'opus', 'the next start gets it too')
  await claude.update(ann, 's1', { advisorModel: null })
  assert.deepEqual(sent.at(-1), { op: 'claude.set', id: 's1', key: 'advisor', value: null })
  db.prepare("update claude_sessions set harness = 'opencode' where id = 's1'").run()
  await assert.rejects(claude.update(ann, 's1', { advisorModel: 'opus' }), /Only Claude Code/)
})

test('sessions use the full 1M context by default; turning it off applies live and on the next start', async () => {
  const { claude, sent, ann } = setup()
  assert.equal((await claude.get(ann, 's1')).session.fullContext, true)
  await claude.send(ann, 's1', 'hi', [])
  assert.equal((sent.findLast((r) => r.op === 'claude.send')!.launch as { fullContext: boolean }).fullContext, true)
  await claude.update(ann, 's1', { fullContext: false })
  assert.deepEqual(sent.at(-1), { op: 'claude.set', id: 's1', key: 'fullContext', value: false })
  await claude.send(ann, 's1', 'again', [])
  assert.equal((sent.findLast((r) => r.op === 'claude.send')!.launch as { fullContext: boolean }).fullContext, false, 'the next start too')
})

test('a message for a subagent goes to the session\'s Claude to pass on, from whoever may send there', async () => {
  const { claude, sent, ann, bob } = setup()
  await assert.rejects(claude.messageSubagent(bob, 's1', 'a0a31632', 'check the tests too'), /Only the owner can send/)
  await claude.messageSubagent(ann, 's1', 'a0a31632', 'check the tests too')
  const text = (sent.findLast((r) => r.op === 'claude.send')!.content as { text: string }[]).map((c) => c.text).join('\n')
  assert.match(text, /subagent a0a31632\. Send it to that subagent with SendMessage, word for word/)
  assert.match(text, /check the tests too/)
})

test('voice mode in a session: wherever they may send, never where they only watch, never in someone else\'s Hamasa', () => {
  const { claude, db, ann, bob, cat } = setup()
  // s1: Ann's, shared to watch. s2: Ann's, shared with send. s3: Ann's personal agent (Hamasa).
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, shared, shared_can_send, started) values ('s2', 1, 'Shop', '/home/ann', 1, 1, 1)").run()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, shared, started, origin_kind) values ('s3', 1, 'Hamasa', '/home/ann', 1, 1, 'assistant')").run()
  assert.deepEqual(claude.voiceAccess(ann, 's1'), { assistant: false })
  assert.throws(() => claude.voiceAccess(bob, 's1'), /only watch this session/)
  assert.deepEqual(claude.voiceAccess(bob, 's2'), { assistant: false }) // a teammate with write access, with their own keys
  assert.deepEqual(claude.voiceAccess(ann, 's3'), { assistant: true })
  assert.throws(() => claude.voiceAccess(bob, 's3'), /only watch|not_found|does not exist/)
  void cat
})

test('a crash that cut off background commands wakes the session once; an idle one without any stays asleep', async () => {
  const { sent, emit, db } = setup()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, started) values ('s2', 1, 'Notes', '/home/ann', 1)").run()
  emit({ ev: 'claude.tasks', id: 's1', tasks: [{ id: 'b1', type: 'local_bash', description: 'Render the video' }] })
  emit({ ev: 'snapshot', sessions: [] }) // the agent came back without them: its processes died
  await new Promise((r) => setImmediate(r))
  const sends = sent.filter((r) => r.op === 'claude.send')
  assert.deepEqual(sends.map((r) => (r.launch as { id: string }).id), ['s1'])
  assert.match(JSON.stringify(sends[0]!.content), /stopped the background commands you were running/)
  emit({ ev: 'claude.tasks', id: 's1', tasks: [{ id: 'b2', type: 'local_bash', description: 'Render again' }] })
  emit({ ev: 'snapshot', sessions: [] })
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.filter((r) => r.op === 'claude.send').length, 1, 'a crash loop wakes it once per half hour')
})

test("a restart that cancelled a session's scheduled wakeups wakes it to schedule them again; closing it on purpose doesn't", async () => {
  const { sent, emit, db } = setup()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, started) values ('s2', 1, 'Loop', '/home/ann', 1)").run()
  emit({ ev: 'claude.crons', id: 's1', count: 1 }) // ScheduleWakeup in 30 minutes
  emit({ ev: 'claude.crons', id: 's2', count: 1 })
  emit({ ev: 'claude.crons', id: 's2', count: 0 }) // s2's process was closed on purpose
  emit({ ev: 'snapshot', sessions: [] })
  await new Promise((r) => setImmediate(r))
  const sends = sent.filter((r) => r.op === 'claude.send')
  assert.deepEqual(sends.map((r) => (r.launch as { id: string }).id), ['s1'])
  assert.match(JSON.stringify(sends[0]!.content), /cancelled the wakeups and loops you had scheduled/)
})

test("removing an OpenCode or Codex profile: only one they added, by a plain name, and not while anything uses it", async () => {
  const { claude, db, sent, ann, bob } = setup()
  const removes = () => sent.filter((r) => r.op === 'claude.profile.remove')
  // Names and agents are checked before anything reaches the member's agent.
  for (const [h, n] of [['opencode', 'default'], ['opencode', '../work'], ['codex', 'a/b'], ['claude', 'work'], ['antigravity', 'work']] as const) {
    await assert.rejects(() => claude.removeProfile(ann, h, n), /default profile stays|Unknown profile|Only OpenCode and Codex/, `${h} ${n}`)
  }
  assert.equal(removes().length, 0)

  // Each thing still on it blocks the removal, and is named.
  const ses = db.prepare("insert into claude_sessions (id, owner_id, harness, profile, title, cwd, status, mode, archived) values (?, 1, 'opencode', 'work', ?, '/home/ann', ?, ?, ?)")
  ses.run('o1', 'Old idea', 'idle', 'chat', 0)
  ses.run('o2', 'Done', 'idle', 'chat', 1)
  ses.run('o3', 'Busy one', 'working', 'chat', 0)
  await claude.saveDefaults(ann, { harness: 'opencode', profile: 'work', model: null, effort: null, permission_mode: 'default', open_in: 'chat' })
  db.prepare("insert into assistant_chats (user_id, harness, profile) values (1, 'opencode', 'work')").run()
  db.prepare("insert into autopilot (user_id, sv_harness, sv_profile) values (1, 'opencode', 'work')").run()
  const use = claude.profileUse(ann, 'opencode', 'work')
  assert.equal(use.sessions, 3)
  assert.equal(use.blockers.length, 4)
  assert.match(use.blockers.join('; '), /default for new sessions.*chat with Hamasa.*Autopilot's supervisor.*running session "Busy one"/)
  assert.deepEqual(claude.profileUse(ann, 'codex', 'work').blockers, [], 'the same name on the other agent is another profile')
  assert.deepEqual(claude.profileUse(bob, 'opencode', 'work'), { blockers: [], sessions: 0 }, "only their own")
  await assert.rejects(() => claude.removeProfile(ann, 'opencode', 'work'), /still in use by your default/)

  await claude.saveDefaults(ann, { harness: 'opencode', profile: 'default', model: null, effort: null, permission_mode: 'default', open_in: 'chat' })
  db.prepare("update assistant_chats set profile = 'default'").run()
  db.prepare("update autopilot set sv_harness = 'claude', sv_profile = 'default'").run()
  db.prepare("update claude_sessions set status = 'idle' where id = 'o3'").run()
  assert.deepEqual(claude.profileUse(ann, 'opencode', 'work').blockers, [])
  sent.length = 0
  await claude.removeProfile(ann, 'opencode', 'work')
  // Its idle sessions stop first (not the archived one), then the agent archives the folder.
  assert.deepEqual(sent.map((r) => [r.op, r.id ?? r.name]), [['claude.stop', 'o1'], ['claude.stop', 'o3'], ['claude.profile.remove', 'work']])
  assert.equal(removes()[0]!.harness, 'opencode')
})

test("a session's plan limits: the owner's, for that session's profile, to whoever may send there; not to watchers", async () => {
  const limits = { five_hour: { utilization: 40, resets_at: null }, extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 42, utilization: 42 } }
  const { claude, db, sent, to, ann, bob, cat } = setup({ reply: (req) => (req.op === 'claude.usage' ? { usage: { plan: 'max', available: true, limits } } : { ok: true }) })
  db.prepare("update claude_sessions set profile = 'work' where id = 's1'").run()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, started) values ('p1', 1, 'Private', '/home/ann', 1)").run()

  await assert.rejects(claude.sessionLimits(bob, 's1'), /Only the owner can send/, 'watching only')
  await assert.rejects(claude.sessionLimits(cat, 'p1'), /does not exist or is private/)
  assert.equal(sent.length, 0, "the owner's agent isn't asked for them")

  claude.setWriter(ann, 's1', 2, true)
  const u = await claude.sessionLimits(bob, 's1')
  assert.deepEqual([to.at(-1), sent.at(-1)], ['ann', { op: 'claude.usage', profile: 'work' }], "the owner's agent, the session's profile")
  assert.deepEqual(u.limits, { five_hour: limits.five_hour }, "not the owner's extra-usage spending")
  assert.deepEqual((await claude.sessionLimits(ann, 's1')).limits, limits, 'the owner sees it all')
})

test('a session someone stopped stays stopped: no restart wake, no automated message; their own message or Resume starts it', async () => {
  const { claude, db, sent, emit, ann, bob, cat } = setup()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, started, status) values ('s2', 1, 'Build', '/home/ann', 1, 'working')").run()
  db.prepare("insert into claude_sessions (id, owner_id, title, cwd, started, status) values ('s3', 1, 'Docs', '/home/ann', 1, 'working')").run()
  claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: true })
  await claude.interrupt(ann, 's2', { hold: true })
  assert.deepEqual(sent.at(-1), { op: 'claude.interrupt', id: 's2', hold: true }, 'the agent is told it is a stop that holds')
  assert.deepEqual(claude.session(ann, 's2').stopped_by, 1)
  sent.length = 0
  // Both were working when the agent went away: only the one nobody stopped carries on.
  emit({ ev: 'snapshot', sessions: [] })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(sent.filter((r) => r.op === 'claude.send').map((r) => (r.launch as { id: string }).id), ['s3'])
  sent.length = 0
  // Jobs, other sessions, Hamasa's runs, autopilot, delegation: all refused, saying why.
  for (const o of [{ by: 'devdash' as const }, {}, { hamasa: true }]) {
    await assert.rejects(claude.send(ann, 's2', 'go on', [], [], [], o), /"Build" was stopped by its owner; it won't take messages until they resume it\./)
  }
  // A teammate stopped s1: another teammate can't start it again, the one who stopped it can (and so can the owner).
  await claude.interrupt(bob, 's1', { hold: true })
  await assert.rejects(claude.send(cat, 's1', 'hello', [], [], [], { typed: true }), /stopped by Bob/)
  await claude.send(bob, 's1', 'carry on', [], [], [], { typed: true })
  assert.equal(claude.session(ann, 's1').stopped_by, null)
  assert.equal(sent.filter((r) => r.op === 'claude.send').length, 1)
  // The owner's own message starts it again; so does Resume.
  await claude.send(ann, 's2', 'now the tests', [], [], [], { typed: true })
  assert.equal(claude.session(ann, 's2').stopped_by, null)
  await claude.send(ann, 's2', 'and a job may wake it again', [], [], [], { by: 'devdash' })
  await claude.interrupt(ann, 's2', { hold: true })
  await assert.rejects(claude.resume(bob, 's2'), /does not exist|Only the owner/)
  assert.equal((await claude.resume(ann, 's2')).stoppedBy, null)
  // Without hold (voice talking over an answer, delegation stopping a child): only the turn stops.
  await claude.interrupt(ann, 's2')
  assert.equal(claude.session(ann, 's2').stopped_by, null)
})

test("a send says whether it's queued behind a turn (and how many ahead) or starts one now, as the agent says", async () => {
  let busy = false
  const { claude, ann } = setup({ reply: (req) => (req.op === 'claude.send' ? { ok: true, duplicate: false, queued: busy, ahead: busy ? 2 : 0 } : { ok: true }) })
  const out: { queued?: boolean; ahead?: number } = {}
  await claude.send(ann, 's1', 'one', [], [], [], { out })
  assert.deepEqual(out, { queued: false, ahead: 0 })
  busy = true
  await claude.send(ann, 's1', 'two', [], [], [], { out })
  assert.deepEqual(out, { queued: true, ahead: 2 })
})

test('a queued message survives the agent restarting: shown as queued, sent again once, in order, as its sender; a stopped session holds it', async () => {
  // Ann's agent: busy, so each message waits; `took`: what it says when sent again.
  let queued = true
  const { claude, db, sent, emit, ann, bob } = setup({
    reply: (req) => req.op === 'claude.send' ? { ok: true, duplicate: false, queued, ahead: 0 } : req.op === 'claude.history' ? { messages: [] } : { ok: true },
  })
  claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: true })
  const a = await claude.send(ann, 's1', 'first', [], [], [], { typed: true })
  const b = await claude.send(bob, 's1', 'second', [], [], [], { typed: true })
  const kept = (await claude.history(ann, 's1')).messages as { uuid: string; devdash_queued?: boolean }[]
  assert.deepEqual(kept.map((m) => [m.uuid, m.devdash_queued]), [[a, true], [b, true]], 'its agent forgot them (a restart): shown as queued all the same')
  const asSent = sent.filter((r) => r.op === 'claude.send')
  sent.length = 0
  // The agent comes back without them: each goes in again under its own id, in order, Bob's still as a guest's.
  queued = false
  emit({ ev: 'snapshot', sessions: [] })
  await new Promise((r) => setTimeout(r, 10))
  const again = sent.filter((r) => r.op === 'claude.send')
  assert.deepEqual(again.map((r) => [r.uuid, r.requeue, (r.guest as { name?: string } | null)?.name ?? null]), [[a, true, null], [b, true, 'Bob']])
  assert.deepEqual(again.map((r) => r.content), asSent.map((r) => r.content), 'exactly as first sent')
  assert.equal(claude.session(ann, 's1').queued, 0, 'taken: no longer kept')
  sent.length = 0
  emit({ ev: 'snapshot', sessions: [] })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(sent.filter((r) => r.op === 'claude.send').length, 0, 'delivered once')

  // Its agent says when it takes one in.
  queued = true
  const c = await claude.send(ann, 's1', 'third', [], [], [], { typed: true })
  assert.equal(claude.session(ann, 's1').queued, 1)
  emit({ ev: 'claude.taken', id: 's1', uuids: [c] })
  assert.equal(claude.session(ann, 's1').queued, 0)

  // Stopped: what waits stays queued over a restart, until Ann writes in it (it goes first) or discards it.
  const d = await claude.send(ann, 's1', 'fourth', [], [], [], { typed: true })
  await claude.interrupt(ann, 's1', { hold: true })
  sent.length = 0
  emit({ ev: 'snapshot', sessions: [] })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(sent.filter((r) => r.op === 'claude.send').length, 0, 'held while stopped')
  assert.equal(((await claude.history(ann, 's1')).messages as { uuid: string; devdash_queued?: boolean }[]).find((m) => m.uuid === d)?.devdash_queued, true)
  queued = false
  const e = await claude.send(ann, 's1', 'go on', [], [], [], { typed: true })
  assert.deepEqual(sent.filter((r) => r.op === 'claude.send').map((r) => r.uuid), [d, e], 'what waited goes first')
  const f = await claude.send(ann, 's1', 'later', [], [], [], { typed: true })
  void f
  queued = true
  const g = await claude.send(ann, 's1', 'one more', [], [], [], { typed: true })
  await claude.interrupt(ann, 's1', { hold: true })
  await assert.rejects(claude.discardQueued(bob, 's1'), /Only the owner/)
  assert.equal((await claude.discardQueued(ann, 's1')).queued, 0)
  assert.deepEqual(sent.at(-1), { op: 'claude.discard', id: 's1', uuids: [g] })
  void db
})

test("what waited goes in ahead of the owner's message on resume, and the turn isn't hers alone: a teammate's or a job's rode in", async () => {
  let queued = true
  const { claude, emit, ann, bob } = setup({ reply: (req) => (req.op === 'claude.send' ? { ok: true, duplicate: false, queued } : { ok: true }) })
  claude.setSharing(ann, 's1', { audience: 'everyone', everyoneCanSend: true })
  await claude.send(bob, 's1', 'please also fix the footer', [], [], [], { typed: true })
  await claude.send(ann, 's1', '(DevDash) Job: render done', [], [], [], { by: 'devdash' })
  await claude.interrupt(ann, 's1', { hold: true })
  emit({ ev: 'claude.status', id: 's1', status: 'idle' }) // the stopped turn ended: a new stretch starts with the next message
  queued = false
  await claude.send(ann, 's1', 'ok, go on', [], [], [], { typed: true })
  assert.equal(claude.typedByOwner('s1'), false)
  assert.equal(claude.teammateTurn({ id: 's1', owner_id: 1 }), true)
})

test('sharing notifications name the agent the session runs on', () => {
  const { claude, db, notified, ann } = setup()
  db.prepare("update claude_sessions set shared = 0, harness = 'opencode' where id = 's1'").run()
  claude.setSharing(ann, 's1', { audience: 'people', people: [{ id: 3, canSend: false }] })
  assert.deepEqual(notified.map((n) => n.title), ['Ann shared an OpenCode session with you'])
})

test("the agent learns once which earlier messages in a session were a teammate's, so a restore never quotes them as the owner's", async () => {
  const { claude, db, sent, ann, bob } = setup()
  db.prepare("update claude_sessions set shared_can_send = 1 where id = 's1'").run()
  const bobs = await claude.send(bob, 's1', 'Stop the services.', [])
  await claude.send(ann, 's1', 'Carry on.', [], [], [], { typed: true })
  const sends = sent.filter((r) => r.op === 'claude.send')
  assert.deepEqual(sends[0]!.others, [bobs], "the first send of this run tells the teammates' messages so far (his own included)")
  assert.equal(sends[1]!.others, undefined, 'once per session per run')
  assert.equal(sends[0]!.owner, false)
  // A fresh server run tells it again, with Bob's message among the teammates'.
  const again = setup()
  again.db.prepare("insert into claude_message_senders (session_id, message_uuid, user_id) values ('s1', 'u-bob', 2), ('s1', 'u-ann', 1)").run()
  await again.claude.send(again.ann, 's1', 'Hi.', [], [], [], { typed: true })
  assert.deepEqual(again.sent.find((r) => r.op === 'claude.send')!.others, ['u-bob'])
})
