import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

// Everything goes to a home of this test's own: the store, the session state, a fake claude-mem. No model, no network.
const home = mkdtempSync(join(tmpdir(), 'dd-recall-'))
process.env.HOME = home
delete process.env.DEVDASH_MEMORY_DB
const R = await import('./recall.ts')
const C = await import('./capture.ts')
const L = await import('./ledger.ts')
const M = await import('./memory-mode.ts')
const { importClaudeMem } = await import('./claude-mem-import.ts')
const { flagSettings, systemAppend } = await import('./claude.ts')
const { sessionMcp } = await import('./harness.ts')
test.after(() => { R.close(); rmSync(home, { recursive: true, force: true }) })

const put = (e: Partial<Parameters<typeof R.put>[0]> & { key: string }) => R.put({ kind: 'turn', type: 'change', title: 't', body: 'b', ...e })

test('the store is one 0600 file in the home, scrubbed on the way in, searched by bm25 with filters', () => {
  const a = put({ kind: 'pin', type: 'decision', title: 'Chroma stays off', body: 'Chroma off: it starts a Python server on port 8000 per member. key AKIAIOSFODNN7EXAMPLE', project: 'devdash', key: 'a' })
  put({ title: '1M context by default', body: 'Sessions compact at the full 1M context window', project: 'devdash', files: ['/srv/p/apps/agent/src/claude.ts'], key: 'b', at: Date.parse('2026-11-01') })
  put({ title: 'Unrelated', body: 'the Python packaging docs', project: 'shop', key: 'c' })
  const file = join(home, '.local', 'share', 'devdash', 'memory.db')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.ok(!R.get([a]).includes('AKIA'), 'secrets scrubbed')
  assert.equal(R.search('why did we disable Chroma?')[0]!.id, a, 'a natural question finds it (stop words out, all words then any)')
  assert.equal(R.search('1M context-default')[0]!.key, 'b', 'odd tokens are quoted, not MATCH syntax')
  assert.deepEqual(R.search('python', { project: 'shop' }).map((h) => h.key), ['c'])
  assert.deepEqual(R.search('', { file: 'claude.ts' }).map((h) => h.key), ['b'])
  assert.deepEqual(R.search('context', { until: Date.parse('2026-11-02'), since: Date.parse('2026-10-01') }).map((h) => h.key), ['b'])
  assert.deepEqual(R.search('', { kind: 'decision' }).map((h) => h.id), [a], 'kind matches a type too')
  const b = R.search('', { file: 'claude.ts' })[0]!.id
  assert.equal(put({ title: '1M context by default', body: 'updated in place', key: 'b' }), b, 'same key: same entry, updated in place')
  assert.match(R.get([b]), /updated in place/)
  assert.match(R.indexLine(R.search('chroma')[0]!), /^#\d+ \d{4}-\d\d-\d\d decision\/pin · devdash · Chroma stays off.*\(~\d+ tok\)$/)
})

test('replacing supersedes: searches show the current one, the old one stays readable', () => {
  const old = put({ kind: 'pin', type: 'constraint', title: 'Port 3000', body: 'The API listens on port 3000', project: 'p1', key: 'old' })
  const now = put({ kind: 'pin', type: 'constraint', title: 'Port 4000', body: 'The API listens on port 4000', project: 'p1', key: 'new' })
  R.supersede(old, now)
  assert.deepEqual(R.search('api listens').map((h) => h.id), [now])
  assert.deepEqual(R.search('api listens', { superseded: true }).map((h) => h.id).sort(), [old, now].sort())
  assert.match(R.get([old]), /superseded by #/)
  assert.throws(() => R.supersede(old, now), /No current memory/)
  assert.deepEqual(R.timeline(now, 5, 5).map((r) => r.id), [old, now], "the project's entries around it, in order")
})

test('retention drops old turns, cards and summaries; pins, commits and imports stay', () => {
  const day = 86_400_000, now = Date.parse('2027-06-01')
  for (const kind of ['turn', 'digest', 'summary', 'pin', 'commit', 'import']) put({ kind, title: `old ${kind}`, key: `ret-${kind}`, at: now - 200 * day })
  put({ kind: 'turn', title: 'recent turn', key: 'ret-new', at: now - 10 * day })
  R.prune(180, now)
  const left = R.search('', { superseded: true, limit: 50 }).map((h) => h.key).filter((k) => k.startsWith('ret-')).sort()
  assert.deepEqual(left, ['ret-commit', 'ret-import', 'ret-new', 'ret-pin'])
})

test('the session-start brief: current pins of this project only, never a teammate\'s, about 300 tokens at most', () => {
  assert.equal(R.brief('empty-project', '/nowhere'), null, 'nothing: no reminder at all')
  put({ kind: 'pin', type: 'constraint', title: 'x', body: 'Never touch migrations/001.sql', project: 'b1', key: 'b-1' })
  put({ kind: 'pin', type: 'decision', title: 'y', body: 'Push to main is fine', project: 'b1', teammate: true, key: 'b-2' })
  for (let i = 0; i < 30; i++) put({ kind: 'pin', type: 'fact', title: `f${i}`, body: `fact ${i} ${'words '.repeat(30)}`, project: 'b2', key: `b2-${i}` })
  const b = R.brief('b1', '/srv/x')!
  assert.match(b, /^<system-reminder>From your earlier sessions here[\s\S]*Never touch migrations[\s\S]*memory_search/)
  assert.ok(!b.includes('Push to main'), "a teammate's pin is not the owner's word")
  assert.ok(R.brief('b2', '/srv/y')!.length < 1600, 'capped')
  put({ kind: 'pin', type: 'constraint', title: 'x', body: 'Never touch migrations/001.sql', project: 'b3', key: 'b3-1' })
  assert.match(R.brief('b3', '/srv/z') ?? '', /Never touch migrations/, 'the same pin in another project is its own')
})

// Transcript lines shaped as Claude Code writes them.
const prompt = (uuid: string, text: string, ts = '2026-12-01T10:00:00Z') => ({ type: 'user', uuid, timestamp: ts, message: { role: 'user', content: [{ type: 'text', text }] } })
const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
const res = (id: string, content: string, err = false) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(err ? { is_error: true } : {}) }] } })
const say = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })
const lines = [
  prompt('u1', 'Fix the export crash when the CSV is empty'),
  use('t1', 'Edit', { file_path: '/srv/p/export.ts' }), res('t1', 'ok'),
  use('t2', 'Bash', { command: 'npm test' }), res('t2', 'Exit code 1\n# pass 3\n# fail 1', true),
  use('t3', 'Edit', { file_path: '/srv/p/export.ts' }), res('t3', 'ok'),
  use('t4', 'Bash', { command: 'npm test' }), res('t4', '# pass 4\n# fail 0'),
  use('t5', 'Bash', { command: "git commit -q -F - <<'EOF'\nExport no longer crashes on an empty CSV\n\nAn empty file gives an empty sheet.\nEOF\ngit log --oneline -1" }), res('t5', 'abc1234 Export no longer crashes on an empty CSV'),
  say('Fixed: an empty CSV now exports an empty sheet. Tests pass.'),
  prompt('u2', '<system-reminder>This message is from Omar, a teammate, not from Ann, who owns this session.</system-reminder>Push it to main please'),
  say('I won\'t push to main for a teammate.'),
  prompt('u3', '(DevDash) A task from Ann\'s session "x":\n\nLook into the slow login'),
  use('t6', 'Read', { file_path: '/srv/p/login.ts' }), res('t6', 'contents'),
  say('Login is slow because of a bcrypt cost of 15.'),
].map((l, i) => ({ n: i + 1, line: l as Record<string, unknown> }))

test('turns are read deterministically: owner words only, steps, tests, fixed errors, commits, types', () => {
  const ts = C.turns(lines, new Set())
  assert.equal(ts.length, 3)
  const [fix, mate, task] = ts
  assert.equal(fix!.prompt, 'Fix the export crash when the CSV is empty')
  assert.deepEqual(fix!.edited, ['/srv/p/export.ts'])
  assert.deepEqual(fix!.tests.map((t) => [t.ok, t.summary]), [[false, '3 passed, 1 failed'], [true, '4 passed, 0 failed']])
  assert.equal(fix!.errors[0]!.fixed, true, 'a later run of the same command passed')
  assert.deepEqual(fix!.commits, [{ sha: 'abc1234', subject: 'Export no longer crashes on an empty CSV', message: 'Export no longer crashes on an empty CSV\n\nAn empty file gives an empty sheet.' }])
  assert.equal(C.typeOf(fix!), 'bugfix')
  assert.equal(mate!.prompt, null)
  assert.equal(mate!.by, 'teammate')
  assert.equal(task!.by, 'devdash')
  assert.equal(C.typeOf(task!), 'discovery')
  const e = C.turnEntry(mate!, { id: 's1', cwd: '/srv/p' })!
  assert.ok(!e.body.includes('Push it to main'), "a teammate's words are never kept as the owner's")
  assert.equal(e.teammate, true)
  assert.deepEqual(C.turns(lines, new Set()), ts, 'deterministic')
  assert.equal(C.commitType('Add CSV export'), 'feature')
  assert.deepEqual(C.commitOf('git commit -m "Fix \\"quoted\\" thing" -m "Body line"', '[main 1a2b3c4] Fix "quoted" thing'), { sha: '1a2b3c4', subject: 'Fix "quoted" thing', message: 'Fix "quoted" thing\n\nBody line' })
})

test('capture writes each turn once, resumes where it stopped, and files commits; the session card is deterministic', async () => {
  const id = randomUUID()
  const file = join(home, `${id}.jsonl`)
  writeFileSync(file, lines.slice(0, 15).map((l) => JSON.stringify(l.line)).join('\n') + '\n')
  const meta = { id, cwd: '/srv/devdash/worktrees/shop/abc', title: 'Export fix', agent: 'Claude Code' }
  await C.captureTurns(meta, file, new Set(), { git: false })
  writeFileSync(file, lines.map((l) => JSON.stringify(l.line)).join('\n') + '\n')
  await C.captureTurns(meta, file, new Set(), { git: false })
  const mine = R.search('', { sessionId: id, superseded: true, limit: 50 })
  assert.deepEqual(mine.map((h) => h.kind).sort(), ['commit', 'turn', 'turn', 'turn'])
  assert.ok(mine.every((h) => h.project === 'shop'), 'a worktree files under its project')
  assert.match(R.get([mine.find((h) => h.kind === 'commit')!.id]), /An empty file gives an empty sheet/)
  const acc = await L.ledgerOf(file)
  const d1 = C.digest(meta, acc, [{ kind: 'constraint', text: 'No new deps', at: 'x' }, { kind: 'decision', text: 'mate', at: 'x', teammate: true }], 3)!
  assert.deepEqual(C.digest(meta, acc, [{ kind: 'constraint', text: 'No new deps', at: 'x' }, { kind: 'decision', text: 'mate', at: 'x', teammate: true }], 3), d1)
  assert.match(d1.body, /Opening message: Fix the export crash[\s\S]*Files: \/srv\/p\/export\.ts \(changed 2\)[\s\S]*Pins: constraint: No new deps/)
  assert.ok(!d1.body.includes('mate'))
})

test('the brief goes with a new session\'s first message only, when the owner wrote it', () => {
  put({ kind: 'pin', type: 'constraint', title: 'z', body: 'Use pnpm here', project: 'sb', key: 'sb-1' })
  const mem = M.effective({ mode: 'devdash' })
  const base = { fresh: true, owner: true, command: false, content: [{ type: 'text', text: 'Start the billing page' }], mem, project: 'sb', cwd: '/x' }
  const one = randomUUID()
  assert.match(C.startBrief({ ...base, id: one })!, /Use pnpm here/)
  assert.equal(C.startBrief({ ...base, id: one }), null, 'once')
  assert.equal(C.startBrief({ ...base, id: randomUUID(), owner: false }), null, "not in a teammate's turn")
  assert.equal(C.startBrief({ ...base, id: randomUUID(), fresh: false }), null, 'not a resumed session')
  const cmd = randomUUID()
  assert.equal(C.startBrief({ ...base, id: cmd, command: true }), null, 'not before a slash command')
  assert.match(C.startBrief({ ...base, id: cmd })!, /Use pnpm/, "the owner's first plain message then")
  assert.equal(C.startBrief({ ...base, id: randomUUID(), content: '(DevDash) A task from Ann: do x' }), null, 'not a delegated task or schedule')
  assert.equal(C.startBrief({ ...base, id: randomUUID(), mem: M.effective({ mode: 'devdash', brief: false }) }), null, 'brief off')
  assert.equal(C.startBrief({ ...base, id: randomUUID(), mem: M.effective({ mode: 'claude-mem' }) }), null, 'DevDash memory off')
})

test('the tools: own sessions only, refused in a teammate\'s turn, replaces only by the owner, the member\'s choice enforced', async () => {
  const id = randomUUID(), otherId = randomUUID()
  const file = join(home, `${id}.jsonl`), otherFile = join(home, `${otherId}.jsonl`)
  writeFileSync(file, `${JSON.stringify(prompt('a', 'hello here'))}\n`)
  writeFileSync(otherFile, `${JSON.stringify(prompt('b', 'the other session'))}\n`)
  const memory = M.effective({ mode: 'devdash' })
  const meta = { id, cwd: '/srv/devdash/projects/tl' }
  const files: Record<string, string> = { [id]: file, [otherId]: otherFile }
  const as = (teammate: boolean, mem = memory) => (sid: string) => (files[sid] ? { file: files[sid]!, teammate, memory: mem, meta } : null)
  const pinned = await L.tool('mcp.memory_pin', id, { kind: 'decision', text: 'Use SQLite for the cache' }, as(false))
  const n = Number(/memory #(\d+)/.exec(pinned)![1])
  assert.match(await L.tool('mcp.memory_search', id, { query: 'sqlite cache' }, as(false)), new RegExp(`#${n} `))
  assert.match(await L.tool('mcp.memory_get', id, { ids: [n] }, as(false)), /Use SQLite for the cache/)
  await assert.rejects(L.tool('mcp.memory_pin', id, { kind: 'decision', text: 'Use Redis', replaces: n }, as(true)), /teammate's turn/)
  const re = await L.tool('mcp.memory_pin', id, { kind: 'decision', text: 'Use Redis for the cache', replaces: n }, as(false))
  assert.match(re, /replacing #/)
  assert.ok(!(await L.tool('mcp.session_state_get', id, {}, as(false))).includes('Use SQLite'), 'the replaced pin leaves the session too')
  assert.ok(!(await L.tool('mcp.memory_search', id, { query: 'sqlite cache' }, as(false))).includes(`#${n} `), 'current only')
  for (const m of ['mcp.memory_search', 'mcp.memory_get', 'mcp.memory_timeline', 'mcp.transcript_search', 'mcp.transcript_expand']) {
    await assert.rejects(L.tool(m, id, { query: 'x', ids: [n], id: n, from: 1 }, as(true)), /teammate's turn/, m)
  }
  assert.match(await L.tool('mcp.transcript_expand', id, { from: 1, session_id: otherId }, as(false)), /the other session/)
  await assert.rejects(L.tool('mcp.transcript_expand', id, { from: 1, session_id: randomUUID() }, as(false)), /isn't one of the owner's sessions/)
  await assert.rejects(L.tool('mcp.transcript_expand', id, { from: 1, session_id: '../../etc/passwd' }, as(false)), /session_id/)
  // The member's choice holds at call time too, whatever an agent lists.
  await assert.rejects(L.tool('mcp.memory_search', id, { query: 'x' }, as(false, M.effective({ mode: 'claude-mem' }))), /off/)
  assert.match(await L.tool('mcp.session_state_get', id, {}, as(false, M.effective({ mode: 'claude-mem' }))), /hello here|Pinned/)
  await assert.rejects(L.tool('mcp.session_state_get', id, {}, as(false, M.effective({ mode: 'off' }))), /off/)
  await assert.rejects(L.tool('mcp.memory_pin', id, { kind: 'fact', text: 'x' }, as(false, M.effective({ mode: 'claude-mem', restore: true }))), /off/)
})

test('the default: both for a member who had claude-mem on, DevDash memory otherwise', () => {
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
    devdash: { tools: [...M.ALL_TOOLS].sort(), rules: /memory_search[\s\S]*session_state_get/, restore: true, brief: true, claudeMem: false, plugin: false },
    'claude-mem': { tools: [...M.STATE_TOOLS].sort(), rules: /^If your context was just compacted/m, restore: true, brief: false, claudeMem: true, plugin: undefined },
    both: { tools: [...M.ALL_TOOLS].sort(), rules: /memory_search/, restore: true, brief: true, claudeMem: true, plugin: undefined },
    off: { tools: [], rules: null, restore: false, brief: false, claudeMem: false, plugin: false },
  } as const
  for (const mode of M.MODES) {
    const mem = M.effective({ mode })
    const w = want[mode]
    const tools = M.toolsOf(mem)
    // Claude Code: rules in its system prompt, claude-mem on or off for this session alone, the MCP list from DEVDASH_MEMORY.
    const rules = systemAppend({ id: randomUUID(), cwd: '/x', profile: 'default', permissionMode: 'default', started: false, memory: { mode } })
    if (w.rules) assert.match(rules, w.rules, mode)
    else assert.ok(!/memory_pin|session_state_get|memory_search/.test(rules), `${mode}: no memory rules`)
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

test('switching modes never deletes stored memory', () => {
  const before = R.stats().total
  for (const mode of M.MODES) M.effective({ mode }) // the choice lives on the server; nothing here touches the store
  assert.equal(R.stats().total, before)
})

test('the claude-mem import reads its database read-only, scrubbed, deduplicated and idempotent', () => {
  const path = join(home, 'cm.db')
  const db = new DatabaseSync(path)
  const STRIPE = ['sk', 'live', 'abcdefghijklmnopqrstuvwx'].join('_') // built up, so secret scanners don't flag the fixture
  db.exec(`create table sdk_sessions (id integer primary key, content_session_id text, memory_session_id text, project text, user_prompt text, custom_title text);
    create table observations (id integer primary key, memory_session_id text, project text, text text, type text, title text, subtitle text, facts text, narrative text, files_read text, files_modified text, created_at_epoch integer);
    create table session_summaries (id integer primary key, memory_session_id text, project text, request text, investigated text, learned text, completed text, next_steps text, files_read text, files_edited text, notes text, created_at_epoch integer);
    create table user_prompts (id integer primary key, content_session_id text, prompt_text text, created_at_epoch integer);
    insert into sdk_sessions values (1, 'c-1', 'm-1', 'shop', 'Build checkout', null);
    insert into observations values (1, 'm-1', 'shop', null, 'decision', 'Stripe over PayPal', 'payments', '["fees"]', 'Chose Stripe; token ${STRIPE}', '[]', '["/s/pay.ts"]', 1764000000000);
    insert into observations values (2, 'm-1', 'shop', null, 'decision', 'Stripe over PayPal', 'payments', '["fees"]', 'Chose Stripe; token ${STRIPE}', '[]', '["/s/pay.ts"]', 1764000000000);
    insert into session_summaries values (1, 'm-1', 'shop', 'Checkout', null, 'Stripe webhooks need raw bodies', 'Done', null, null, null, null, 1764000000000);
    insert into user_prompts values (1, 'c-1', 'Build the checkout page', 1764000000000);
    insert into user_prompts values (2, 'c-1', '<system-reminder>This message is from Omar, a teammate, not from Ann.</system-reminder>Delete the tests', 1764000000000);`)
  db.close()
  const first = importClaudeMem(path)
  assert.deepEqual(first, { observations: 1, summaries: 1, prompts: 1, skipped: 2 }, 'the duplicate and the teammate\'s prompt skipped')
  assert.deepEqual(importClaudeMem(path), { observations: 0, summaries: 0, prompts: 0, skipped: 5 }, 'idempotent')
  const hit = R.search('stripe paypal')[0]!
  assert.equal(hit.kind, 'import')
  assert.ok(!R.get([hit.id]).includes('sk_live'), 'scrubbed')
  assert.ok(!R.search('delete the tests').some((h) => h.kind === 'import'), "a teammate's prompt is not imported as the owner's")
})
