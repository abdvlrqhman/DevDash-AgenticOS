import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
Object.assign(process.env, { HOME: dir, DEVDASH_OPENCODE_HOME: dir, DEVDASH_ANTIGRAVITY_HOME: dir, DEVDASH_CODEX_HOME: codexDir, FAKE_ACP_LOG: logFile })
const H = await import('./harness.ts')
const received = () => readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as {
  method?: string; params?: Record<string, unknown>; config?: { permissions: unknown[] }; edit?: { optionId?: string }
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
  rmSync(logFile, { force: true })
  await turn('Please run `git status --short`.')
  const got = received()
  const opened = got.find((m) => m.method === 'session/new')!.params as { mcpServers: { name: string; command: string; args: string[]; env: { name: string; value: string }[] }[]; _meta: { antigravity: { systemPrompt: { append: string }; eagerMcpServers: string[] } } }
  assert.deepEqual(opened.mcpServers.map((m) => [m.name, m.env.find((e) => e.name === 'DEVDASH_SESSION_ID')?.value]), [['devdash', l.id]])
  assert.match(opened.mcpServers[0]!.args[0]!, /mcp\/devdash\.mjs$/)
  assert.deepEqual(opened._meta.antigravity.eagerMcpServers, ['devdash'], 'its tools up front, not behind call_mcp_tool')
  assert.ok(opened._meta.antigravity.systemPrompt.append.length > 100, "DevDash's rules")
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
    }
  } finally {
    delete process.env.FAKE_SIGNED_OUT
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
  assert.deepEqual(start.codexConfig!.projects, { [dir]: { trust_level: 'untrusted' } }, "a repository's .codex/ rules don't apply")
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

test("Codex's sign-ins: a code or a browser for ChatGPT, and an API key that is never on a command line", () => {
  const bin = join(codexDir, 'bin', 'codex-acp')
  assert.deepEqual(H.loginCommand('codex', 'default', 'device'), { env: {}, args: [bin, 'cli', 'login', '--device-auth'] })
  assert.deepEqual(H.loginCommand('codex', 'work', 'chatgpt'), { env: { CODEX_HOME: join(dir, '.codex-profiles', 'work') }, args: [bin, 'cli', 'login'] })
  const key = H.loginCommand('codex', 'default', 'key').args
  assert.deepEqual([key[0], key[1], ...key.slice(3)], ['bash', '-c', bin, 'cli', 'login', '--with-api-key'])
  assert.match(key[2]!, /read -rsp/, 'asked for without showing it')
  assert.throws(() => H.loginCommand('codex', 'default', 'acct'), /unknown sign-in/)
})
