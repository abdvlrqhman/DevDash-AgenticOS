import { test } from 'node:test'
import assert from 'node:assert/strict'
import { claudeOnlyNote, HARNESS, modeHint } from './harness.ts'

test("the palette offers Claude Code's own commands only in its sessions; /model and /effort, which DevDash runs, in every agent's", () => {
  const names = (h: keyof typeof HARNESS) => HARNESS[h].commands.map((c) => c.name)
  assert.ok(['clear', 'cost', 'context', 'memory', 'model', 'effort'].every((c) => names('claude').includes(c)))
  for (const h of ['opencode', 'codex', 'antigravity'] as const) assert.deepEqual(names(h), ['model', 'effort'], h)
})

test("Claude Code's own settings are said, not hidden, in another agent's menu", () => {
  assert.equal(claudeOnlyNote('claude', false), null)
  assert.equal(claudeOnlyNote('opencode', false), "The advisor, Remote Control and fast mode are Claude Code's own: OpenCode has no such setting.")
  // Codex's model may offer a fast mode of its own: then that one isn't missing.
  assert.equal(claudeOnlyNote('codex', true), "The advisor and Remote Control are Claude Code's own: Codex has no such setting.")
})

test("Plan says there's no plan to approve outside Claude Code, and Chat only says why", () => {
  const plan = { value: 'plan', hint: 'Reads and plans, changes nothing until you approve' }
  assert.equal(modeHint('claude', plan), plan.hint)
  assert.match(modeHint('codex', plan)!, /Codex has no plan to approve: switch the mode/)
  assert.equal(modeHint('codex', { value: 'default', hint: 'Asks' }), 'Asks')
  assert.equal(HARNESS.antigravity.cli, null)
  assert.match(HARNESS.antigravity.noCli!, /^Chat only: /)
})
