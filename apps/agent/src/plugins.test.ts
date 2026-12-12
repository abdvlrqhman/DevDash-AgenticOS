import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The plugins' MCP servers are plain JS that no typecheck reads: a syntax slip there (a stray quote) stops DevDash's tools
// loading in every agent's sessions, so each file at least has to parse.
const dirs = ['../../../packages/claude-plugin/mcp', '../../../packages/opencode-plugin'].map((d) => fileURLToPath(new URL(d, import.meta.url)))

test("every DevDash plugin file parses, so the agents' DevDash tools load", () => {
  const files = dirs.flatMap((d) => readdirSync(d).filter((f) => /\.(m?js)$/.test(f)).map((f) => `${d}/${f}`))
  assert.ok(files.length >= 5, 'found the plugin files')
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' })
    assert.equal(r.status, 0, `${f} doesn't parse:\n${r.stderr}`)
  }
})
