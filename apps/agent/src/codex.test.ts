import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliArgs, modeFor, signedInWith, toml } from './codex.ts'

test("Codex's mode is never looser than the member's: only Bypass runs unasked, and never Auto review", () => {
  assert.equal(modeFor('bypassPermissions'), 'agent-full-access')
  for (const m of ['default', 'acceptEdits', 'plan', 'dontAsk', 'auto', 'anything']) assert.equal(modeFor(m), 'read-only', m)
})

test('sign-in state comes from `codex login status` alone, and nothing of what it prints is passed on', () => {
  assert.deepEqual(signedInWith('Logged in using ChatGPT\n'), ['ChatGPT'])
  assert.deepEqual(signedInWith('Logged in using an API key - sk-proj-***ABCD\n'), ['API key'])
  assert.deepEqual(signedInWith('Not logged in\n'), [])
  assert.deepEqual(signedInWith(''), [])
})

test("its terminal app resumes the same session in the session's mode, with DevDash's rules and MCP servers", () => {
  const dir = mkdtempSync(join(tmpdir(), 'dd-codex-'))
  try {
    const rulesFile = join(dir, 'rules.md')
    writeFileSync(rulesFile, 'Say "hi".\nThen stop.')
    const mcp = { devdash: { type: 'local' as const, command: ['/usr/bin/node', '/x/devdash.mjs'], environment: { DEVDASH_SESSION_ID: 's1' } } }
    const args = cliArgs('019a-thread', { rulesFile, mcp, cliMode: 'default', cwd: '/srv/p/x' })
    assert.ok(args.includes('projects={ "/srv/p/x" = { "trust_level" = "untrusted" } }'), "a repository's .codex/ rules don't apply")
    assert.deepEqual(args.slice(0, 8), ['cli', 'resume', '019a-thread', '--no-daemon', '--sandbox', 'read-only', '--ask-for-approval', 'on-request'])
    assert.ok(args.includes('developer_instructions="Say \\"hi\\".\\nThen stop."'))
    assert.ok(args.includes('mcp_servers.devdash={ "command" = "/usr/bin/node", "args" = ["/x/devdash.mjs"], "env" = { "DEVDASH_SESSION_ID" = "s1" } }'))
    assert.deepEqual(cliArgs('t', { rulesFile, mcp, cliMode: 'bypassPermissions' }).slice(3, 5), ['--no-daemon', '--dangerously-bypass-approvals-and-sandbox'])
    assert.deepEqual(cliArgs('t', { rulesFile, mcp, cliMode: 'plan' }).slice(4, 8), ['--sandbox', 'read-only', '--ask-for-approval', 'never'], 'Plan: nothing to approve')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  assert.equal(toml({ a: [1, true, 'x'] }), '{ "a" = [1, true, "x"] }')
})
