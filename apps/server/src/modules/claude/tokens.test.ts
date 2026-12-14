import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../core/db.ts'
import { tokenUsage } from './tokens.ts'

test("token use: only the member's own sessions, in the window, split by agent, model, source and project", () => {
  const db = openDb(':memory:')
  const add = db.prepare("insert into users (id, email, username, name, password_hash, totp_secret, role) values (?, ?, ?, ?, 'x', 'x', 'member')")
  add.run(1, 'a@x.io', 'ann', 'Ann')
  add.run(2, 'b@x.io', 'bob', 'Bob')
  db.prepare("insert into projects (id, slug, name, created_by) values (1, 'app', 'App', 1)").run()
  const session = db.prepare('insert into claude_sessions (id, owner_id, title, cwd, harness, origin_kind, project_id, shared) values (?, ?, ?, ?, ?, ?, ?, 1)')
  session.run('a1', 1, 'Mine', '/x', 'claude', null, 1)
  session.run('a2', 1, 'Hamasa', '/x', 'codex', 'assistant', null)
  session.run('b1', 2, "Bob's, shared with Ann", '/x', 'claude', null, 1)
  const now = Date.UTC(2026, 11, 14, 12) // noon UTC
  const at = (daysAgo: number) => Math.floor(now / 1000) - daysAgo * 86_400
  let n = 0
  const turn = (sid: string, daysAgo: number, model: string | null, tokens: [number, number, number, number], cost: number | null, ok = 1) =>
    db.prepare(`insert into claude_turns (session_id, result_uuid, ok, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      model, turn_cost_usd, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(sid, `r${n++}`, ok, ...tokens, model, cost, at(daysAgo))
  turn('a1', 0, 'claude-opus-5-5[1m]', [10, 20, 1000, 50], 0.5)
  turn('a1', 3, 'claude-opus-5-5', [5, 5, 0, 0], 0.25)
  turn('a2', 1, 'openai/gpt-6.3', [100, 30, 0, 0], null) // Codex reports no cost
  turn('a1', 9, 'claude-opus-5-5', [1, 1, 1, 1], 0.1) // the week before: only in `previous`
  turn('a1', 40, 'claude-opus-5-5', [1, 1, 1, 1], 0.1) // outside both
  turn('b1', 0, 'claude-opus-5-5', [9999, 9999, 0, 0], 9) // Bob's: never Ann's

  const u = tokenUsage(db, 1, 7, 'UTC', now)
  assert.deepEqual(u.totals, { input: 115, output: 55, cacheRead: 1000, cacheWrite: 50, answers: 3, failed: 0, cost: 0.75, costed: 2 })
  assert.equal(u.previous.answers, 1)
  assert.deepEqual(u.harnesses.map((h) => [h.key, h.answers]), [['claude', 2], ['codex', 1]])
  assert.deepEqual(u.models.map((m) => m.name), ['claude-opus-5-5', 'gpt-6.3'])
  assert.deepEqual(u.sources.map((s) => s.name), ['Your sessions', 'Hamasa'])
  assert.deepEqual(u.projects.map((p) => p.name), ['App', 'No project'])
  assert.equal(u.buckets.length, 7)
  assert.equal(u.buckets.at(-1)!.date, '2026-12-14')
  assert.equal(u.buckets.at(-1)!.byHarness.claude, 1080)
  assert.equal(u.buckets.at(-2)!.byHarness.codex, 130)
  assert.equal(tokenUsage(db, 2, 7, 'UTC', now).totals.answers, 1)

  const year = tokenUsage(db, 1, 365, 'Africa/Cairo', now)
  assert.equal(year.buckets.length, 53)
  assert.equal(year.totals.answers, 5)
  assert.equal(year.buckets.reduce((s, b) => s + Object.values(b.byHarness).reduce((x, y) => x + y, 0), 0), 1080 + 10 + 130 + 4 + 4)

  // A turn that failed (before any output, or after some) isn't an answer, but its tokens still count (issue #21).
  turn('a2', 0, 'openai/gpt-6.3', [0, 0, 0, 0], null, 0)
  turn('a2', 0, 'openai/gpt-6.3', [3, 2, 0, 0], null, 0)
  const f = tokenUsage(db, 1, 7, 'UTC', now)
  assert.equal(f.totals.answers, 3)
  assert.equal(f.totals.failed, 2)
  assert.equal(f.totals.input + f.totals.output, 115 + 55 + 5)
  assert.deepEqual(f.harnesses.find((h) => h.key === 'codex')!, { ...f.harnesses.find((h) => h.key === 'codex')!, answers: 1, failed: 2, input: 103, output: 32 })
})
