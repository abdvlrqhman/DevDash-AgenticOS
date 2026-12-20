import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { arch, tmpdir } from 'node:os'
import { join } from 'node:path'

// deploy/compacks-update.sh in a staged install: root, runuser and the network are stand-ins (PATH shims), so it runs
// here as anyone, offline, into a folder of this test's own. Everything else (checksum, archive checks, the version
// check, versioned dirs and the `current` switch) is the script's own.
const dir = mkdtempSync(join(tmpdir(), 'dd-compacks-update-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
const target = arch() === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl'
const shims = join(dir, 'shims'), site = join(dir, 'site'), base = join(dir, 'opt', 'compacks'), link = join(dir, 'bin', 'compacks')
for (const d of [shims, site, join(dir, 'bin')]) mkdirSync(d, { recursive: true })
const shim = (name: string, body: string) => { writeFileSync(join(shims, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(shims, name), 0o755) }
shim('id', 'echo 0')
shim('runuser', 'shift 3; exec "$@"') // runuser -u devdash-build -- cmd…
shim('install', 'a=(); while (($#)); do case $1 in -o|-g) shift 2;; *) a+=("$1"); shift;; esac; done; exec /usr/bin/install "${a[@]}"')
// curl: the URL's last two path parts name a file of the staged release site.
shim('curl', `out=; url=; while (($#)); do case $1 in -o) out=$2; shift 2;; -H|--max-time) shift 2;; -*) shift;; *) url=$1; shift;; esac; done
f="${site}/$(basename "$(dirname "$url")")_$(basename "$url")"; [[ -f $f ]] || exit 22
if [[ -n $out ]]; then cp "$f" "$out"; else cat "$f"; fi`)

/** A release of a stand-in compacks that reports `version`; `corrupt`: its published checksum doesn't match. */
function release(version: string, corrupt = false) {
  const pkg = join(dir, `pkg-${version}`)
  mkdirSync(join(pkg, `compacks-${target}`), { recursive: true })
  writeFileSync(join(pkg, `compacks-${target}`, 'compacks'), `#!/bin/sh\necho "compacks ${version}"\n`, { mode: 0o755 })
  const tar = join(site, `v${version}_compacks-${target}.tar.gz`)
  execFileSync('tar', ['-czf', tar, '-C', pkg, `compacks-${target}`])
  const sha = createHash('sha256').update(readFileSync(tar)).digest('hex')
  writeFileSync(join(site, `v${version}_compacks-${target}.sha256`), `${corrupt ? sha.replace(/^./, (c) => (c === '0' ? '1' : '0')) : sha}  compacks-${target}.tar.gz\n`)
  const url = `https://github.com/abdvlrqhman/compacks/releases/download/v${version}/compacks-${target}.tar.gz`
  const json = JSON.stringify({ tag_name: `v${version}`, assets: [{ name: `compacks-${target}.tar.gz`, browser_download_url: url }] }, null, 2)
  writeFileSync(join(site, `tags_v${version}`), json)
}
const run = (...args: string[]) => spawnSync('bash', [join(import.meta.dirname, 'compacks-update.sh'), ...args], {
  encoding: 'utf8', env: { PATH: `${shims}:/usr/bin:/bin`, DEVDASH_COMPACKS_BASE: base, DEVDASH_COMPACKS_LINK: link },
})

test('compacks-update: --ensure installs the version DevDash needs, Update the latest release, checked against its checksum; the previous one stays', async () => {
  const { VERSION } = await import('../apps/agent/src/compacks.ts')
  const { COMPACKS_VERSION } = await import('../apps/server/src/modules/status/service.ts')
  assert.equal(/MIN=([\d.]+)/.exec(readFileSync(join(import.meta.dirname, 'compacks-update.sh'), 'utf8'))?.[1], VERSION, "the script's floor is the agent's")
  assert.equal(COMPACKS_VERSION, VERSION, "the Server page's is the agent's")
  release('0.1.2')
  const first = run('0.1.2')
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /compacks: 0\.1\.2/)
  assert.equal(statSync(join(base, '0.1.2', 'bin', 'compacks')).mode & 0o777, 0o755)
  assert.equal(readlinkSync(join(base, 'current')), join(base, '0.1.2'))
  assert.equal(readlinkSync(link), join(base, 'current', 'bin', 'compacks'))
  // Every deploy (--ensure): 0.1.2 is older than DevDash needs, so the needed version goes in.
  release(VERSION)
  const ensured = run('--ensure')
  assert.equal(ensured.status, 0, ensured.stderr)
  assert.equal(readlinkSync(join(base, 'current')), join(base, VERSION))
  assert.ok(existsSync(join(base, '0.1.2')), 'the previous version stays, for rollback')
  assert.equal(execFileSync(join(base, 'current', 'bin', 'compacks'), ['--version'], { encoding: 'utf8' }).trim(), `compacks ${VERSION}`)
  // The Server page's Update (no argument): the latest release GitHub names.
  release('9.4.1')
  writeFileSync(join(site, 'releases_latest'), JSON.stringify({ tag_name: 'v9.4.1' }))
  const latest = run()
  assert.equal(latest.status, 0, latest.stderr)
  assert.equal(readlinkSync(join(base, 'current')), join(base, '9.4.1'))
  // With a working newer one there, a deploy changes nothing and downloads nothing (offline too).
  rmSync(site, { recursive: true }); mkdirSync(site)
  const again = run('--ensure')
  assert.equal(again.status, 0, again.stderr)
  assert.equal(readlinkSync(join(base, 'current')), join(base, '9.4.1'))
  // Update with GitHub unreachable: nothing changes.
  const offline = run()
  assert.equal(offline.status, 1)
  assert.match(offline.stderr, /couldn't read Compacks' latest release: nothing changed/)
  // Rolling back is asking for the previous version: it's kept (one back), so nothing is downloaded.
  const back = run(VERSION)
  assert.equal(back.status, 0, back.stderr)
  assert.equal(readlinkSync(join(base, 'current')), join(base, VERSION))
})

test('compacks-update refuses a bad checksum, a bad version and a release without this machine\'s build, changing nothing', () => {
  const before = readlinkSync(join(base, 'current'))
  release('0.9.0', true)
  const bad = run('0.9.0')
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /checksum mismatch: nothing changed/)
  assert.ok(!existsSync(join(base, '0.9.0')))
  assert.match(run('9.9.9; reboot').stderr, /bad version/)
  rmSync(join(site, `v0.9.0_compacks-${target}.tar.gz`))
  writeFileSync(join(site, 'tags_v0.9.0'), JSON.stringify({ tag_name: 'v0.9.0', assets: [] }))
  assert.match(run('0.9.0').stderr, /has no compacks-.*\(yet\): nothing changed/)
  assert.equal(readlinkSync(join(base, 'current')), before)
})
