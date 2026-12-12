import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modeFor, sessionParams } from './antigravity.ts'

test("Antigravity gets DevDash's MCP servers as ACP's list (a tailnet one over HTTP) and the rules as a system prompt addition", () => {
  const p = sessionParams({
    rules: 'Be kind.',
    mcp: { devdash: { type: 'local', command: ['node', 'x.mjs'], environment: { A: '1' } }, ida: { type: 'remote', url: 'http://100.64.0.2:8745/mcp' } },
  })
  assert.deepEqual(p.mcpServers, [
    { name: 'devdash', command: 'node', args: ['x.mjs'], env: [{ name: 'A', value: '1' }] },
    { type: 'http', name: 'ida', url: 'http://100.64.0.2:8745/mcp', headers: [] },
  ])
  assert.deepEqual(p._meta, { antigravity: { systemPrompt: { append: 'Be kind.' }, eagerMcpServers: ['devdash', 'ida'] } })
})

test('its modes: Plan is its plan mode; everything else its default, which asks (never auto or accept-edits)', () => {
  assert.equal(modeFor('plan'), 'plan')
  for (const m of ['default', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'auto']) assert.equal(modeFor(m), 'default', m)
})
