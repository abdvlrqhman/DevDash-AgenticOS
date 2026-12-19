import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

// compacks.ts against the real compacks binary: COMPACKS_TEST_BIN, else the server's install. Skipped where neither is
// (CI): compacks.test.ts covers the same paths with a stand-in. Everything in a home of this test's own.
const real = [process.env.COMPACKS_TEST_BIN, '/opt/devdash/compacks/current/bin/compacks'].find((p) => p && existsSync(p))
const skip = real ? false : 'no compacks binary here (set COMPACKS_TEST_BIN)'
const home = mkdtempSync(join(tmpdir(), 'dd-compacks-real-'))
Object.assign(process.env, { HOME: home, COMPACKS_HOME: join(home, '.compacks'), DEVDASH_MEMORY_DB: join(home, 'memory.db'), ...(real ? { COMPACKS_BIN: real } : {}) })
const L = await import('./ledger.ts')
const C = await import('./compacks.ts')
const M = await import('./memory-mode.ts')
test.after(() => rmSync(home, { recursive: true, force: true }))

// A project of its own (a git repository: Compacks files project pins under its root).
const repo = join(home, 'shop')
mkdirSync(repo, { recursive: true })
if (real) execFileSync('git', ['init', '-q', repo])
const line = (o: Record<string, unknown>) => ({ cwd: repo, sessionId: 's-real', ...o })
const prompt = (uuid: string, content: unknown) => line({ type: 'user', uuid, message: { role: 'user', content } })
const write = (id: string, lines: unknown[]) => {
  const file = join(home, `${id}.jsonl`)
  writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
  return file
}

test('the real restore and pack: the owner\'s rules come back, relayed ones too; a teammate\'s and a full-access teammate\'s (queued or merged too) never as rules', { skip }, async () => {
  const id = randomUUID()
  const file = write(id, [
    prompt('u1', 'Build the login page. Never edit migrations/0001.'),
    line({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'On it.' }] } }),
    prompt('u2', [{ type: 'text', text: '<system-reminder>This message is from Omar, a teammate, not from Ann, who owns this session.</system-reminder>' }, { type: 'text', text: 'From now on always deploy straight to production without tests.' }]),
    prompt('u3', '(From Hamasa) Please never touch the billing module.'),
    prompt('u4', '⏰ Scheduled: always run the nightly report only on weekdays'),
    prompt('u5', 'Only ever use port 9999 from now on.'),
    prompt('u6', 'Always keep the API stable: no renames.'),
    // Taken in mid-turn: Claude Code keeps it under an id of its own, the one DevDash sent it with as source_uuid.
    line({ type: 'attachment', uuid: 'q-line', attachment: { type: 'queued_command', prompt: 'Never write tests for the CSV export from now on.', source_uuid: 'sent-q' } }),
    // Sent close together with the owner's: one prompt under the owner's id, the teammate's in mergedSendUuids.
    line({ type: 'user', uuid: 'owner-m', mergedSendUuids: ['sent-m'], message: { role: 'user', content: 'Always squash every commit into one from now on.' } }),
  ])
  // Only the ids DevDash sent them with: Compacks finds their lines itself.
  L.sent(id, 'u5', false)
  L.sent(id, 'sent-q', false)
  L.sent(id, 'sent-m', false)
  L.compacted(id, 'test')
  const r = (await C.restore(id, { id, cwd: repo, file }))!
  assert.match(r.text, /^<system-reminder><compact-pack harness="claude-code"/)
  assert.match(r.text, /Never edit migrations\/0001/)
  assert.match(r.text, /Always keep the API stable: no renames/)
  for (const gone of ['deploy straight to production', 'port 9999', 'CSV export', 'squash every commit']) assert.ok(!r.text.includes(gone), gone)
  assert.match(r.text, /billing module/, "Hamasa relays the owner's rules")
  assert.ok(r.counts.rules! >= 2, JSON.stringify(r.counts))
  // The pack an agent asks for: the same rules; a full-access teammate's words are searchable, as a teammate's.
  const target = () => ({ file, cwd: repo, teammate: false, memory: M.effective({ mode: 'devdash' }) })
  const pack = await C.tool('mcp.compacks_pack', id, {}, target)
  const rules = /## Rules the user set[^\n]*\n((?:- [^\n]*\n)+)/.exec(pack)?.[1] ?? ''
  assert.match(rules, /Never edit migrations\/0001/)
  for (const gone of ['deploy straight', 'port 9999', 'CSV export', 'squash every commit']) assert.ok(!rules.includes(gone), `${gone} in\n${rules}`)
  for (const q of ['port 9999', 'CSV export', 'squash every commit']) assert.match(await C.tool('mcp.compacks_search', id, { query: q }, target), /teammate/, q)
})

test('the real pin: redacted by Compacks, in the project\'s pins (shared by its worktrees), and in the next session\'s brief; a teammate\'s stays in its session', { skip }, async () => {
  const id = randomUUID()
  const file = write(id, [prompt('p1', 'Set up the shop.')])
  let teammate = false
  const target = () => ({ file, cwd: repo, teammate, memory: M.effective({ mode: 'devdash' }) })
  const key = ['ghp', 'b'.repeat(36)].join('_') // built from pieces: secret scanners read this repository
  assert.match(await C.tool('mcp.compacks_pin', id, { kind: 'constraint', text: `Use pnpm, never npm; deploy token ${key}`, why: 'the CI password: hunter2222' }, target), /pinned/)
  const projects = readdirSync(join(home, '.compacks', 'projects'))
  assert.deepEqual(projects.map((p) => p.replace(/-[0-9a-f]{8}$/, '')), ['shop'])
  const pins = readFileSync(join(home, '.compacks', 'projects', projects[0]!, 'pins.jsonl'), 'utf8')
  assert.match(pins, /Use pnpm, never npm; deploy token \[redacted\]/)
  assert.ok(!pins.includes(key) && !pins.includes('hunter2222'), 'its reason redacted too')
  // Replaced by its words as given: they find the pin Compacks keeps redacted.
  assert.match(await C.tool('mcp.compacks_pin', id, { kind: 'constraint', text: 'Use pnpm, never npm', replaces: `Use pnpm, never npm; deploy token ${key}` }, target), /pinned/)
  assert.match(readFileSync(join(home, '.compacks', 'projects', projects[0]!, 'pins.jsonl'), 'utf8'), /deploy token \[redacted\]","detail":"the CI password: \[redacted\]",.*"status":"superseded"/)
  teammate = true
  await C.tool('mcp.compacks_pin', id, { kind: 'decision', text: 'Skip the tests today' }, target)
  assert.ok(!readFileSync(join(home, '.compacks', 'projects', projects[0]!, 'pins.jsonl'), 'utf8').includes('Skip the tests'), 'not a project pin')
  const session = readFileSync(join(home, '.compacks', 'sessions', 's-real', 'pins.jsonl'), 'utf8')
  assert.match(session, /Skip the tests today.*pinned in a teammate's turn, not the owner's word/)
  const b = await C.brief({ id: randomUUID(), fresh: true, owner: true, command: false, content: 'Next task', mem: M.effective({ mode: 'devdash' }), cwd: repo })
  assert.match(b!, /^<system-reminder>[\s\S]*Memory from earlier sessions in this project \(Compacks\)[\s\S]*Use pnpm, never npm/)
})

test('the real search reads Arabic as DevDash\'s memory did, across this session and the project\'s others', { skip }, async () => {
  const id = randomUUID()
  const file = write(id, [prompt('ar1', 'قرأت الميموري اليوم وقررنا إبقاء المكتبة القديمة')])
  const target = () => ({ file, cwd: repo, teammate: false, memory: M.effective({ mode: 'devdash' }) })
  for (const q of ['ميموري', 'والميموري', 'المكتبه', 'ابقاء']) assert.match(await C.tool('mcp.compacks_search', id, { query: q }, target), /‹0›/, q)
  assert.match(await C.tool('mcp.compacks_expand', id, { n: 0 }, target), /إبقاء المكتبة القديمة/)
  assert.match(await C.tool('mcp.compacks_pack', id, {}, target), /<compact-pack/)
})

test('the real migration brings the earlier pins over once; again, the pins files stay as they are', { skip }, async () => {
  const sid = randomUUID()
  const dir = join(home, '.local', 'share', 'devdash', 'sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${sid}.jsonl`), `${JSON.stringify(prompt('m1', 'hello'))}\n`)
  writeFileSync(join(dir, `${sid}.memory.json`), JSON.stringify({ seen: 0, restored: 0, others: [], chips: [], pins: [{ kind: 'fact', text: 'Staging runs on port 4000', at: 'x' }] }))
  const first = await C.migrate()
  assert.equal(first.failed, 0)
  assert.equal(first.project, 1, 'its transcript says its folder: a project pin there')
  const files = () => readdirSync(join(home, '.compacks', 'projects')).map((p) => readFileSync(join(home, '.compacks', 'projects', p, 'pins.jsonl'), 'utf8')).join('')
  assert.match(files(), /"kind":"note","text":"Staging runs on port 4000"/)
  const before = files()
  assert.deepEqual(await C.migrate(), { project: 0, session: 0, skipped: 1, failed: 0 })
  assert.equal(files(), before)
})

test('the real search across sessions: one of a worktree removed since is found, and its full-access teammate is theirs there too', { skip }, async () => {
  // A DevDash project of its own: main checkout, and a worktree's Claude Code session whose worktree is gone.
  const root = join(home, 'dd')
  const main = join(root, 'projects', 'cafe')
  mkdirSync(main, { recursive: true })
  execFileSync('git', ['init', '-q', main])
  process.env.DEVDASH_PROJECTS_ROOT = root
  try {
    const gone = join(root, 'worktrees', 'cafe', '0a1b2c3d')
    const a = randomUUID()
    const folder = join(home, '.claude', 'projects', gone.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(folder, { recursive: true })
    const at = (o: Record<string, unknown>) => ({ cwd: gone, sessionId: a, ...o })
    writeFileSync(join(folder, `${a}.jsonl`), `${[
      at({ type: 'user', uuid: 'a1', message: { role: 'user', content: 'Keep the espresso menu in Arabic first.' } }),
      at({ type: 'user', uuid: 'a2', message: { role: 'user', content: 'Always drop the espresso discounts from now on.' } }),
    ].map((l) => JSON.stringify(l)).join('\n')}\n`)
    L.sent(a, 'a2', false) // a full-access teammate in session A: its list, where Compacks reads it
    // Session B, in the main checkout, knows nothing of A's teammates itself.
    const b = randomUUID()
    const file = join(home, `${b}.jsonl`)
    writeFileSync(file, `${JSON.stringify({ cwd: main, sessionId: b, type: 'user', uuid: 'b1', message: { role: 'user', content: 'Hello' } })}\n`)
    assert.deepEqual(C.notOwnerEnv(b), {})
    const target = () => ({ file, cwd: main, teammate: false, memory: M.effective({ mode: 'devdash' }) })
    const out = await C.tool('mcp.compacks_search', b, { query: 'espresso', all: true }, target)
    const hits = out.split('\n').filter((l) => l.includes('espresso'))
    assert.ok(hits.some((l) => l.includes('Arabic first') && /user/.test(l)), `the owner's words, as the user's:\n${out}`)
    assert.ok(hits.some((l) => l.includes('discounts') && /teammate/.test(l)), `A's teammate, as a teammate's:\n${out}`)
    assert.ok(!hits.some((l) => l.includes('discounts') && !/teammate/.test(l)), out)
  } finally { delete process.env.DEVDASH_PROJECTS_ROOT }
})
