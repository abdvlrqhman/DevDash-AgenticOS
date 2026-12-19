import { test } from 'node:test'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The ACP driver against a stand-in agent (testdata/fake-acp-agent.mjs) installed as OpenCode, as Antigravity and as
// Codex's adapter, in a home of its own.
const dir = mkdtempSync(join(tmpdir(), 'dd-acp-'))
mkdirSync(join(dir, 'bin'))
symlinkSync(fileURLToPath(new URL('./testdata/fake-acp-agent.mjs', import.meta.url)), join(dir, 'bin', 'opencode'))
symlinkSync(fileURLToPath(new URL('./testdata/fake-acp-agent.mjs', import.meta.url)), join(dir, 'bin', 'agy'))
const logFile = join(dir, 'agent.jsonl')
// Codex's adapter in an install of its own.
const codexDir = join(dir, 'codex')
mkdirSync(join(codexDir, 'bin'), { recursive: true })
symlinkSync(fileURLToPath(new URL('./testdata/fake-acp-agent.mjs', import.meta.url)), join(codexDir, 'bin', 'codex-acp'))
// TMUX_TMPDIR: CLI mode's tmux server is this test's own.
Object.assign(process.env, { TMUX_TMPDIR: dir, HOME: dir, DEVDASH_OPENCODE_HOME: dir, DEVDASH_ANTIGRAVITY_HOME: dir, DEVDASH_CODEX_HOME: codexDir, FAKE_ACP_LOG: logFile,
  COMPACKS_BIN: fileURLToPath(new URL('./testdata/fake-compacks.mjs', import.meta.url)) })
const H = await import('./harness.ts')
const received = () => readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as {
  method?: string; params?: Record<string, unknown>; config?: { permissions: unknown[] }; edit?: { optionId?: string }
  cli?: string[]; adapterEnv?: string[]
  codexConfig?: { developer_instructions: string; 'mcp_servers.devdash'?: { command: string; args: string[] }; projects?: unknown }; initialMode?: string
})
test.after(() => rmSync(dir, { recursive: true, force: true }))

test("a one-off answer: the agent's text, on the asked model, with every tool denied and its session deleted", async () => {
  rmSync(logFile, { force: true })
  assert.equal(await H.complete('opencode', 'default', 'What is 2+2?', { system: 'Answer briefly.', model: 'fake/two' }), '4')
  const got = received()
  assert.deepEqual(got[0]!.config!.permissions, [{ action: '*', resource: '*', effect: 'deny' }])
  assert.equal(got.find((m) => m.method === 'session/set_config_option')?.params?.value, 'fake/two')
  assert.ok(got.some((m) => m.method === 'session/delete' && m.params?.sessionId === 'ses_fake'))
})

test('a Chat turn: the shell call is asked as Bash, "Always allow" keeps the next one quiet, and history is kept', async () => {
  const events: Record<string, unknown>[] = []
  const waiters: [(e: Record<string, unknown>) => boolean, () => void][] = []
  H.setEmitter((e) => {
    events.push(e)
    for (const [test, done] of waiters) if (test(e)) done()
    if (e.ev === 'claude.permission') {
      H.answer(l.id, e.requestId as string, { behavior: 'allow', updatedInput: e.input as Record<string, unknown>, updatedPermissions: e.suggestions as unknown[] })
    }
  })
  const result = () => new Promise<void>((done) => waiters.push([(e) => e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result', done]))
  const l = { id: randomUUID(), harness: 'opencode', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }

  let ended = result()
  await H.send(l, [{ type: 'text', text: 'Please run `git status --short`.' }], randomUUID())
  await ended
  const asked = events.filter((e) => e.ev === 'claude.permission')
  assert.equal(asked.length, 1)
  assert.equal(asked[0]!.toolName, 'Bash')
  assert.deepEqual(asked[0]!.input, { command: 'git status --short' })
  assert.deepEqual(asked[0]!.suggestions, [{ always: 'Bash(git status)' }])
  assert.ok(events.some((e) => e.ev === 'claude.native' && e.nativeId === 'ses_fake'))
  assert.ok(events.some((e) => e.ev === 'claude.context' && e.percent === 10))

  ended = result()
  await H.send({ ...l, nativeId: 'ses_fake', started: true }, [{ type: 'text', text: 'And run `git status`.' }], randomUUID())
  await ended
  assert.equal(events.filter((e) => e.ev === 'claude.permission').length, 1, 'always allowed: not asked again')
  const r = events.filter((e) => e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result').at(-1)!.msg as { total_cost_usd: number; result: string }
  assert.deepEqual([r.result, r.total_cost_usd], ['done', 0.01])

  // Kept: the prompts, the steps and the replies; not the results (the server keeps those).
  const kept = H.history({ ...l, nativeId: 'ses_fake' }, {}).messages as { type: string; message?: { content?: { type: string; name?: string }[] } }[]
  assert.deepEqual(kept.map((m) => [m.type, m.message?.content?.map((c) => c.name ?? c.type).join()]), [
    ['user', 'text'], ['assistant', 'Bash'], ['user', 'tool_result'], ['assistant', 'text'],
    ['user', 'text'], ['assistant', 'Bash'], ['user', 'tool_result'], ['assistant', 'text'],
  ])
  // Each line says its folder and agent, for a backfill of the member's memory later (capture.ts metaOf).
  const lines = readFileSync(join(dir, '.local', 'share', 'devdash', 'sessions', `${l.id}.jsonl`), 'utf8').trim().split('\n').map((x) => JSON.parse(x) as { cwd?: string; agent?: string })
  assert.ok(lines.length >= 8 && lines.every((x) => x.cwd === dir && x.agent === 'OpenCode'))
  await H.stop(l.id)
})

test("OpenCode's commands: offered with their hints, kept as commands, /compact noted; a teammate's message never runs one", async () => {
  const events: Record<string, unknown>[] = []
  let ended: (() => void) | undefined
  H.setEmitter((e) => {
    events.push(e)
    if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.()
  })
  const turn = (l: Parameters<typeof H.send>[0], text: string, guest: { id: number; name: string } | null = null) =>
    new Promise<void>((done) => { ended = done; void H.send(l, [{ type: 'text', text }], randomUUID(), guest) })
  const l = { id: randomUUID(), harness: 'opencode', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'bypassPermissions' as const, started: false, ownerName: 'Ann' }
  rmSync(logFile, { force: true })
  await turn(l, 'hello')
  const { commands } = await H.commandsAndModels('opencode', 'default')
  assert.deepEqual(commands.find((c) => c.name === 'review'), { name: 'review', description: 'Review changes', argumentHint: '[commit|branch|pr]' })

  await turn(l, '/compact')
  assert.ok(events.some((e) => e.ev === 'claude.msg' && (e.msg as { subtype?: string }).subtype === 'compact_boundary'), 'the compaction is noted')
  const kept = H.history(l, {}).messages as { message?: { content?: { text?: string }[] } }[]
  assert.ok(kept.some((m) => m.message?.content?.[0]?.text === '<command-name>/compact</command-name>\n<command-args></command-args>'), 'shown as a command')

  // A teammate's "/review" reaches the agent as words, not as a command.
  await turn(l, '/review main', { id: 2, name: 'Bob' })
  const prompts = received().filter((m) => m.method === 'session/prompt').map((m) => (m.params!.prompt as { text?: string }[])[0]!.text)
  assert.deepEqual(prompts, ['hello', '/compact', 'A teammate wrote:'])
  await H.stop(l.id)
})

test('sign-ins: each kind opens its own OpenCode sign-in in the profile, and a browser sign-in is finished from DevDash', async () => {
  const { createServer } = await import('node:http')
  assert.deepEqual(H.loginCommand('opencode', 'default', 'acct').args.slice(1), ['auth', 'login', 'opencode', '--standalone'])
  assert.deepEqual(H.loginCommand('opencode', 'default', 'go').args.slice(1), ['auth', 'login', 'opencode-go', '--standalone'])
  assert.deepEqual(H.loginCommand('opencode', 'work', 'login'), { env: { OPENCODE_DB: join(dir, '.opencode-profiles', 'work', 'opencode.db') }, args: [join(dir, 'bin', 'opencode'), 'auth', 'login', '--standalone'] })
  assert.throws(() => H.loginCommand('opencode', 'default', 'shell'), /unknown sign-in/)

  // Only a local sign-in address with its code: nothing else on the machine, nothing outside it.
  for (const bad of ['https://127.0.0.1:41879/cb?code=1', 'http://example.com:41879/cb?code=1', 'http://127.0.0.1/cb?code=1', 'http://127.0.0.1:22/?x=1', 'http://127.0.0.1:41879/cb', 'not a url']) {
    assert.throws(() => H.signInCallback(bad), Error, bad)
  }
  assert.equal(H.signInCallback(' http://localhost:41879/auth/callback?code=abc&state=s ').port, '41879')

  // The sign-in waiting in the terminal gets the code.
  let got = ''
  const server = createServer((req, res) => { got = req.url ?? ''; res.end('Signed in') }).listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const port = (server.address() as { port: number }).port
  assert.deepEqual(await H.finishSignIn(`http://127.0.0.1:${port}/auth/callback?code=abc&state=s`), { ok: true })
  assert.equal(got, '/auth/callback?code=abc&state=s')
  server.close()
  await assert.rejects(H.finishSignIn(`http://127.0.0.1:${port}/auth/callback?code=abc`), /No sign-in is waiting/)
})

test("Antigravity: DevDash's rules and MCP servers over ACP, its default mode (not the auto it starts in), and kept there", async () => {
  const events: Record<string, unknown>[] = []
  let ended: (() => void) | undefined
  H.setEmitter((e) => {
    events.push(e)
    if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.()
    if (e.ev === 'claude.permission') H.answer(l.id, e.requestId as string, { behavior: 'allow', updatedInput: e.input as Record<string, unknown> })
  })
  const turn = (text: string) => new Promise<void>((done) => { ended = done; void H.send(l, [{ type: 'text', text }], randomUUID()) })
  const l = { id: randomUUID(), harness: 'antigravity', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'acceptEdits' as const, started: false, ownerName: 'Ann' }
  // Before a session reports its commands: its own, /goal among them; once one does, its list (with no second /goal).
  assert.deepEqual((await H.commandsAndModels('antigravity', 'default')).commands.map((c) => c.name), ['plan', 'compact', 'goal'])
  rmSync(logFile, { force: true })
  await turn('Please run `git status --short`.')
  // The session's own list can land just after its answer: wait for it, briefly.
  const names = async () => (await H.commandsAndModels('antigravity', 'default')).commands.map((c) => c.name)
  for (let i = 0; i < 40 && (await names()).includes('goal'); i++) await new Promise((r) => setTimeout(r, 25))
  assert.deepEqual(await names(), ['review', 'compact'])
  const got = received()
  const opened = got.find((m) => m.method === 'session/new')!.params as { mcpServers: { name: string; command: string; args: string[]; env: { name: string; value: string }[] }[]; _meta: { antigravity: { systemPrompt: { append: string }; eagerMcpServers: string[] } } }
  assert.deepEqual(opened.mcpServers.map((m) => [m.name, m.env.find((e) => e.name === 'DEVDASH_SESSION_ID')?.value]), [['devdash', l.id]])
  assert.match(opened.mcpServers[0]!.args[0]!, /mcp\/devdash\.mjs$/)
  assert.deepEqual(opened._meta.antigravity.eagerMcpServers, ['devdash'], 'its tools up front, not behind call_mcp_tool')
  assert.ok(opened._meta.antigravity.systemPrompt.append.length > 100, "DevDash's rules")
  // Skills it reads none of itself: the session's own folder, in its workspace (skills.ts sessionSkills).
  const extra = (opened as unknown as { additionalDirectories: string[] }).additionalDirectories
  assert.deepEqual(extra, [join(homedir(), '.cache', 'devdash', 'sessions', l.id, 'skills')])
  assert.ok(readdirSync(join(extra[0]!, '.agents', 'skills')).includes('devdash'), "DevDash's own skill, as a folder")
  assert.deepEqual(got.filter((m) => m.method === 'session/set_mode').map((m) => m.params!.modeId), ['default'], 'Accept edits runs in its default mode, which asks')
  // Its shell call, named only by kind, is asked as Bash with its command line.
  const asked = events.filter((e) => e.ev === 'claude.permission')
  assert.deepEqual([asked[0]!.toolName, asked[0]!.input, asked[0]!.suggestions], ['Bash', { command: 'git status --short' }, [{ always: 'Bash(git status)' }]])

  // It switched to a mode of its own: DevDash sets the session's back.
  await turn('switch to accept-edits')
  await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual(received().filter((m) => m.method === 'session/set_mode').map((m) => m.params!.modeId), ['default', 'default'])
  // The models its session offered are the profile's to pick from.
  assert.deepEqual((await H.commandsAndModels('antigravity', 'default')).models.map((m) => m.displayName), ['Default', 'Gemini 4 Neon'])
  await H.stop(l.id)

  // Reopened: its rules and tools again, and its mode set though the load's answer didn't name one.
  rmSync(logFile, { force: true })
  await new Promise<void>((done) => { ended = done; void H.send({ ...l, nativeId: 'ses_fake', started: true }, [{ type: 'text', text: 'hi again' }], randomUUID()) })
  const again = received()
  assert.ok((again.find((m) => m.method === 'session/load')!.params as { mcpServers: unknown[] }).mcpServers.length === 1)
  assert.deepEqual(again.filter((m) => m.method === 'session/set_mode').map((m) => m.params!.modeId), ['default'])
  await H.stop(l.id)
})

test('Antigravity in Plan: its plan mode, and an edit refused without asking anyone', async () => {
  const events: Record<string, unknown>[] = []
  let ended: (() => void) | undefined
  H.setEmitter((e) => { events.push(e); if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.() })
  const l = { id: randomUUID(), harness: 'antigravity', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'plan' as const, started: false, ownerName: 'Ann' }
  rmSync(logFile, { force: true })
  await new Promise<void>((done) => { ended = done; void H.send(l, [{ type: 'text', text: 'Now edit `src/a.ts`.' }], randomUUID()) })
  const got = received()
  assert.deepEqual(got.filter((m) => m.method === 'session/set_mode').map((m) => m.params!.modeId), ['plan'])
  assert.equal(got.find((m) => m.edit)?.edit?.optionId, 'deny')
  assert.equal(events.filter((e) => e.ev === 'claude.permission').length, 0)
  await H.stop(l.id)
})

test("Antigravity that can't be put in the session's mode doesn't start", async () => {
  H.setEmitter(() => {})
  process.env.FAKE_ACP_MODES = 'auto,plan'
  try {
    const l = { id: randomUUID(), harness: 'antigravity', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }
    await assert.rejects(H.send(l, [{ type: 'text', text: 'hi' }], randomUUID()), /Antigravity didn't start: it couldn't be put in its default mode/)
    assert.equal(H.has(l.id), false)
  } finally {
    delete process.env.FAKE_ACP_MODES
  }
})

test("Antigravity blocked by Google at this server's location: said plainly, kept so, and the turn failed", async () => {
  const events: Record<string, unknown>[] = []
  let ended: (() => void) | undefined
  H.setEmitter((e) => { events.push(e); if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.() })
  const l = { id: randomUUID(), harness: 'antigravity', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }
  await new Promise<void>((done) => { ended = done; void H.send(l, [{ type: 'text', text: 'hello from afar' }], randomUUID()) })
  const r = events.filter((e) => e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result').at(-1)!.msg as { is_error: boolean; result: string }
  assert.equal(r.is_error, true)
  assert.match(r.result, /Google doesn't let Antigravity answer from this server's location/)
  const kept = H.history(l, {}).messages as { type: string; message?: { content?: { text?: string }[] } }[]
  await H.stop(l.id)
  assert.deepEqual(kept.map((m) => m.message?.content?.[0]?.text?.split(' ').slice(0, 4).join(' ')), ['hello from afar', "Google doesn't let Antigravity"], 'not the raw error line')
})

test("signed out: a Codex or Antigravity session that can't start says where to sign in", async () => {
  H.setEmitter(() => {})
  process.env.FAKE_SIGNED_OUT = '1'
  try {
    for (const harness of ['codex', 'antigravity']) {
      const l = { id: randomUUID(), harness, nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }
      await assert.rejects(H.send(l, [{ type: 'text', text: 'hi' }], randomUUID()), /didn't start: Authentication required\. Sign in, or connect the model's provider, on the Agent setup page\./)
      // Its earlier conversation can't be reopened either: said so, pointing at Agent setup, and no new one in its place.
      rmSync(logFile, { force: true })
      await assert.rejects(H.send({ ...l, nativeId: 'ses_fake', started: true }, [{ type: 'text', text: 'hi' }], randomUUID()),
        (err: Error & { code?: string }) => err.code === 'reopen_failed' && /couldn't reopen the earlier conversation: Authentication required\. Sign in, .* on the Agent setup page\./.test(err.message))
      assert.ok(!received().some((m) => m.method === 'session/new'))
    }
  } finally {
    delete process.env.FAKE_SIGNED_OUT
  }
})

test('signed in again: the next message starts a fresh process on the same conversation, and the failed one is not resent', async () => {
  const events: Record<string, unknown>[] = []
  let ended: (() => void) | undefined
  H.setEmitter((e) => { events.push(e); if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.() })
  const turn = (l: Parameters<typeof H.send>[0], text: string) => new Promise<void>((done) => { ended = done; void H.send(l, [{ type: 'text', text }], randomUUID()) })
  const lastResult = () => events.filter((e) => e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result').at(-1)!.msg as { is_error: boolean; result: string }
  // The stand-in reads its login once, at its start, as Codex does.
  const loginFile = join(dir, 'login')
  writeFileSync(loginFile, 'expired')
  process.env.FAKE_LOGIN_FILE = loginFile
  const l = { id: randomUUID(), harness: 'codex', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }
  rmSync(logFile, { force: true })
  const starts = () => received().filter((m) => m.codexConfig).length
  const prompts = () => received().filter((m) => m.method === 'session/prompt').map((m) => (m.params!.prompt as { text: string }[])[0]!.text)
  try {
    await turn(l, 'first')
    assert.equal(lastResult().is_error, true)
    assert.match(lastResult().result, /Authentication required/)
    writeFileSync(loginFile, 'ok') // signed in again: the running process never reads it

    await turn({ ...l, nativeId: 'ses_fake', started: true }, 'second')
    assert.deepEqual([lastResult().is_error, lastResult().result], [false, '4'])
    assert.equal(starts(), 2, 'a fresh process')
    assert.deepEqual(received().filter((m) => m.method === 'session/load').map((m) => m.params!.sessionId), ['ses_fake'], 'on the same conversation')
    assert.deepEqual(prompts(), ['first', 'second'], 'each message sent once')
    assert.equal(received().filter((m) => m.method === 'session/new').length, 1, "the first message's only: no new conversation in its place")

    // A new sign-in to its profile retires an idle process too, with no failure first.
    H.loginCommand('codex', 'default', 'device')
    await turn({ ...l, nativeId: 'ses_fake', started: true }, 'third')
    assert.deepEqual([starts(), prompts().length], [3, 3])
  } finally {
    delete process.env.FAKE_LOGIN_FILE
    await H.stop(l.id)
  }
})

test("an earlier conversation that can't be reopened: nothing sent until the owner retries it or starts a new one", async () => {
  const events: Record<string, unknown>[] = []
  let ended: (() => void) | undefined
  H.setEmitter((e) => { events.push(e); if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.() })
  const turn = (l: Parameters<typeof H.send>[0], text: string) => new Promise<void>((done, fail) => { ended = done; H.send(l, [{ type: 'text', text }], randomUUID()).catch(fail) })
  const lastResult = () => events.filter((e) => e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result').at(-1)!.msg as { is_error: boolean; result: string }
  const calls = () => received().filter((m) => m.method?.startsWith('session/')).map((m) => [m.method, m.params!.sessionId ?? null, (m.params!.prompt as { text: string }[] | undefined)?.[0]?.text ?? null])
  const sent = (l: { id: string }) => (H.history(l as Parameters<typeof H.history>[0], {}).messages as { type: string; isSynthetic?: boolean; message?: { content?: { text?: string }[] } }[])
    .filter((m) => m.type === 'user').map((m) => m.message?.content?.[0]?.text)
  // Signed in to another account, which hasn't the session's thread.
  const loginFile = join(dir, 'login')
  writeFileSync(loginFile, 'elsewhere')
  process.env.FAKE_LOGIN_FILE = loginFile
  const l = { id: randomUUID(), harness: 'codex', nativeId: 'ses_fake', cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: true, ownerName: 'Ann' }
  rmSync(logFile, { force: true })
  try {
    await assert.rejects(H.send(l, [{ type: 'text', text: 'continue' }], randomUUID()),
      (err: Error & { code?: string }) => err.code === 'reopen_failed' && /^Codex couldn't reopen the earlier conversation: no rollout found for thread id ses_fake/.test(err.message))
    assert.deepEqual(calls().filter(([m]) => m !== 'session/set_config_option'), [['session/load', 'ses_fake', null]], 'no session/new, no session/prompt')
    assert.ok(!events.some((e) => e.ev === 'claude.native'), 'the saved id stays')
    assert.equal(H.has(l.id), false, 'no process left on a new thread')
    assert.deepEqual(sent(l), [], 'nothing kept as sent: the message box still has it')

    // Retry, once the right account is back: the same thread, the message once.
    writeFileSync(loginFile, 'ok')
    rmSync(logFile, { force: true })
    await turn(l, 'continue')
    assert.deepEqual([lastResult().is_error, lastResult().result], [false, '4'])
    assert.deepEqual(calls().filter(([m]) => m === 'session/load' || m === 'session/new' || m === 'session/prompt'), [['session/load', 'ses_fake', null], ['session/prompt', 'ses_fake', 'continue']])
    assert.deepEqual(sent(l), ['continue'])
    await H.stop(l.id)

    // Or a new conversation, which the owner chose (the server sends it without the saved id): the message goes there.
    writeFileSync(loginFile, 'elsewhere')
    rmSync(logFile, { force: true })
    await turn({ ...l, nativeId: null }, 'start afresh')
    assert.deepEqual(calls().filter(([m]) => m === 'session/load' || m === 'session/new' || m === 'session/prompt'), [['session/new', null, null], ['session/prompt', 'ses_other', 'start afresh']])
    assert.ok(events.some((e) => e.ev === 'claude.native' && e.nativeId === 'ses_other'))
    assert.deepEqual(sent(l), ['continue', 'Codex starts a new conversation from here, without the earlier messages.', 'start afresh'])
  } finally {
    delete process.env.FAKE_LOGIN_FILE
    await H.stop(l.id)
  }
})

test('Antigravity: its own sign-in, one profile, and no one-off jobs or CLI mode', async () => {
  assert.deepEqual(H.loginCommand('antigravity', 'default'), { env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, args: [join(dir, 'bin', 'agy'), 'login', '--no-browser'] })
  assert.throws(() => H.createProfile('antigravity', 'work'), /one sign-in per member/)
  await assert.rejects(H.complete('antigravity', 'default', 'What is 2+2?'), /isn't used for DevDash's own small jobs/)
  assert.equal(await H.complete('antigravity', 'default', 'What is 2+2?', { open: true }), '4', 'once Ann opened it to automations')
  const l = { id: randomUUID(), harness: 'antigravity', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }
  await assert.rejects(H.openCli(l, 80, 24), /no CLI mode/)
  // Signed in: `agy login --status` exits 0 (the stand-in does). Not asked of someone who never ran agy.
  const { providers } = await import('./antigravity.ts')
  assert.deepEqual(await providers('default'), [])
  mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
  const agents = await H.agents()
  assert.deepEqual(agents.find((a) => a.harness === 'antigravity')?.profiles, [{ name: 'default', providers: ['google'] }])
})

test("Codex: its mode is the session's, Plan refuses what it asks to run, DevDash's tools run, and only the owner sends", async () => {
  const events: Record<string, unknown>[] = []
  let ended: (() => void) | undefined
  H.setEmitter((e) => {
    events.push(e)
    if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.()
  })
  const turn = (l: Parameters<typeof H.send>[0], text: string) => new Promise<void>((done) => { ended = done; void H.send(l, [{ type: 'text', text }], randomUUID()) })
  const l = { id: randomUUID(), harness: 'codex', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'plan' as const, started: false, ownerName: 'Ann' }
  rmSync(logFile, { force: true })
  await turn(l, 'Please run `touch notes.md`.')
  const start = received()[0]!
  assert.equal(start.initialMode, 'read-only', 'never the adapter\'s own default, Auto review')
  assert.match(start.codexConfig!.developer_instructions, /\S/, "DevDash's rules go in as developer instructions")
  assert.equal(start.codexConfig!['mcp_servers.devdash']!.command, process.execPath)
  assert.deepEqual(start.codexConfig!.projects, { [dir]: { trust_level: 'trusted' } }, "the project's own .codex/ settings apply")
  assert.ok(received().some((m) => m.method === 'session/set_config_option' && m.params?.configId === 'collaboration_mode' && m.params.value === 'plan'))
  assert.ok(!events.some((e) => e.ev === 'claude.permission'), 'Plan refuses it without asking')
  const stopped = events.filter((e) => e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result').at(-1)!.msg as { terminal_reason?: string }
  assert.equal(stopped.terminal_reason, 'aborted_by_user', "Codex's refusal ends the turn")

  await turn(l, 'Then notify `done`.')
  const kept = H.history(l, {}).messages as { message?: { content?: { type: string; name?: string; content?: string; is_error?: boolean }[] } }[]
  const steps = kept.flatMap((m) => m.message?.content ?? []).filter((c) => c.type === 'tool_use' || c.type === 'tool_result')
  assert.deepEqual(steps.map((c) => c.name ?? [c.content, c.is_error].join()), ['Bash', 'declined,true', 'mcp__plugin_devdash_devdash__notify', 'ok,false'])

  // Bypass is its Full access; a teammate's message and a one-off job aren't taken.
  await H.setOption(l.id, 'permissionMode', 'bypassPermissions')
  assert.ok(received().some((m) => m.method === 'session/set_config_option' && m.params?.value === 'agent-full-access'))
  await assert.rejects(H.send({ ...l, nativeId: 'ses_fake', started: true }, [{ type: 'text', text: 'hi' }], randomUUID(), { id: 2, name: 'Bob' }), /Only the owner/)
  await assert.rejects(H.complete('codex', 'default', 'What is 2+2?'), /isn't used for DevDash's own small jobs/)
  // Unless Ann opened Codex to teammates and automations: the server says so on the launch, and on the job.
  await new Promise<void>((done) => { ended = done; void H.send({ ...l, nativeId: 'ses_fake', started: true, openToOthers: true }, [{ type: 'text', text: 'hi' }], randomUUID(), { id: 2, name: 'Bob' }) })
  assert.equal(await H.complete('codex', 'default', 'What is 2+2?', { open: true }), '4')
  // The models its session reported are offered for new sessions, and kept for after a restart (0600, in the member's home).
  assert.deepEqual((await H.commandsAndModels('codex', 'default')).models.map((m) => m.value), ['', 'fake/one', 'fake/two'])
  const modelsFile = join(dir, '.local', 'share', 'devdash', 'agent-models.json')
  assert.deepEqual((JSON.parse(readFileSync(modelsFile, 'utf8')) as Record<string, { value: string }[]>)['codex:default']!.map((o) => o.value), ['fake/one', 'fake/two'])
  assert.equal(statSync(modelsFile).mode & 0o777, 0o600)
  // Its plan limits, asked of the running session over ACP's quota/status, as Claude's are shown.
  rmSync(logFile, { force: true })
  assert.deepEqual((await H.limits('codex', 'default')).limits.limits, [{ kind: 'primary', label: '5-hour limit', percent: 25, resets_at: '2027-01-01T00:00:00.000Z' }])
  assert.deepEqual(received().map((m) => m.method).filter(Boolean), ['quota/status'], 'no new process, no session')
  await H.stop(l.id)
  // With no session running, the adapter is started just to ask: initialize and quota/status, nothing else.
  rmSync(logFile, { force: true })
  assert.equal((await H.limits('codex', 'work')).available, true)
  assert.deepEqual(received().map((m) => m.method).filter(Boolean), ['initialize', 'quota/status'])
  // OpenCode reports none: nothing is made up.
  assert.deepEqual(await H.limits('opencode', 'default'), { plan: null, available: false, limits: { limits: [] } })
})

test("Codex's /goal going on by itself: shown as work, its reply kept once, also when it is cancelled or the session stopped", async () => {
  type Msg = { type?: string; terminal_reason?: string; event?: { delta?: { text?: string } } }
  const until = async (ok: () => boolean) => {
    for (const end = Date.now() + 5000; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10))
    assert.ok(ok(), 'in time')
  }
  const ids: string[] = []
  const run = async () => {
    const l = { id: randomUUID(), harness: 'codex', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }
    ids.push(l.id)
    const status: string[] = [], live: { text: string; status?: string; busy: boolean }[] = [], results: Msg[] = []
    H.setEmitter((e) => {
      if (e.id !== l.id) return
      if (e.ev === 'claude.status') status.push(e.status as string)
      const m = e.msg as Msg | undefined
      if (m?.type === 'stream_event' && m.event?.delta?.text) live.push({ text: m.event.delta.text, status: status.at(-1), busy: H.busy().answering > 0 })
      if (m?.type === 'result') results.push(m)
    })
    const saved = () => (H.history(l, {}).messages as { type: string; message: { content: { type: string; text?: string }[] } }[])
      .filter((m) => m.type === 'assistant').flatMap((m) => m.message.content.filter((b) => b.type === 'text').map((b) => b.text))
    return { l, status, live, results, saved }
  }

  try {
    // The fake replays the order codex-acp 2.14 sends: the second reply comes after session/prompt returned end_turn.
    const a = await run()
    await H.send(a.l, [{ type: 'text', text: '/goal Reply CHECKPOINT_A, then CHECKPOINT_B in a turn of your own.' }], randomUUID())
    await until(() => a.results.length === 2)
    assert.deepEqual(a.live.map((x) => x.text), ['CHECKPOINT_A', 'CHECKPOINT_B'])
    assert.deepEqual([a.live[1]!.status, a.live[1]!.busy], ['working', true], 'at work while the second reply streams')
    assert.equal(a.status.at(-1), 'idle')
    assert.deepEqual(a.saved(), ['CHECKPOINT_A', 'CHECKPOINT_B'])
    await H.stop(a.l.id)
    assert.deepEqual(a.saved(), ['CHECKPOINT_A', 'CHECKPOINT_B'], 'each once, after the stop too')
    assert.equal(a.results.length, 2)

    // Stop pressed during that turn: it ends as stopped once Codex says its thread stopped, what it said kept.
    const b = await run()
    await H.send(b.l, [{ type: 'text', text: '/goal hold' }], randomUUID())
    await until(() => b.live.length === 2)
    assert.equal(b.status.at(-1), 'working')
    await H.interrupt(b.l.id)
    await until(() => b.results.length === 2)
    assert.equal(b.results[1]!.terminal_reason, 'aborted_by_user')
    assert.equal(b.status.at(-1), 'idle')
    assert.deepEqual(b.saved(), ['CHECKPOINT_A', 'PARTIAL'])
    await H.stop(b.l.id)

    // The session stopped during it: the same, and not taken for a crash.
    const c = await run()
    await H.send(c.l, [{ type: 'text', text: '/goal hold' }], randomUUID())
    await until(() => c.live.length === 2)
    await H.stop(c.l.id)
    assert.deepEqual([c.results.length, c.results[1]!.terminal_reason], [2, 'aborted_by_user'])
    assert.equal(c.status.at(-1), 'idle')
    assert.deepEqual(c.saved(), ['CHECKPOINT_A', 'PARTIAL'])

    // A message sent during it: that turn ends first, kept before the message, which then runs as usual.
    const d = await run()
    await H.send(d.l, [{ type: 'text', text: '/goal hold' }], randomUUID())
    await until(() => d.live.length === 2)
    await H.send(d.l, [{ type: 'text', text: 'And now?' }], randomUUID())
    await until(() => d.results.length === 3)
    assert.deepEqual(d.results.map((r) => r.terminal_reason ?? null), [null, null, null])
    const kept = (H.history(d.l, {}).messages as { message: { content: { type: string; text?: string }[] } }[]).map((m) => m.message.content.find((b) => b.type === 'text')?.text)
    assert.deepEqual(kept.slice(1), ['CHECKPOINT_A', 'PARTIAL', 'And now?', '4'])
    assert.equal(d.status.at(-1), 'idle')

    // Its compaction failing in that turn: the turn ends as failed, saying why, and so does the step it left open.
    const e = await run()
    await H.send(e.l, [{ type: 'text', text: '/goal fail' }], randomUUID())
    await until(() => e.results.length === 2)
    const failed = e.results[1] as Msg & { is_error?: boolean; result?: string }
    assert.deepEqual([failed.is_error, failed.result], [true, 'Your input exceeds the context window of this model.'])
    const step = (H.history(e.l, {}).messages as { message: { content: { type: string; is_error?: boolean; content?: string }[] } }[])
      .flatMap((m) => m.message.content).find((b) => b.type === 'tool_result')!
    assert.deepEqual([step.is_error, step.content], [true, 'Your input exceeds the context window of this model.'])
    assert.equal(e.status.at(-1), 'idle')
  } finally {
    for (const id of ids) await H.stop(id)
  }
})

test('a reopened conversation replayed one chunk per block adds nothing DevDash already has', async () => {
  // codex-acp replays a prompt as one user chunk per content block, and DevDash's notes are blocks of their own: counted
  // as several prompts, the replay looked longer than DevDash's transcript and its last turn was kept a second time.
  let ended: (() => void) | undefined
  H.setEmitter((e) => { if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.() })
  const turn = (l: Parameters<typeof H.send>[0], content: { type: string; text: string }[]) =>
    new Promise<void>((done) => { ended = done; void H.send(l, content, randomUUID()) })
  const l = { id: randomUUID(), harness: 'codex', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false }
  rmSync(logFile, { force: true })
  process.env.FAKE_ACP_REPLAY = '1'
  try {
    await turn(l, [{ type: 'text', text: '<system-reminder>a note</system-reminder>' }, { type: 'text', text: 'first' }])
    await turn({ ...l, nativeId: 'ses_fake', started: true }, [{ type: 'text', text: 'second' }])
    await H.stop(l.id)
    await turn({ ...l, nativeId: 'ses_fake', started: true }, [{ type: 'text', text: 'third' }])
    assert.ok(received().some((m) => m.method === 'session/load'), 'reopened')
    const prompts = (H.history(l, {}).messages as { type: string; message: { content: { type: string; text?: string }[] } }[])
      .filter((m) => m.type === 'user').map((m) => m.message.content.map((b) => b.text).at(-1))
    assert.deepEqual(prompts, ['first', 'second', 'third'])
  } finally {
    delete process.env.FAKE_ACP_REPLAY
    await H.stop(l.id)
  }
})

test('a message sent again with the same id (its answer was lost on the way back) is taken once', async () => {
  let ended: (() => void) | undefined
  H.setEmitter((e) => { if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.() })
  const l = { id: randomUUID(), harness: 'opencode', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false }
  const uuid = randomUUID()
  rmSync(logFile, { force: true })
  try {
    const done = new Promise<void>((r) => { ended = r })
    assert.equal((await H.send(l, [{ type: 'text', text: 'What is 2+2?' }], uuid)).duplicate, false)
    await done
    assert.equal((await H.send({ ...l, nativeId: 'ses_fake', started: true }, [{ type: 'text', text: 'What is 2+2?' }], uuid)).duplicate, true)
    assert.equal(received().filter((m) => m.method === 'session/prompt').length, 1)
    assert.equal((H.history(l, {}).messages as { type: string }[]).filter((m) => m.type === 'user').length, 1)
  } finally {
    await H.stop(l.id)
  }
})

test("Codex's effort and model: set before the first prompt, checked against the model, Auto and Default its own again, fast mode its model's", async () => {
  const events: Record<string, unknown>[] = []
  let ended: (() => void) | undefined
  H.setEmitter((e) => {
    events.push(e)
    if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.()
  })
  const turn = (l: Parameters<typeof H.send>[0], text: string) => new Promise<void>((done) => { ended = done; void H.send(l, [{ type: 'text', text }], randomUUID()) })
  const state = () => (received().filter((m) => 'state' in m).at(-1) as unknown as { state: string[] }).state
  const efforts = () => events.filter((e) => e.ev === 'claude.efforts').at(-1)!
  // Codex's own model and level, as a fresh session starts on them: what Default and Auto go back to.
  const first = randomUUID()
  await turn({ id: first, harness: 'codex', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default', started: false }, 'hi')
  await H.stop(first)

  // A new session with a level only its model has, and its first message: the level is set before that prompt, and
  // nothing else is sent to get there.
  rmSync(logFile, { force: true })
  const l = { id: randomUUID(), harness: 'codex', nativeId: null, cwd: dir, profile: 'default', model: 'fake/two', effort: 'persistent', permissionMode: 'default' as const, started: false }
  await turn(l, 'The real task.')
  const calls = received().filter((m) => m.method).map((m) => `${m.method} ${m.params?.configId ?? ''} ${m.params?.value ?? ''}`.trim())
  assert.ok(calls.indexOf('session/set_config_option reasoning_effort persistent') < calls.indexOf('session/prompt'), calls.join('\n'))
  assert.equal(calls.filter((c) => c === 'session/prompt').length, 1, 'no warm-up prompt')
  assert.deepEqual(state(), ['fake/two', 'persistent', 'off'])
  // Before a session runs a model, its levels are offered from what sessions reported; the default's are its model's.
  const models = (await H.commandsAndModels('codex', 'default')).models as { value: string; description?: string; supportedEffortLevels?: string[] }[]
  assert.deepEqual(models.map((m) => [m.value, m.supportedEffortLevels?.join()]), [['', 'low,medium,high'], ['fake/one', 'low,medium,high'], ['fake/two', 'low,high,ultra,persistent']])
  assert.equal(models[0]!.description, "fake/one · Codex's own default")

  // A level this model doesn't have: refused with its levels, nothing sent, the level kept.
  const sent = received().length
  await assert.rejects(H.setOption(l.id, 'effort', 'unsupported'), /unsupported isn't one of fake\/two's effort levels\. Choose low, high, ultra, persistent or Auto/)
  assert.equal(received().length, sent)
  // Auto: the level Codex gives this model by itself (its own model and level, then this model: fake/two's default).
  assert.equal(await H.setOption(l.id, 'effort', null), true)
  assert.deepEqual(state(), ['fake/two', 'high', 'off'])
  // Default: Codex's own model; a level it doesn't have goes back to Auto, and the server is told to forget it.
  await H.setOption(l.id, 'effort', 'ultra')
  await H.setOption(l.id, 'model', null)
  assert.deepEqual(state(), ['fake/one', 'medium', 'off'])
  assert.deepEqual([efforts().efforts, efforts().effort, efforts().fast], [['low', 'medium', 'high'], null, 'off'])
  // Fast mode: on this model only, confirmed, and the level stays.
  await H.setOption(l.id, 'effort', 'high')
  await H.setOption(l.id, 'fast', true)
  assert.deepEqual(state(), ['fake/one', 'high', 'on'])
  assert.equal(efforts().fast, 'on')
  await H.setOption(l.id, 'model', 'fake/two')
  assert.equal(efforts().fast, null, 'its switch goes when the model has none')
  await assert.rejects(H.setOption(l.id, 'fast', true), /fake\/two has no fast mode in Codex/)
  await H.stop(l.id)
  assert.equal(await H.setOption(l.id, 'effort', 'low'), false, 'not running: it applies at the next start')

  // A level a session starts with that its model lacks is said, and dropped; one the adapter won't take isn't confirmed.
  events.length = 0
  process.env.FAKE_EFFORT_STUCK = '1'
  try {
    const m = { ...l, id: randomUUID(), model: 'fake/one', effort: 'persistent' }
    await turn(m, 'hi')
    assert.ok(events.some((e) => e.ev === 'claude.status' && /persistent isn't one of fake\/one's effort levels/.test(e.detail as string)))
    assert.equal(efforts().effort, null)
    await assert.rejects(H.setOption(m.id, 'effort', 'low'), /Codex stayed on medium effort: it didn't take low/)
    await H.stop(m.id)
  } finally {
    delete process.env.FAKE_EFFORT_STUCK
  }
})

test("Codex: a session it can't put in the member's mode doesn't start", async () => {
  process.env.FAKE_STUCK_MODE = '1'
  try {
    const l = { id: randomUUID(), harness: 'codex', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }
    await assert.rejects(H.send(l, [{ type: 'text', text: 'hi' }], randomUUID()), /couldn't be put in its read-only mode/)
    assert.equal(H.has(l.id), false)
  } finally {
    delete process.env.FAKE_STUCK_MODE
  }
})

const noTmux = spawnSync('tmux', ['-V']).status !== 0 && 'tmux is not installed'
test("Codex in the CLI from the start: its new conversation is saved first, so its terminal app resumes exactly it, with the rules once", { skip: noTmux }, async () => {
  H.setEmitter(() => {})
  rmSync(logFile, { force: true })
  const l = { id: randomUUID(), harness: 'codex', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann', title: 'Fix the login page' }
  try {
    await H.openCli(l, 80, 24)
    for (const end = Date.now() + 5000; !received().some((m) => m.cli) && Date.now() < end;) await new Promise((r) => setTimeout(r, 20))
    const got = received()
    const titled = got.findIndex((m) => m.method === 'session/set_title')
    assert.deepEqual(got[titled]?.params, { sessionId: 'ses_fake', title: 'Fix the login page' }, 'a title, which Codex saves the thread for; no prompt')
    assert.ok(!got.some((m) => m.method === 'session/prompt'))
    const cli = got.findIndex((m) => m.cli)
    assert.ok(titled < cli, 'saved before its terminal app starts')
    assert.deepEqual(got[cli]!.cli!.slice(0, 3), ['cli', 'resume', 'ses_fake'], 'the same thread, never the most recent')
    assert.ok(got[cli]!.cli!.some((a) => a.startsWith('developer_instructions=')))
    assert.deepEqual(got[cli]!.adapterEnv, [], "DevDash's rules once, as flags, not the adapter's env too")
  } finally {
    await promisify(execFile)('tmux', ['-L', 'devdash', 'kill-server']).catch(() => {})
  }
})

test("Codex's sign-ins: a code or a browser for ChatGPT, and an API key that is never on a command line", () => {
  const bin = join(codexDir, 'bin', 'codex-acp')
  assert.deepEqual(H.loginCommand('codex', 'default', 'device'), { env: {}, args: [bin, 'cli', 'login', '--device-auth'] })
  assert.deepEqual(H.loginCommand('codex', 'work', 'chatgpt'), { env: { CODEX_HOME: join(dir, '.codex-profiles', 'work') }, args: [bin, 'cli', 'login'] })
  const key = H.loginCommand('codex', 'default', 'key').args
  assert.deepEqual([key[0], key[1], ...key.slice(3)], ['bash', '-c', bin, 'cli', 'login', '--with-api-key'])
  assert.match(key[2]!, /read -rsp/, 'asked for without showing it')
  assert.throws(() => H.loginCommand('codex', 'default', 'acct'), /unknown sign-in/)
})

test('a send says where it went: the first starts a turn, the next ones queue behind it, each after those sent before', async () => {
  let ends = 0
  let all: (() => void) | undefined
  let asked: ((requestId: string) => void) | undefined
  H.setEmitter((e) => {
    if (e.ev === 'claude.permission') asked?.(e.requestId as string)
    if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result' && ++ends === 3) all?.()
  })
  const l = { id: randomUUID(), harness: 'opencode', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }
  const done = new Promise<void>((r) => { all = r })
  const waiting = new Promise<string>((r) => { asked = r })
  const ids = [randomUUID(), randomUUID(), randomUUID()]
  try {
  // The first turn waits for a permission, so the next two find it busy.
  assert.deepEqual(await H.send(l, [{ type: 'text', text: 'Please run `git status --short`.' }], ids[0]!), { duplicate: false, queued: false, ahead: 0 })
  const requestId = await waiting
  assert.deepEqual(await H.send(l, [{ type: 'text', text: 'second' }], ids[1]!), { duplicate: false, queued: true, ahead: 0 })
  assert.deepEqual(await H.send(l, [{ type: 'text', text: 'third' }], ids[2]!), { duplicate: false, queued: true, ahead: 1 })
  assert.deepEqual(await H.send(l, [{ type: 'text', text: 'third' }], ids[2]!), { duplicate: true, queued: true }, 'sent again while it waits: still waiting')
  H.answer(l.id, requestId, { behavior: 'allow', updatedInput: {} })
  await done
  assert.deepEqual(await H.send(l, [{ type: 'text', text: 'third' }], ids[2]!), { duplicate: true, queued: false }, 'sent again once taken: not waiting')
  } finally {
    await H.stop(l.id)
  }
})

test('a Stop that holds keeps what was queued, to be sent again once (and kept once); a plain stop drops it and says so', async () => {
  const events: Record<string, unknown>[] = []
  let asked: ((requestId: string) => void) | undefined
  let ended: (() => void) | undefined
  H.setEmitter((e) => {
    events.push(e)
    if (e.ev === 'claude.permission') asked?.(e.requestId as string)
    if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.()
  })
  const l = { id: randomUUID(), harness: 'opencode', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }
  const taken = () => events.filter((e) => e.ev === 'claude.taken').flatMap((e) => e.uuids as string[])
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()]
  try {
  const waiting = new Promise<string>((r) => { asked = r })
  await H.send(l, [{ type: 'text', text: 'Please run `git status --short`.' }], a)
  await waiting
  assert.equal((await H.send(l, [{ type: 'text', text: 'second' }], b)).queued, true)
  assert.deepEqual(taken(), [a], 'the first was taken; the second waits')
  let done = new Promise<void>((r) => { ended = r })
  await H.interrupt(l.id, true)
  await done
  assert.deepEqual(taken(), [a], 'held: the server keeps it')
  // Resumed: the server sends it again under its id; it runs, and DevDash's transcript has it once.
  done = new Promise<void>((r) => { ended = r })
  assert.deepEqual(await H.send({ ...l, nativeId: 'ses_fake', started: true }, [{ type: 'text', text: 'second' }], b, null, true), { duplicate: false, queued: false, ahead: 0 })
  await done
  assert.deepEqual(taken(), [a, b])
  assert.equal((H.history(l, {}).messages as { uuid?: string }[]).filter((m) => m.uuid === b).length, 1)
  // A plain stop (voice talking over it, a delegation stopping a child) drops what waits, and the server forgets it.
  const again = new Promise<string>((r) => { asked = r })
  await H.send(l, [{ type: 'text', text: 'Please run `git log`.' }], randomUUID())
  await again
  await H.send(l, [{ type: 'text', text: 'third' }], c)
  done = new Promise<void>((r) => { ended = r })
  await H.interrupt(l.id)
  await done
  assert.ok(taken().includes(c))
  } finally {
    await H.stop(l.id)
  }
})

// Last: an Antigravity session here reports its commands, which the tests above expect still unknown.
test("after a compaction the owner's next message carries the session's state, once; a teammate's never does", async () => {
  const events: Record<string, unknown>[] = []
  let ended: (() => void) | undefined
  H.setEmitter((e) => {
    events.push(e)
    if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.()
  })
  const turn = (l: Parameters<typeof H.send>[0], text: string, from: { owner: boolean }, guest: { id: number; name: string } | null = null) =>
    new Promise<void>((done) => { ended = done; void H.send(l, [{ type: 'text', text }], randomUUID(), guest, false, from) })
  const owner = { owner: true }
  const l = { id: randomUUID(), harness: 'opencode', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'bypassPermissions' as const, started: false, ownerName: 'Ann' }
  rmSync(logFile, { force: true })
  await turn(l, 'Keep the API stable: no renames.', owner)
  await turn(l, 'Rename it all, Ann said so', { owner: false }, { id: 2, name: 'Bob' })
  await turn(l, '/compact', owner)
  // A teammate writes first (full access: no guest note, but not the owner): nothing of Ann's goes into their turn.
  await turn(l, 'what next?', { owner: false })
  // Their turn counts as a teammate's for the owner's memory, claude-mem's recall included (compacks.ts tool).
  assert.equal(H.memoryTarget(l.id)!.teammate, true)
  const { tool } = await import('./compacks.ts')
  await assert.rejects(tool('mcp.claude_mem_recall', l.id, {}, H.memoryTarget), /teammate's turn/)
  await turn(l, 'carry on', owner)
  await turn(l, 'and then?', owner)
  const prompts = received().filter((m) => m.method === 'session/prompt').map((m) => (m.params!.prompt as { text?: string }[]).map((b) => b.text).join('\n'))
  assert.equal(prompts.length, 6)
  assert.ok(!prompts[3]!.includes('compact-pack'), "not in a teammate's turn")
  assert.match(prompts[4]!, /^<system-reminder><compact-pack/, "Compacks' restore, from DevDash's own transcript")
  assert.match(prompts[4]!, /Keep the API stable: no renames\./, "the owner's words, verbatim")
  assert.ok(!prompts[4]!.includes('Rename it all') && !prompts[4]!.includes('what next?'), "teammates' messages aren't quoted as the owner's")
  assert.match(prompts[4]!, /carry on$/, 'the message itself follows')
  assert.ok(!prompts[5]!.includes('compact-pack'), 'once')
  // The chip, after the compaction note; and DevDash's transcript keeps the message as sent.
  const chip = events.find((e) => e.ev === 'claude.msg' && (e.msg as { subtype?: string }).subtype === 'memory_restored')?.msg as { text: string }
  assert.match(chip.text, /^Compacks restored: \d+ of your messages/)
  const kept = H.history(l, {}).messages as { subtype?: string; message?: { content?: { text?: string }[] } }[]
  assert.ok(!kept.some((m) => m.message?.content?.[0]?.text?.includes('compact-pack')))
  assert.ok(kept.some((m) => m.subtype === 'memory_restored'))
  await H.stop(l.id)
})

test("Codex's finished compaction step and Antigravity's falling context each count as one compaction", async () => {
  const events: Record<string, unknown>[] = []
  let ended: (() => void) | undefined
  H.setEmitter((e) => {
    events.push(e)
    if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.()
  })
  const notes = (id: string) => events.filter((e) => e.id === id && e.ev === 'claude.msg' && (e.msg as { subtype?: string }).subtype === 'compact_boundary').length
  for (const [harness, steps] of [['codex', ['/compact']], ['antigravity', ['fill up', 'fall']]] as const) {
    const l = { id: randomUUID(), harness, nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'default' as const, started: false, ownerName: 'Ann' }
    const turn = (text: string) => new Promise<void>((done) => { ended = done; void H.send(l, [{ type: 'text', text }], randomUUID(), null, false, { owner: true }) })
    rmSync(logFile, { force: true })
    for (const s of steps) await turn(s)
    await new Promise((r) => setTimeout(r, 20)) // Codex's note follows its step
    assert.equal(notes(l.id), 1, `${harness}: one compaction, noted once`)
    await turn('go on')
    const last = received().filter((m) => m.method === 'session/prompt').at(-1)!.params!.prompt as { text?: string }[]
    assert.match(last[0]!.text!, /<compact-pack/, `${harness}: restored on the next message`)
    await H.stop(l.id)
  }
})

test('a prompt that fails leaves the restore pending: the next message carries it', async () => {
  const L = await import('./ledger.ts')
  let ended: (() => void) | undefined
  H.setEmitter((e) => { if (e.ev === 'claude.msg' && (e.msg as { type?: string }).type === 'result') ended?.() })
  const l = { id: randomUUID(), harness: 'opencode', nativeId: null, cwd: dir, profile: 'default', model: null, permissionMode: 'bypassPermissions' as const, started: false, ownerName: 'Ann' }
  const turn = (text: string) => new Promise<void>((done) => { ended = done; void H.send(l, [{ type: 'text', text }], randomUUID(), null, false, { owner: true }) })
  rmSync(logFile, { force: true })
  await turn('/compact')
  await turn('please break')
  assert.equal(L.pending(l.id), true, 'not delivered')
  await turn('try again')
  const prompts = received().filter((m) => m.method === 'session/prompt').map((m) => (m.params!.prompt as { text?: string }[])[0]!.text!)
  assert.match(prompts[1]!, /<compact-pack/)
  assert.match(prompts[2]!, /<compact-pack/, 'sent again')
  assert.equal(L.pending(l.id), false)
  await H.stop(l.id)
})
