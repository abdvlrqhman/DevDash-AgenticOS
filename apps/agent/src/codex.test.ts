import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as codex from './codex.ts'
import { cliArgs, config, maxContextWindow, modeFor, projectRoot, sandboxWorks, signedInWith, toml } from './codex.ts'
import * as opencode from './opencode.ts'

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
    assert.ok(args.includes('projects={ "/srv/p/x" = { "trust_level" = "trusted" } }'), "the project's own .codex/ settings apply")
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

test("Codex's sandbox counts as working only once it ran the harmless probe, asked per installed version", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dd-codex-sandbox-'))
  try {
    // As on Ubuntu 24.04 before the AppArmor profile: bubblewrap can't set up its namespaces.
    const broken = join(dir, 'broken')
    writeFileSync(broken, '#!/bin/sh\necho "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" >&2\nexit 1\n', { mode: 0o755 })
    // Works only for exactly the harmless probe: no model, no prompt.
    const works = join(dir, 'works')
    writeFileSync(works, '#!/bin/sh\n[ "$*" = "cli sandbox -- true" ]\n', { mode: 0o755 })
    assert.equal(await sandboxWorks(join(dir, 'missing')), null, 'not installed')
    assert.equal(await sandboxWorks(broken), false)
    assert.equal(await sandboxWorks(works), true, 'another install is asked afresh')
    writeFileSync(works, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    assert.equal(await sandboxWorks(works), true, 'a "yes" is kept for its install')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the project Codex trusts is the session's repository (a checkout or a worktree), else the session's own folder", () => {
  const dir = mkdtempSync(join(tmpdir(), 'dd-codex-root-'))
  try {
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true })
    mkdirSync(join(dir, 'repo', 'app', 'src'), { recursive: true })
    mkdirSync(join(dir, 'wt', 'app'), { recursive: true })
    writeFileSync(join(dir, 'wt', '.git'), 'gitdir: ../repo/.git/worktrees/wt\n') // a worktree's .git is a file
    mkdirSync(join(dir, 'plain', 'notes'), { recursive: true })
    assert.equal(projectRoot(join(dir, 'repo')), join(dir, 'repo'))
    assert.equal(projectRoot(join(dir, 'repo', 'app', 'src')), join(dir, 'repo'), "a subfolder's .codex/ goes by the repository's trust")
    assert.equal(projectRoot(join(dir, 'wt', 'app')), join(dir, 'wt'))
    assert.equal(projectRoot(join(dir, 'plain', 'notes')), join(dir, 'plain', 'notes'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('removing a Codex or OpenCode profile moves its folder to an archive beside it; only one they added, by a plain name', () => {
  const home = mkdtempSync(join(tmpdir(), 'dd-profiles-'))
  const saved = process.env.HOME
  process.env.HOME = home
  try {
    for (const [mod, root] of [[codex, '.codex-profiles'], [opencode, '.opencode-profiles']] as const) {
      mod.createProfile('work')
      mod.createProfile('home')
      writeFileSync(join(home, root, 'work', 'auth.json'), '{}')
      for (const bad of ['default', '../home', 'a/b', '..', '', 'Work']) assert.throws(() => mod.removeProfile(bad), Error, bad)
      assert.throws(() => mod.removeProfile('gone'), /No /)
      assert.deepEqual(mod.profileNames().sort(), ['default', 'home', 'work'], 'nothing moved by a refused name')

      const to = mod.removeProfile('work')
      assert.equal(join(to, '..'), join(home, `${root}-archive`))
      assert.ok(existsSync(join(to, 'auth.json')), 'its sign-ins go with it, kept')
      assert.deepEqual(mod.profileNames().sort(), ['default', 'home'])
      assert.deepEqual(readdirSync(join(home, root)), ['home'], 'the other profile stays')
    }
  } finally {
    process.env.HOME = saved
    rmSync(home, { recursive: true, force: true })
  }
})

test("full context: the largest window in Codex's own model list, which Codex lowers to each model's; none without the list", () => {
  const home = mkdtempSync(join(tmpdir(), 'dd-codex-home-'))
  const was = process.env.HOME
  try {
    process.env.HOME = home
    const rulesFile = join(home, 'rules.md')
    writeFileSync(rulesFile, 'rules')
    assert.equal(maxContextWindow(), null, 'before its first run there is no list: Codex keeps its default')
    mkdirSync(join(home, '.codex'))
    writeFileSync(join(home, '.codex', 'models_cache.json'), JSON.stringify({ models: [{ slug: 'a', max_context_window: 872000 }, { slug: 'b', max_context_window: 372000 }, { slug: 'c' }] }))
    assert.equal(maxContextWindow(), 872000)
    assert.equal(config({ rulesFile, mcp: {}, fullContext: true }).model_context_window, 872000)
    assert.equal('model_context_window' in config({ rulesFile, mcp: {}, fullContext: false }), false, "off: Codex's own")
    assert.ok(cliArgs('t', { rulesFile, mcp: {}, cliMode: 'default', fullContext: true }).includes('model_context_window=872000'), 'the terminal too')
    assert.equal(maxContextWindow('work'), null, 'another profile has its own list')
  } finally {
    process.env.HOME = was
    rmSync(home, { recursive: true, force: true })
  }
})

test('My skills meant for other folders are turned off in Codex by the path of their link in the profile, in Chat and the CLI', () => {
  const home = mkdtempSync(join(tmpdir(), 'dd-codex-skills-'))
  const was = process.env.HOME
  try {
    process.env.HOME = home
    const rulesFile = join(home, 'rules.md')
    writeFileSync(rulesFile, 'rules')
    assert.equal('skills' in config({ rulesFile, mcp: {} }), false, 'nothing hidden: no rules of ours')
    assert.deepEqual(config({ rulesFile, mcp: {}, hideSkills: ['pdf'] }).skills, { config: [{ path: join(home, '.codex', 'skills', 'pdf', 'SKILL.md'), enabled: false }] })
    assert.deepEqual(config({ rulesFile, mcp: {}, profile: 'work', hideSkills: ['pdf'] }).skills?.config[0]?.path, join(home, '.codex-profiles', 'work', 'skills', 'pdf', 'SKILL.md'))
    const args = cliArgs('t', { rulesFile, mcp: {}, cliMode: 'default', hideSkills: ['pdf'] })
    assert.ok(args.includes(`skills={ "config" = [{ "path" = ${JSON.stringify(join(home, '.codex', 'skills', 'pdf', 'SKILL.md'))}, "enabled" = false }] }`), args.join(' '))
  } finally {
    process.env.HOME = was
    rmSync(home, { recursive: true, force: true })
  }
})
