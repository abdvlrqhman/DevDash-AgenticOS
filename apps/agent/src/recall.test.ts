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

test('Arabic is found with or without its article and prefixes, tashkeel or alef forms; Arabic briefs keep to ~300 tokens', () => {
  assert.equal(R.arabic('الميموري والميموري بالميموري للميموري وميموري'), 'ميموري ميموري ميموري ميموري ميموري')
  assert.equal(R.arabic('كتاب ولد'), 'كتاب ولد', 'not when fewer than four letters would be left')
  assert.equal(R.arabic('مُدَرِّسـة أحمد إلى'), 'مدرسه احمد الي')
  assert.equal(R.arabic('Fix the export, naïve café'), 'Fix the export, naïve café', 'other text as it is')
  const n = put({ kind: 'pin', type: 'decision', title: 'قرار', body: 'قرأت الميموري اليوم وقررنا إبقاء المكتبة القديمة', project: 'ar', key: 'ar-1' })
  for (const q of ['ميموري', 'الميموري', 'والميموري', 'المكتبه', 'ابقاء']) assert.deepEqual(R.search(q, { project: 'ar' }).map((h) => h.id), [n], q)
  assert.match(R.search('ميموري', { project: 'ar' })[0]!.snippet, /الميموري/, 'the snippet shows the stored words')
  for (let i = 0; i < 20; i++) put({ kind: 'pin', type: 'fact', title: `f${i}`, body: `حقيقة ${i} ${'كلمات عربية طويلة '.repeat(15)}`, project: 'ar2', key: `ar2-${i}` })
  const b = R.brief('ar2', '/srv/ar')!
  assert.ok(R.tokens(b) < 400, `~${R.tokens(b)} tokens`)
})

test('an older store is indexed again once, Arabic normalized, and its own triggers give way', () => {
  const path = join(home, 'old-memory.db')
  const old = new DatabaseSync(path)
  old.exec(`create table memories (id integer primary key, kind text not null, type text not null, title text not null, body text not null,
      session_id text, session_title text, project text, cwd text, agent text, files text not null default '', teammate integer not null default 0,
      created_at integer not null, valid_until integer, superseded_by integer, key text not null unique, hash text not null);
    create virtual table memories_fts using fts5(title, body, files, session_title, project, content='memories', content_rowid='id', tokenize='porter unicode61 remove_diacritics 2');
    create trigger memories_ai after insert on memories begin
      insert into memories_fts(rowid, title, body, files, session_title, project) values (new.id, new.title, new.body, new.files, new.session_title, new.project);
    end;
    insert into memories (kind, type, title, body, created_at, key, hash) values ('turn', 'change', 'الميموري', 'نقلنا الميموري إلى قاعدة البيانات', 1, 'old-1', 'h');`)
  old.close()
  R.close()
  process.env.DEVDASH_MEMORY_DB = path
  try {
    assert.equal(R.search('ميموري').length, 1)
    R.put({ kind: 'turn', type: 'change', title: 'جديد', body: 'والميموري يعمل', key: 'old-2' })
    assert.equal(R.search('الميموري').length, 2)
    R.close()
    const d = new DatabaseSync(path)
    assert.deepEqual(d.prepare("select name from sqlite_master where type = 'trigger'").all(), [], 'none left in the file')
    assert.equal((d.prepare("select v from meta where k = 'fts'").get() as { v: string }).v, '2')
    d.close()
  } finally { R.close(); delete process.env.DEVDASH_MEMORY_DB }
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

test("a long reply is kept to about 3,000 characters, scrubbed and searchable; titles and index lines stay short", () => {
  const TOKEN = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_')
  const reply = `Report. ${'The migration plan covers every table. '.repeat(60)}The quokka column moves last. Token ${TOKEN}. ${'Tail. '.repeat(600)}`
  const [t] = C.turns([prompt('r1', 'Write up the migration plan'), say(reply), ...Array.from({ length: 3 }, (_, i) => res(`x${i}`, 'ok'))].map((line, i) => ({ n: i + 1, line })))
  t!.subagents = Array.from({ length: 8 }, (_, i) => `agent ${i}: ${'long output '.repeat(200)}`)
  const id = randomUUID()
  const e = C.turnEntry(t!, { id, cwd: '/srv/devdash/projects/rep' })!
  assert.ok(e.body.includes('The quokka column moves last'), 'well past the old 600')
  assert.ok(!e.body.includes('Tail. '.repeat(500)), 'clipped near 3,000')
  assert.match(e.body, new RegExp(`\\n\\(transcript #1: transcript_expand with session_id ${id} reads it\\)$`), 'where it is: never clipped away')
  const n = R.put(e)
  assert.ok(!R.get([n]).includes(TOKEN) && R.get([n]).includes('quokka'), 'scrubbed, and read back in full')
  const hit = R.search('quokka column')[0]!
  assert.equal(hit.id, n)
  assert.ok(e.title.length <= 140 && R.indexLine(hit).length < 400, 'the index line stays short')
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

test('deleting a pin in Account → Memory takes it out of its session too; Delete all empties every session\'s pins, counts kept', async () => {
  const a = randomUUID(), b = randomUUID()
  const memory = M.effective({ mode: 'devdash' })
  const as = (sid: string) => () => ({ file: null, teammate: false, memory, meta: { id: sid, cwd: '/srv/devdash/projects/del' } })
  // A pin holding a secret: the store keeps it scrubbed, so only the key finds it in the session's list.
  const AWS = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('')
  const n = Number(/memory #(\d+)/.exec(await L.tool('mcp.memory_pin', a, { kind: 'fact', text: `The deploy key is ${AWS}` }, as(a)))![1])
  await L.tool('mcp.memory_pin', a, { kind: 'decision', text: 'Keep the old CSV order' }, as(a))
  await L.tool('mcp.memory_pin', b, { kind: 'constraint', text: 'Never touch migrations' }, as(b))
  L.compacted(b, 'test')
  assert.equal(L.removeMemory(n), true)
  assert.deepEqual(L.state(a).pins.map((p) => p.text), ['Keep the old CSV order'], 'gone from the session, the rest kept')
  L.reset()
  assert.deepEqual(L.state(a).pins.map((p) => p.text), ['Keep the old CSV order'], 'and from its file')
  const restored = await L.restore(b, null, true)
  assert.match(restored!.text, /Never touch migrations/)
  L.clearMemory()
  L.reset()
  assert.deepEqual([L.state(a).pins, L.state(b).pins], [[], []], 'every session\'s pins')
  assert.equal(R.stats().total, 0)
  assert.equal(L.pending(b), true, 'the compaction counts stay')
  assert.ok(!(await L.restore(b, null, true))!.text.includes('Never touch migrations'), 'a restore brings nothing back')
})

test("backfilling another agent's sessions: the folder, project and agent from the lines, or from the server for older ones", async () => {
  const dir = join(home, '.local', 'share', 'devdash', 'sessions')
  mkdirSync(dir, { recursive: true })
  const old = randomUUID(), now = randomUUID()
  const turn = (extra: Record<string, unknown>, what = 'invoice') => [prompt('o1', `Make the ${what} export faster`), say('Batched the queries: the export takes 2 seconds now.')]
    .map((l) => `${JSON.stringify({ ...l, ...extra })}\n`).join('')
  writeFileSync(join(dir, `${old}.jsonl`), turn({})) // before keep() wrote the folder on each line
  writeFileSync(join(dir, `${now}.jsonl`), turn({ cwd: '/srv/devdash/projects/billing', agent: 'Codex' }, 'receipt'))
  const rows = (sid: string) => R.search('', { sessionId: sid, superseded: true }).map((r) => [r.cwd, r.project, r.agent])
  await C.backfill({ days: 30, files: [join(dir, `${old}.jsonl`), join(dir, `${now}.jsonl`)], git: false })
  assert.deepEqual(rows(now), [['/srv/devdash/projects/billing', 'billing', 'Codex']], 'from its own lines')
  assert.deepEqual(rows(old), [['/', null, 'other agent']], 'nothing to go by')
  const sessions = { [old]: { cwd: '/srv/devdash/projects/shop', project: 'shop', harness: 'opencode', title: 'Invoice export' } }
  await C.backfill({ days: 30, files: [join(dir, `${old}.jsonl`)], git: false, sessions })
  assert.deepEqual(rows(old), [['/srv/devdash/projects/shop', 'shop', 'OpenCode']], "the server's record mends what was recorded before")
  assert.equal(R.search('invoice export', { sessionId: old })[0]!.session_title, 'Invoice export')
})

test("pins made in a teammate's turn: ten of their own that never evict the owner's, out of searches unless asked, pruned like turns", async () => {
  const id = randomUUID()
  for (let i = 0; i < 40; i++) L.pin(id, { kind: i % 2 ? 'fact' : 'constraint', text: `owner ${i}` }, false)
  for (let i = 0; i < 15; i++) L.pin(id, { kind: 'fact', text: `mate ${i}` }, true)
  const pins = L.state(id).pins
  assert.equal(pins.filter((p) => !p.teammate).length, 40, "the owner's all kept")
  assert.deepEqual(pins.filter((p) => p.teammate).map((p) => p.text), Array.from({ length: 10 }, (_, i) => `mate ${i + 5}`), "the teammate's newest ten")
  L.pin(id, { kind: 'fact', text: 'owner 1' }, true)
  assert.equal(L.state(id).pins.find((p) => p.text === 'owner 1')!.teammate, undefined, "pinned again in a teammate's turn: still the owner's")
  L.pin(id, { kind: 'fact', text: 'owner 41' }, false)
  assert.equal(L.state(id).pins.filter((p) => !p.teammate).length, 40)
  assert.ok(L.state(id).pins.some((p) => p.text === 'owner 0'), 'a constraint outlasts the facts')

  const memory = M.effective({ mode: 'devdash' })
  const as = (teammate: boolean) => () => ({ file: null, teammate, memory, meta: { id, cwd: '/srv/devdash/projects/tm' } })
  await L.tool('mcp.memory_pin', id, { kind: 'decision', text: 'Ship the zebra importer on Friday' }, as(true))
  await L.tool('mcp.memory_pin', id, { kind: 'decision', text: 'The zebra importer reads CSV only' }, as(false))
  const found = await L.tool('mcp.memory_search', id, { query: 'zebra importer' }, as(false))
  assert.match(found, /reads CSV only/)
  assert.ok(!found.includes('Friday'), "a teammate's pin is not the owner's word: left out")
  assert.match(await L.tool('mcp.memory_search', id, { query: 'zebra importer', teammate: true }, as(false)), /Friday/, 'unless asked for')
  assert.ok(R.list('zebra', {}).some((m) => m.teammate && m.title.includes('Friday')), 'Account → Memory shows it, to delete')
  await L.tool('mcp.memory_pin', id, { kind: 'decision', text: 'Ship the zebra importer on Friday' }, as(false))
  assert.match(await L.tool('mcp.memory_search', id, { query: 'zebra importer' }, as(false)), /Friday/, 'the owner pinned it too: theirs now')
  assert.equal(L.state(id).pins.find((p) => p.text.includes('Friday'))!.teammate, undefined)
  await L.tool('mcp.memory_pin', id, { kind: 'decision', text: 'Zebra imports run at night' }, as(true))

  const day = 86_400_000, now = Date.now() + 200 * day
  R.prune(180, now)
  assert.deepEqual(R.list('zebra', {}).map((m) => m.title).sort(), ['Ship the zebra importer on Friday', 'The zebra importer reads CSV only'], "the teammate's goes with the turns, the owner's stay")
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

test("claude-mem's recall on the other agents asks the agent before each call, and is refused in a teammate's turn", async () => {
  const { createServer } = await import('node:net')
  const { createInterface } = await import('node:readline')
  // A stand-in for claude-mem's MCP server: lists a read and a write tool, answers every call.
  const fake = join(home, 'cm-server.cjs')
  writeFileSync(fake, `require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l)
    const result = m.method === 'tools/list' ? { tools: [{ name: 'search' }, { name: 'add_observation' }] } : { content: [{ type: 'text', text: 'from claude-mem' }] }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n') })`)
  // The member's agent socket, answering as main.ts does (ledger.tool), for a session whose turn is the owner's or a teammate's.
  const id = randomUUID()
  let teammate = false
  const sock = join(home, 'agent.sock')
  const agent = createServer((c) => createInterface({ input: c }).once('line', async (l) => {
    const r = JSON.parse(l) as { method: string; params: { sessionId: string; args: Record<string, unknown> } }
    const target = () => ({ file: null, teammate, memory: M.effective({ mode: 'claude-mem', restore: false }), meta: { id, cwd: '/x' } })
    try { c.end(`${JSON.stringify({ ok: true, result: await L.tool(r.method, r.params.sessionId, r.params.args, target) })}\n`) } catch (err) { c.end(`${JSON.stringify({ error: (err as Error).message })}\n`) }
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
