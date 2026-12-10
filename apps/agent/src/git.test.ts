import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// git.ts fixes its allowed-paths regex to DEVDASH_PROJECTS_ROOT at load, so set it before importing it (dynamically).
const root = mkdtempSync(join(tmpdir(), 'dd-git-'))
process.env.DEVDASH_PROJECTS_ROOT = root
const dir = join(root, 'projects', 'app')
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const g = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env })
const commit = (msg: string) => g('commit', '-q', '--allow-empty', '-m', msg)

test('isAncestor sees a --no-ff merge and a fast-forward as merged, and an open branch as not', async () => {
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { env })
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't')
  commit('base')
  const { ops } = await import('./git.ts')

  // A branch with work, not merged yet.
  g('checkout', '-q', '-b', 'dd/aaa'); commit('work on aaa'); g('checkout', '-q', 'main')
  assert.deepEqual(await ops.isAncestor({ path: dir, branch: 'dd/aaa', base: 'main' }), { ancestor: false, mergeCommit: null, mergedAt: null })

  // --no-ff merge: ancestor, and the merge commit is the real merge (two parents).
  g('merge', '--no-ff', '-q', '-m', 'Merge dd/aaa', 'dd/aaa')
  const noff = await ops.isAncestor({ path: dir, branch: 'dd/aaa', base: 'main' })
  assert.equal(noff.ancestor, true)
  assert.ok(noff.mergeCommit)
  assert.ok(noff.mergedAt && noff.mergedAt > 0)
  const parents = g('rev-list', '--parents', '-n', '1', noff.mergeCommit!).trim().split(' ')
  assert.equal(parents.length, 3, 'the reported merge commit has two parents (a real --no-ff merge)')

  // Fast-forward merge: ancestor, with no merge commit — reports the branch tip.
  g('checkout', '-q', '-b', 'dd/bbb'); commit('work on bbb'); g('checkout', '-q', 'main')
  g('merge', '--ff-only', '-q', 'dd/bbb')
  const ff = await ops.isAncestor({ path: dir, branch: 'dd/bbb', base: 'main' })
  assert.equal(ff.ancestor, true)
  assert.equal(ff.mergeCommit, g('rev-parse', 'dd/bbb').trim(), 'a fast-forward reports the branch tip as the merge point')

  // A branch that no longer exists can't be told to be merged.
  assert.equal((await ops.isAncestor({ path: dir, branch: 'dd/gone', base: 'main' })).ancestor, false)
})

test('risks: uncommitted changes in the checkout and its worktrees, and commits not on the remote', async () => {
  const { ops } = await import('./git.ts')
  const repo = join(root, 'projects', 'risky')
  const rg = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env })
  rg('commit', '-q', '--allow-empty', '-m', 'base')
  // No remote: nothing to compare with, so no unpushed count.
  assert.deepEqual(await ops.risks({ path: repo }), { changes: 0, worktrees: [], remote: false, unpushed: null })

  const origin = join(root, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', origin], { env })
  rg('remote', 'add', 'origin', origin); rg('push', '-q', 'origin', 'main')
  const wt = join(root, 'worktrees', 'risky', 'abc')
  rg('worktree', 'add', '-q', '-b', 'dd/abc', wt, 'main')
  execFileSync('git', ['-C', wt, 'commit', '-q', '--allow-empty', '-m', 'local only'], { env })
  writeFileSync(join(wt, 'new.txt'), 'x')
  writeFileSync(join(repo, 'a.txt'), 'x'); writeFileSync(join(repo, 'b.txt'), 'y')
  const r = await ops.risks({ path: repo })
  assert.equal(r.changes, 2)
  assert.equal(r.remote, true)
  assert.deepEqual(r.worktrees, [{ path: wt, branch: 'dd/abc', changes: 1 }])
  assert.deepEqual(r.unpushed, [{ branch: 'dd/abc', commits: 1 }])
  await assert.rejects(ops.risks({ path: '/etc' }), /not a DevDash project folder/)
})

test('worktree review shows committed and uncommitted changes with literal paths', async (t) => {
  const { ops } = await import('./git.ts')
  const repo = join(root, 'projects', 'review')
  const worktree = join(root, 'worktrees', 'review', 'session')
  const inDir = (path: string, ...args: string[]) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', env })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env })
  t.after(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(worktree, { recursive: true, force: true })
  })
  writeFileSync(join(repo, 'settings.js'), 'export const limit = 3\n')
  writeFileSync(join(repo, 'old.txt'), 'old content\n')
  writeFileSync(join(repo, 'todo.txt'), 'First task\n')
  writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n')
  writeFileSync(join(repo, '.gitattributes'), '*.js filter=review\n')
  inDir(repo, 'add', '.')
  inDir(repo, 'commit', '-qm', 'Base')
  inDir(repo, 'worktree', 'add', '-q', '-b', 'dd/session', worktree, 'main')
  writeFileSync(join(worktree, 'settings.js'), 'export const limit = 4\n')
  inDir(worktree, 'commit', '-qam', 'Adjust limit')
  inDir(worktree, 'rm', '-q', 'old.txt')
  inDir(repo, 'config', 'filter.review.required', 'true')
  writeFileSync(join(worktree, 'todo.txt'), 'First task\nSecond task\n')
  writeFileSync(join(worktree, 'ignored.txt'), 'ignored\n')
  writeFileSync(join(worktree, 'notes [draft].md'), '# New notes\n')
  const index = inDir(worktree, 'rev-parse', '--git-path', 'index').trim()
  const before = readFileSync(index)
  const review = { path: worktree, base: 'main' }
  assert.deepEqual(await ops.reviewChanges(review), { files: [
    { path: 'old.txt', added: 0, removed: 1 },
    { path: 'settings.js', added: 1, removed: 1 },
    { path: 'todo.txt', added: 1, removed: 0 },
    { path: 'notes [draft].md', added: null, removed: null, untracked: true },
  ], diff: null, truncated: false })
  assert.match((await ops.reviewChanges({ ...review, file: 'settings.js' })).diff!, /-export const limit = 3\n\+export const limit = 4/)
  assert.match((await ops.reviewChanges({ ...review, file: 'notes [draft].md' })).diff!, /\+# New notes/)
  assert.equal((await ops.reviewChanges({ ...review, file: 'ignored.txt' })).diff, '')
  assert.deepEqual(readFileSync(index), before)
  assert.throws(() => ops.reviewChanges({ ...review, file: '../settings.js' }), /project-relative file/)
  assert.throws(() => ops.reviewChanges({ ...review, path: '/etc' }), /not a DevDash project folder/)
})
