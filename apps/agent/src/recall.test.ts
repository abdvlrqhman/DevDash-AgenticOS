import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

// The memory before Compacks, read-only (recall.ts), and the memory choice per mode, in a home of this test's own.
const home = mkdtempSync(join(tmpdir(), 'dd-recall-'))
process.env.HOME = home
const store = join(home, 'memory.db')
process.env.DEVDASH_MEMORY_DB = store
const R = await import('./recall.ts')
const C = await import('./compacks.ts')
const M = await import('./memory-mode.ts')
const { flagSettings, systemAppend } = await import('./claude.ts')
const { sessionMcp } = await import('./harness.ts')
test.after(() => { R.close(); rmSync(home, { recursive: true, force: true }) })

type Row = { kind?: string; type?: string; title: string; body: string; project?: string; files?: string; teammate?: number; at?: number; superseded?: number; session?: string; cwd?: string }
/** A store as the memory before Compacks left it: its table, no index yet (the agent indexes it again on opening). */
function fixture(rows: Row[], path = store) {
  R.close()
  rmSync(path, { force: true })
  const d = new DatabaseSync(path)
  d.exec(`create table memories (id integer primary key, kind text not null, type text not null, title text not null, body text not null,
      session_id text, session_title text, project text, cwd text, agent text, files text not null default '', teammate integer not null default 0,
      created_at integer not null, valid_until integer, superseded_by integer, key text not null unique, hash text not null);`)
  const ins = d.prepare('insert into memories (kind, type, title, body, project, files, teammate, created_at, superseded_by, session_id, cwd, key, hash) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  rows.forEach((r, i) => ins.run(r.kind ?? 'turn', r.type ?? 'change', r.title, r.body, r.project ?? null, r.files ?? '', r.teammate ?? 0, r.at ?? 1_700_000_000_000 + i, r.superseded ?? null, r.session ?? null, r.cwd ?? null, `k${i}`, `h${i}`))
  d.close()
}

test('the store is searched read-only by bm25 with filters, Arabic normalized, and replaced entries stay readable', () => {
  fixture([
    { kind: 'pin', type: 'decision', title: 'Chroma stays off', body: 'Chroma off: it starts a Python server on port 8000 per member.', project: 'devdash' },
    { title: '1M context by default', body: 'Sessions compact at the full 1M context window', project: 'devdash', files: '/srv/p/apps/agent/src/claude.ts', at: Date.parse('2026-11-01') },
    { title: 'Unrelated', body: 'the Python packaging docs', project: 'shop' },
    { kind: 'pin', type: 'decision', title: 'قرار', body: 'قرأت الميموري اليوم وقررنا إبقاء المكتبة القديمة', project: 'ar' },
    { kind: 'pin', type: 'constraint', title: 'Port 3000', body: 'The API listens on port 3000', project: 'p1', superseded: 6 },
    { kind: 'pin', type: 'constraint', title: 'Port 4000', body: 'The API listens on port 4000', project: 'p1' },
  ])
  assert.equal(R.search('why did we disable Chroma?')[0]!.id, 1, 'a natural question finds it (stop words out, all words then any)')
  assert.equal(R.search('1M context-default')[0]!.id, 2, 'odd tokens are quoted, not MATCH syntax')
  assert.deepEqual(R.search('python', { project: 'shop' }).map((h) => h.id), [3])
  assert.deepEqual(R.search('', { file: 'claude.ts' }).map((h) => h.id), [2])
  for (const q of ['ميموري', 'الميموري', 'والميموري', 'المكتبه', 'ابقاء']) assert.deepEqual(R.search(q, { project: 'ar' }).map((h) => h.id), [4], q)
  assert.deepEqual(R.search('api listens').map((h) => h.id), [6])
  assert.match(R.get([5]), /superseded by #6/)
  assert.deepEqual(R.timeline(6, 5, 5).map((r) => r.id), [5, 6], "the project's entries around it, in order")
  assert.match(R.indexLine(R.search('chroma')[0]!), /^#1 \d{4}-\d\d-\d\d decision\/pin · devdash · Chroma stays off.*\(~\d+ tok\)$/)
  assert.deepEqual(R.pins().map((p) => p.id), [1, 4, 5, 6], 'every pin, replaced ones too, for the migration')
  assert.equal(R.arabic('الميموري والميموري بالميموري للميموري وميموري'), 'ميموري ميموري ميموري ميموري ميموري')
  assert.equal(R.arabic('Fix the export, naïve café'), 'Fix the export, naïve café', 'other text as it is')
})

test('retention still drops old turns, cards and summaries; pins, commits and imports stay', () => {
  const day = 86_400_000, now = Date.parse('2027-06-01')
  fixture([...['turn', 'digest', 'summary', 'pin', 'commit', 'import'].map((kind) => ({ kind, title: `old ${kind}`, body: 'b', at: now - 200 * day })), { title: 'recent turn', body: 'b', at: now - 10 * day }])
  R.prune(180, now)
  assert.deepEqual(R.search('', { superseded: true, limit: 50 }).map((h) => h.kind).sort(), ['commit', 'import', 'pin', 'turn'])
})

test('memory_search, memory_get and memory_timeline still answer from it, and never in a teammate\'s turn', async () => {
  fixture([{ kind: 'commit', type: 'fix', title: 'Login no longer double-hashes', body: 'bcrypt cost 15 made login slow', project: 'shop' }])
  process.env.COMPACKS_BIN = join(import.meta.dirname, 'testdata', 'fake-compacks.mjs')
  const id = randomUUID()
  const file = join(home, `${id}.jsonl`)
  writeFileSync(file, '{}\n')
  let teammate = false
  const target = () => ({ file, cwd: home, teammate, memory: M.effective({ mode: 'devdash' }) })
  const found = await C.tool('mcp.memory_search', id, { query: 'login bcrypt' }, target)
  assert.match(found, /"name":"compacks_search"/, 'Compacks searches every session of the project')
  assert.match(found, /"all":true/)
  assert.match(found, /From the memory before Compacks[\s\S]*#1 .*Login no longer double-hashes/)
  assert.match(await C.tool('mcp.memory_get', id, { ids: [1] }, target), /bcrypt cost 15/)
  assert.match(await C.tool('mcp.memory_timeline', id, { id: 1 }, target), /#1 /)
  teammate = true
  for (const t of ['memory_search', 'memory_get', 'memory_timeline']) await assert.rejects(C.tool(`mcp.${t}`, id, { query: 'x', ids: [1], id: 1 }, target), /teammate's turn/, t)
})

test('the default: both for a member who had claude-mem on, Compacks otherwise', () => {
  const h = mkdtempSync(join(tmpdir(), 'dd-cm-'))
  assert.equal(M.effective(null, () => M.claudeMemEnabled(h)).mode, 'devdash')
  mkdirSync(join(h, '.claude-profiles', 'work'), { recursive: true })
  writeFileSync(join(h, '.claude-profiles', 'work', 'settings.json'), JSON.stringify({ enabledPlugins: { 'claude-mem@thedotmack': true } }))
  assert.equal(M.effective(null, () => M.claudeMemEnabled(h)).mode, 'both')
  assert.equal(M.effective({ mode: 'off' }, () => true).mode, 'off', 'a choice wins')
  rmSync(h, { recursive: true, force: true })
})

/** The DevDash MCP server's tool list for a session, as an agent sees it (no socket: nothing else answers). */
async function listedTools(memory: string): Promise<string[]> {
  const p = spawn(process.execPath, [join(import.meta.dirname, '../../../packages/claude-plugin/mcp/devdash.mjs')], { env: { PATH: process.env.PATH, DEVDASH_MEMORY: memory }, stdio: ['pipe', 'pipe', 'inherit'] })
  p.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
  let out = ''
  for await (const d of p.stdout) out += d
  return (JSON.parse(out.split('\n')[0]!).result.tools as { name: string }[]).map((t) => t.name).filter((n) => M.ALL_TOOLS.includes(n)).sort()
}

test('enforcement matrix: per mode, Claude Code and the ACP agents get the same tools, rules, restore, brief, and claude-mem or not', async () => {
  const cm = { command: ['node', '/cm/scripts/mcp-server.cjs'], env: { CLAUDE_PLUGIN_ROOT: '/cm' } }
  const want = {
    devdash: { tools: [...M.ALL_TOOLS].sort(), rules: /Memory is Compacks: [\s\S]*compacks_pin[\s\S]*compacks_search[\s\S]*compacks_pack/, restore: true, brief: true, claudeMem: false, plugin: false },
    'claude-mem': { tools: [...M.STATE_TOOLS].sort(), rules: /^If your context was just compacted/m, restore: true, brief: false, claudeMem: true, plugin: undefined },
    both: { tools: [...M.ALL_TOOLS].sort(), rules: /compacks_search/, restore: true, brief: true, claudeMem: true, plugin: undefined },
    off: { tools: [], rules: null, restore: false, brief: false, claudeMem: false, plugin: false },
  } as const
  for (const mode of M.MODES) {
    const mem = M.effective({ mode })
    const w = want[mode]
    const tools = M.toolsOf(mem)
    // Claude Code: rules in its system prompt, claude-mem on or off for this session alone, the MCP list from DEVDASH_MEMORY.
    const rules = systemAppend({ id: randomUUID(), cwd: '/x', profile: 'default', permissionMode: 'default', started: false, memory: { mode } })
    if (w.rules) assert.match(rules, w.rules, mode)
    else assert.ok(!/compacks_|memory_pin|session_state_get|memory_search/.test(rules), `${mode}: no memory rules`)
    // Off for this session alone when the choice leaves it out; with it, the profile's own install decides.
    assert.equal(flagSettings({}, null, mem)?.enabledPlugins?.['claude-mem@thedotmack'], w.plugin, mode)
    assert.deepEqual(await listedTools(tools), w.tools, `${mode}: tools listed`)
    // ACP agents: the same rules file (systemAppend), DEVDASH_MEMORY in the MCP server's env, claude-mem's search server or not.
    const mcp = sessionMcp({ id: 's', harness: 'opencode' }, mem, () => cm)
    assert.equal((mcp.devdash as { environment: Record<string, string> }).environment.DEVDASH_MEMORY, tools)
    assert.equal('claude-mem' in mcp, w.claudeMem, `${mode}: claude-mem recall on the other agents`)
    assert.equal(M.restoreOn(mem), w.restore, `${mode}: restore`)
    assert.equal(M.briefOn(mem), w.brief, `${mode}: brief`)
  }
  assert.ok(!('claude-mem' in sessionMcp({ id: 's', harness: 'codex', openToOthers: true }, M.effective({ mode: 'both' }), () => cm)),
    "not where a teammate's turn runs past the guest gate (Codex opened to teammates)")
  assert.ok('claude-mem' in sessionMcp({ id: 's', harness: 'codex' }, M.effective({ mode: 'both' }), () => cm))
  assert.equal(M.restoreOn(M.effective({ mode: 'claude-mem', restore: false })), false, 'the restore option holds in claude-mem mode')
  assert.equal(M.toolsOf(M.effective({ mode: 'claude-mem', restore: false })), 'none')
  assert.deepEqual(await listedTools(''), await listedTools('all'), 'no variable (an older agent): all, as before')
})

test("claude-mem's recall on the other agents asks the agent before each call, and is refused in a teammate's turn", async () => {
  const { createServer } = await import('node:net')
  const { createInterface } = await import('node:readline')
  // A stand-in for claude-mem's MCP server: lists a read and a write tool, answers every call.
  const fake = join(home, 'cm-server.cjs')
  writeFileSync(fake, `require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l)
    const result = m.method === 'tools/list' ? { tools: [{ name: 'search' }, { name: 'add_observation' }] } : { content: [{ type: 'text', text: 'from claude-mem' }] }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n') })`)
  // The member's agent socket, answering as main.ts does (compacks.tool), for a session whose turn is the owner's or a teammate's.
  const id = randomUUID()
  let teammate = false
  const sock = join(home, 'agent.sock')
  const agent = createServer((c) => createInterface({ input: c }).once('line', async (l) => {
    const r = JSON.parse(l) as { method: string; params: { sessionId: string; args: Record<string, unknown> } }
    const target = () => ({ file: null, cwd: '/x', teammate, memory: M.effective({ mode: 'claude-mem', restore: false }) })
    try { c.end(`${JSON.stringify({ ok: true, result: await C.tool(r.method, r.params.sessionId, r.params.args, target) })}\n`) } catch (err) { c.end(`${JSON.stringify({ error: (err as Error).message })}\n`) }
  }))
  await new Promise<void>((r) => agent.listen(sock, r))
  const start = (env: Record<string, string>) => {
    const p = spawn(process.execPath, [join(import.meta.dirname, '../../../packages/claude-plugin/mcp/claude-mem-recall.mjs'), fake], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'inherit'] })
    const waiting = new Map<number, (m: { result?: { content?: unknown[]; tools?: { name: string }[] }; error?: { message: string } }) => void>()
    createInterface({ input: p.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id) })
    let n = 0
    const ask = (method: string, params: unknown = {}) => new Promise<Parameters<NonNullable<ReturnType<typeof waiting.get>>>[0]>((r) => { waiting.set(++n, r); p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`) })
    return { p, ask }
  }
  try {
    const { p, ask } = start({ DEVDASH_AGENT_SOCKET: sock, DEVDASH_SESSION_ID: id })
    assert.deepEqual((await ask('tools/list')).result!.tools!.map((t) => t.name), ['search'], 'read-only tools listed')
    assert.ok((await ask('tools/call', { name: 'search', arguments: { query: 'x' } })).result, "the owner's turn: it runs")
    teammate = true
    assert.match((await ask('tools/call', { name: 'search', arguments: { query: 'x' } })).error!.message, /teammate's turn/)
    teammate = false
    assert.ok((await ask('tools/call', { name: 'search', arguments: { query: 'x' } })).result, "the owner's again")
    p.kill()
    const blind = start({})
    assert.match((await blind.ask('tools/call', { name: 'search', arguments: {} })).error!.message, /cannot check/, 'no way to ask: refused')
    blind.p.kill()
  } finally { agent.close() }
  assert.deepEqual((sessionMcp({ id, harness: 'opencode' }, M.effective({ mode: 'both' }), () => ({ command: ['node'], env: {} }))['claude-mem'] as { environment: Record<string, string> }).environment.DEVDASH_SESSION_ID, id)
})

test('switching modes never deletes stored memory', () => {
  fixture([{ title: 'kept', body: 'b' }])
  const before = R.stats().total
  for (const mode of M.MODES) M.effective({ mode }) // the choice lives on the server; nothing here touches the store
  assert.equal(R.stats().total, before)
})

