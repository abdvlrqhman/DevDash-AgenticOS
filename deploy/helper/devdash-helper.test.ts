import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer, get } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HELPER = new URL('./devdash-helper.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

function call(req: unknown, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [HELPER], {
    input: typeof req === 'string' ? req : JSON.stringify(req) + '\n',
    env: { ...process.env, DEVDASH_HELPER_DRYRUN: '1', ...env },
    encoding: 'utf8',
  })
  return JSON.parse(r.stdout) as { ok: boolean; error?: string; created?: boolean; planned: string[] }
}

const ok = { username: 'alice', name: 'Alice Smith', email: 'alice@example.com', admin: false }

test('creates a new member with argv-only commands', () => {
  const r = call({ cmd: 'user-ensure', args: ok })
  assert.equal(r.ok, true)
  assert.equal(r.created, true)
  assert.equal(r.planned[0], 'useradd --create-home --shell /bin/bash --user-group --comment Alice Smith alice')
  assert.ok(r.planned.includes('usermod -aG devdash-users alice'))
  assert.ok(!r.planned.some((c) => c.includes('-aG sudo')), 'members get no sudo')
  assert.equal(r.planned.at(-1), 'systemctl enable --now devdash-agent@alice.socket')
})

test('admins get sudo; existing regular accounts are adopted, system accounts refused', () => {
  const adopt = call({ cmd: 'user-ensure', args: { ...ok, admin: true } }, { DEVDASH_HELPER_FAKE_UID: '1000' })
  assert.equal(adopt.ok, true)
  assert.equal(adopt.created, false)
  assert.ok(adopt.planned.includes('usermod -aG sudo alice'))
  assert.ok(!adopt.planned.some((c) => c.startsWith('useradd')))
  const sys = call({ cmd: 'user-ensure', args: ok }, { DEVDASH_HELPER_FAKE_UID: '33' })
  assert.match(sys.error!, /refused: existing account is not a regular user/)
})

test('rejects bad input and unknown commands', () => {
  for (const username of ['root', 'devdash-build', 'Alice', 'a;rm -rf /', '../x', 'systemd-x']) {
    assert.match(call({ cmd: 'user-ensure', args: { ...ok, username } }).error!, /refused: invalid username/, username)
  }
  assert.match(call({ cmd: 'user-ensure', args: { ...ok, name: 'Eve\nroot' } }).error!, /refused: invalid text/)
  assert.match(call({ cmd: 'user-ensure', args: { ...ok, name: 'a:b' } }).error!, /refused: invalid text/)
  assert.match(call({ cmd: 'user-ensure', args: { ...ok, email: 'x@y' } }).error!, /refused: invalid email/)
  assert.match(call({ cmd: 'sh', args: {} }).error!, /refused: unknown command/)
  assert.match(call({ cmd: 'constructor', args: {} }).error!, /refused: unknown command/)
  assert.match(call('not json\n').error!, /refused/)
  const noEmail = call({ cmd: 'user-ensure', args: { ...ok, email: undefined } })
  assert.equal(noEmail.ok, true, 'email is optional')
  assert.ok(!noEmail.planned.some((c) => c.includes('git config')), 'no git identity without an email')
})

test('set-password: validated, sent to chpasswd on stdin (never on the command line)', () => {
  const r = call({ cmd: 'set-password', args: { username: 'alice', password: 'correct horse' } }, { DEVDASH_HELPER_FAKE_UID: '1000' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.planned, ['chpasswd <stdin>'])
  assert.ok(!JSON.stringify(r.planned).includes('correct horse'))
  assert.match(call({ cmd: 'set-password', args: { username: 'alice', password: '' } }, { DEVDASH_HELPER_FAKE_UID: '1000' }).error!, /refused/)
  assert.match(call({ cmd: 'set-password', args: { username: 'alice', password: 'a:b long enough' } }, { DEVDASH_HELPER_FAKE_UID: '1000' }).error!, /refused/)
  assert.match(call({ cmd: 'set-password', args: { username: 'root', password: 'long enough pw' } }).error!, /refused: invalid username/)
  assert.match(call({ cmd: 'set-password', args: { username: 'alice', password: 'long enough pw' } }, { DEVDASH_HELPER_FAKE_UID: '33' }).error!, /refused: not a member/)
})

test('deploy: only full commit ids, one at a time, in the background', () => {
  const sha = 'a'.repeat(40)
  const r = call({ cmd: 'deploy', args: { sha } })
  assert.equal(r.ok, true)
  assert.equal(r.planned.at(-1), `systemctl start --no-block devdash-deploy@${sha}.service`)
  assert.ok(r.planned[0].startsWith('systemctl list-units'), 'checks for a running deploy first')
  for (const bad of ['main', 'a'.repeat(12), 'A'.repeat(40), `${'a'.repeat(39)};`, `${'a'.repeat(40)} x`, 42]) {
    assert.match(call({ cmd: 'deploy', args: { sha: bad } }).error!, /refused: not a full commit id/, String(bad))
    assert.match(call({ cmd: 'deploy-status', args: { sha: bad } }).error!, /refused: not a full commit id/, String(bad))
  }
  const s = call({ cmd: 'deploy-status', args: { sha } }) as unknown as { ok: boolean; ran: boolean; planned: string[] }
  assert.equal(s.ok, true)
  assert.equal(s.ran, false)
  assert.deepEqual(s.planned, [])
})

test('tailnet-isolate: owner-match REJECT rules per port, uid resolved from the username (not trusted)', () => {
  const r = call({ cmd: 'tailnet-isolate', args: { username: 'alice', ports: [41000, 41001] } }, { DEVDASH_HELPER_FAKE_UID: '1000' })
  assert.equal(r.ok, true)
  // -C (check) then -A (append) for each port, with ! --uid-owner <resolved uid>.
  assert.deepEqual(r.planned, [
    'iptables -C OUTPUT -o lo -p tcp --dport 41000 -m owner ! --uid-owner 1000 -j REJECT',
    'iptables -A OUTPUT -o lo -p tcp --dport 41000 -m owner ! --uid-owner 1000 -j REJECT',
    'iptables -C OUTPUT -o lo -p tcp --dport 41001 -m owner ! --uid-owner 1000 -j REJECT',
    'iptables -A OUTPUT -o lo -p tcp --dport 41001 -m owner ! --uid-owner 1000 -j REJECT',
  ])
})

test('tailnet-unisolate: removes the same rules (-D)', () => {
  const r = call({ cmd: 'tailnet-unisolate', args: { username: 'alice', ports: [41000] } }, { DEVDASH_HELPER_FAKE_UID: '1000' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.planned, [
    'iptables -C OUTPUT -o lo -p tcp --dport 41000 -m owner ! --uid-owner 1000 -j REJECT',
    'iptables -D OUTPUT -o lo -p tcp --dport 41000 -m owner ! --uid-owner 1000 -j REJECT',
  ])
})

test('tailnet-isolate: validates username, uid is a member account, and the ports', () => {
  assert.match(call({ cmd: 'tailnet-isolate', args: { username: 'root', ports: [41000] } }).error, /refused: invalid username/)
  assert.match(call({ cmd: 'tailnet-isolate', args: { username: 'alice', ports: [41000] } }).error, /refused: not a member account/) // no FAKE_UID: unknown account
  assert.match(call({ cmd: 'tailnet-isolate', args: { username: 'alice', ports: [80] } }, { DEVDASH_HELPER_FAKE_UID: '1000' }).error, /refused: invalid port/)
  assert.match(call({ cmd: 'tailnet-isolate', args: { username: 'alice', ports: [] } }, { DEVDASH_HELPER_FAKE_UID: '1000' }).error, /refused: give 1-8 ports/)
  assert.match(call({ cmd: 'tailnet-isolate', args: { username: 'alice', ports: 41000 } }, { DEVDASH_HELPER_FAKE_UID: '1000' }).error, /refused: give 1-8 ports/)
})

test('opencode-update starts its own update unit without waiting; its status is read-only', () => {
  const r = call({ cmd: 'opencode-update' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.planned, ['systemctl start --no-block devdash-opencode-update.service'])
  const s = call({ cmd: 'opencode-update-status' }) as unknown as { ok: boolean; state: string; planned: string[] }
  assert.equal(s.ok, true)
  assert.equal(s.state, 'inactive')
  assert.deepEqual(s.planned, [])
})

test("browser-update downloads the release the server picked, only of neko's major version DevDash speaks", () => {
  const r = call({ cmd: 'browser-update', args: { version: '3.2.0' } })
  assert.equal(r.ok, true)
  assert.deepEqual(r.planned, [
    'systemctl reset-failed devdash-browser-update.service',
    'systemd-run --unit devdash-browser-update --no-block --quiet /usr/bin/docker pull --quiet ghcr.io/m1k1o/neko/chromium:3.2.0',
  ])
  for (const version of [undefined, '4.0.0', '3.2', 'latest', '3.2.0 ; rm -rf /', '3.2.0\n']) {
    assert.match(call({ cmd: 'browser-update', args: { version } }).error, /refused: invalid version/, String(version))
  }
  const s = call({ cmd: 'browser-update-status' }) as unknown as { ok: boolean; state: string; planned: string[] }
  assert.equal(s.state, 'inactive')
  assert.deepEqual(s.planned, [])
})

test('the browser runs the newest release downloaded, else its original image; stopping it clears the older ones', () => {
  const fake = (tags: string) => ({ DEVDASH_HELPER_FAKE_TAGS: tags })
  const v = (tags: string) => call({ cmd: 'browser-version' }, fake(tags)) as unknown as { image: string; major: number }
  assert.equal(v('').image, 'ghcr.io/m1k1o/neko/chromium:3.1')
  assert.equal(v('3.1 3.2.0 3.10.1 3.9.4 latest 4.0.0').image, 'ghcr.io/m1k1o/neko/chromium:3.10.1', 'by number, not text; never another major')
  assert.equal(v('').major, 3)
  assert.deepEqual(call({ cmd: 'browser-start' }, fake('3.1 3.2.0')).planned, [
    'install -d -m 0750 -o root -g devdash /run/devdash/browser-cdp',
    'install -d -m 1777 -o root -g root /run/devdash/browser-cdp/proxy',
    'ln -sfnT proxy/cdp.sock /run/devdash/browser-cdp/cdp.sock',
    'docker run devdash-browser ghcr.io/m1k1o/neko/chromium:3.2.0',
  ])
  assert.deepEqual(call({ cmd: 'browser-stop' }, fake('3.1 3.1.6 3.2.0')).planned, [
    'docker stop --time 15 devdash-browser', 'docker rm -f devdash-browser',
    'docker rmi ghcr.io/m1k1o/neko/chromium:3.1.6', 'docker image prune -f --filter label=net.m1k1o.neko.api-version',
  ])
})

test('claude-update starts the update unit without waiting; its status is read-only', () => {
  const r = call({ cmd: 'claude-update' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.planned, ['systemctl start --no-block devdash-claude-update.service'])
  const s = call({ cmd: 'claude-update-status' }) as unknown as { ok: boolean; state: string; planned: string[] }
  assert.equal(s.ok, true)
  assert.equal(s.state, 'inactive')
  assert.deepEqual(s.planned, [])
})

test('project-access: a private project opens only to its creator and members; a team one to the whole team', () => {
  const uid = { DEVDASH_HELPER_FAKE_UID: '1001' }
  const p = call({ cmd: 'project-access', args: { id: 7, slug: 'icetv', owner: 'ann', users: ['bob', 'bob'] } }, uid)
  assert.equal(p.ok, true)
  assert.deepEqual(p.planned, [
    'chown ann /srv/devdash/projects/icetv', 'chmod 2770 /srv/devdash/projects/icetv', 'setfacl --set u::rwx,g::---,o::---,u:bob:rwx,m::rwx /srv/devdash/projects/icetv',
    'chown ann /srv/devdash/worktrees/icetv', 'chmod 2770 /srv/devdash/worktrees/icetv', 'setfacl --set u::rwx,g::---,o::---,u:bob:rwx,m::rwx /srv/devdash/worktrees/icetv',
  ])
  assert.deepEqual(call({ cmd: 'project-access', args: { id: 7, slug: 'icetv', owner: 'ann', users: [] } }, uid).planned.filter((x) => x.startsWith('setfacl')),
    ['setfacl --set u::rwx,g::---,o::---,m::rwx /srv/devdash/projects/icetv', 'setfacl --set u::rwx,g::---,o::---,m::rwx /srv/devdash/worktrees/icetv'], 'only the creator')
  const team = call({ cmd: 'project-access', args: { id: 7, slug: 'icetv', owner: 'ann', users: null } }, uid)
  assert.deepEqual(team.planned.slice(0, 3), ['setfacl -b /srv/devdash/projects/icetv', 'chgrp devdash-users /srv/devdash/projects/icetv', 'chmod 2775 /srv/devdash/projects/icetv'])
  assert.match(call({ cmd: 'project-access', args: { id: 7, slug: '../etc', owner: 'ann', users: [] } }, uid).error, /refused: invalid project name/)
  assert.match(call({ cmd: 'project-access', args: { id: 7, slug: 'icetv', owner: 'root', users: [] } }, uid).error, /refused: invalid username/)
  assert.match(call({ cmd: 'project-access', args: { id: 7, slug: 'icetv', owner: 'ann', users: ['bob;rm'] } }, uid).error, /refused: invalid username/)
  assert.match(call({ cmd: 'project-access', args: { id: 7, slug: 'icetv', owner: 'ann', users: [] } }).error, /refused: not a member account/, 'no such login')
  assert.match(call({ cmd: 'project-access', args: { id: 7, slug: 'icetv', owner: 'ann', users: 'bob' } }, uid).error, /refused: give the members as a list/)
})

test('project-trash/restore/purge: only a project id and short name, fixed folders, argv only', () => {
  const t = call({ cmd: 'project-trash', args: { id: 7, slug: 'dd-delete-test' } })
  assert.equal(t.ok, true)
  assert.deepEqual(t.planned.slice(-2), [
    'mv -T -- /srv/devdash/projects/dd-delete-test /srv/devdash/trash/7-dd-delete-test/checkout',
    'mv -T -- /srv/devdash/worktrees/dd-delete-test /srv/devdash/trash/7-dd-delete-test/worktrees',
  ])
  const r = call({ cmd: 'project-restore', args: { id: 7, slug: 'dd-delete-test' } })
  assert.deepEqual(r.planned, [
    'mv -T -- /srv/devdash/trash/7-dd-delete-test/checkout /srv/devdash/projects/dd-delete-test',
    'mv -T -- /srv/devdash/trash/7-dd-delete-test/worktrees /srv/devdash/worktrees/dd-delete-test',
    'rmdir -- /srv/devdash/trash/7-dd-delete-test',
  ])
  assert.deepEqual(call({ cmd: 'project-purge', args: { id: 7, slug: 'dd-delete-test' } }).planned, ['rm -rf --one-file-system -- /srv/devdash/trash/7-dd-delete-test'])
  for (const slug of ['', '..', '../etc', 'a/b', 'A', '-x', 'a b', 'x'.repeat(41), 7]) {
    for (const cmd of ['project-trash', 'project-restore', 'project-purge']) {
      assert.match(call({ cmd, args: { id: 7, slug } }).error!, /refused: invalid project name/, `${cmd} ${slug}`)
    }
  }
  for (const id of [0, -1, 1.5, '7', '7/../..', null]) {
    assert.match(call({ cmd: 'project-purge', args: { id, slug: 'x' } }).error!, /refused: invalid project id/, String(id))
  }
})

test('browser actions run as neko with fixed operations and validated arguments', () => {
  const invoke = (args: object) => call({ cmd: 'browser-action', args })
  assert.deepEqual(invoke({ kind: 'scroll', direction: 'down' }).planned, ['docker exec --user neko devdash-browser xdotool mousemove 400 300 click --repeat 5 5'])
  assert.deepEqual(invoke({ kind: 'click', x: 200, y: 300 }).planned, ['docker exec --user neko devdash-browser xdotool mousemove 200 300 click 1'])
  assert.equal(invoke({ kind: 'open', url: 'https://example.com/' }).ok, true)
  assert.deepEqual(invoke({ kind: 'type', text: 'lofi beats' }).planned, ['docker exec --user neko devdash-browser xdotool type --clearmodifiers --delay 12 -- lofi beats'])
  assert.deepEqual(invoke({ kind: 'press', key: 'Enter' }).planned, ['docker exec --user neko devdash-browser xdotool key --clearmodifiers Return'])
  assert.deepEqual(invoke({ kind: 'press', key: 'Back' }).planned, ['docker exec --user neko devdash-browser xdotool key --clearmodifiers Alt+Left'])
  for (const args of [{ kind: 'key' }, { kind: 'click', x: 0, y: 10 }, { kind: 'scroll', direction: 'keyup' },
    { kind: 'open', url: 'file:///tmp' }, { kind: 'open', url: 'https://user:password@example.test' },
    { kind: 'type', text: '' }, { kind: 'type', text: 'a\nb' }, { kind: 'type', text: 'a\tb' }, { kind: 'type', text: 'a\x1bb' }, { kind: 'press', key: 'Alt+F4' }, { kind: 'press', key: 'toString' }]) {
    assert.equal(invoke(args).ok, false)
  }
})

test('embedded browser CDP proxy compiles cleanly and Chromium policies preserve sandbox with CDP enabled', () => {
  const src = readFileSync(HELPER, 'utf8')
  const pyMatch = src.match(/const BROWSER_CDP_PROXY_TEXT = String\.raw`([\s\S]*?)`\n/)
  assert.ok(pyMatch, 'BROWSER_CDP_PROXY_TEXT should use String.raw')
  const dir = mkdtempSync(join(tmpdir(), 'dd-cdp-py-'))
  try {
    const tmpPy = join(dir, 'proxy.py')
    writeFileSync(tmpPy, pyMatch[1])
    execFileSync('python3', ['-m', 'py_compile', tmpPy])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  assert.match(pyMatch[1], /hmac\.compare_digest/, 'CDP proxy uses constant-time token compare')
  assert.match(pyMatch[1], /x-devdash-cdp-token/, 'CDP proxy requires X-DevDash-CDP-Token')
  assert.match(pyMatch[1], /DEVDASH_CDP_TOKEN/, 'CDP proxy uses dedicated DEVDASH_CDP_TOKEN (not Neko token)')
  assert.match(pyMatch[1], /AF_UNIX/, 'CDP proxy binds a Unix domain socket instead of TCP')
  assert.match(pyMatch[1], /ALLOWED_CDP_METHODS/, 'CDP proxy enforces a strict WebSocket method allowlist')
  assert.ok(!src.includes('127.0.0.1:9222:9223'), 'docker run must not expose CDP over TCP')

  assert.match(src, /DeveloperToolsAvailability:\s*0/, 'policy enables CDP on regular pages while protecting force-installed extensions')
  assert.match(src, /URLBlocklist:\s*\['file:\/\/\*',\s*'chrome:\/\/policy'/, 'policy keeps file:// blocklist')
  assert.match(src, /DownloadRestrictions:\s*3/, 'policy keeps download restrictions')
  assert.match(src, /AllowFileSelectionDialogs:\s*false/, 'policy keeps file dialog restriction')
})

test('browser proxy closes each discovery response and carries CDP commands when both peers offer compression', { skip: process.platform === 'win32', timeout: 8000 }, async (t) => {
  const script = readFileSync(HELPER, 'utf8').match(/const BROWSER_CDP_PROXY_TEXT = String\.raw`([\s\S]*?)`\n/)![1]
  const dir = mkdtempSync(join(tmpdir(), 'dd-proxy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const server = createServer((_req, res) => res.end('[]'))
  const upstream = new WebSocketServer({ server, perMessageDeflate: true })
  t.after(() => { upstream.close(); server.close() })
  upstream.on('connection', (socket) => socket.on('message', (data) => socket.send(data.toString())))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const socketPath = join(dir, 'cdp.sock')
  const proxy = spawn('python3', ['-c', script
    .replace('"/run/devdash-cdp/cdp.sock"', JSON.stringify(socketPath))
    .replace('("127.0.0.1", 9222)', `("127.0.0.1", ${addr.port})`)], { env: { ...process.env, DEVDASH_CDP_TOKEN: 'test-token' } })
  t.after(() => { proxy.kill() })
  for (let i = 0; i < 100 && !existsSync(socketPath) && proxy.exitCode === null; i++) await delay(20)
  assert.ok(existsSync(socketPath), 'Python proxy is listening')
  const headers = { 'X-DevDash-CDP-Token': 'test-token' }
  for (let i = 0; i < 2; i++) {
    const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      get({ socketPath, path: '/json/list', headers }, resolve).on('error', reject)
    })
    assert.equal(res.headers.connection, 'close')
    let body = ''
    for await (const chunk of res) body += chunk
    assert.equal(body, '[]')
  }
  const client = new WebSocket(`ws+unix://${socketPath}:/devtools/page/test`, { headers, perMessageDeflate: true })
  t.after(() => client.terminate())
  await once(client, 'open')
  assert.equal(client.extensions, '')
  const command = JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.title' } })
  const reply = once(client, 'message')
  client.send(command)
  assert.equal(String((await reply)[0]), command)
})

test('t3-ensure: validates member account, installs/enables systemd unit only, and never touches member home paths', () => {
  const r = call({ cmd: 't3-ensure', args: { username: 'alice', port: 3781 } }, { DEVDASH_HELPER_FAKE_UID: '1000' }) as unknown as {
    ok: boolean
    enabled: boolean
    port: number
    url: string
    planned: string[]
  }
  assert.equal(r.ok, true)
  assert.equal(r.enabled, true)
  assert.equal(r.port, 3781)
  assert.equal(r.url, 'http://127.0.0.1:3781/mcp')
  assert.ok(r.planned.includes('install -m 644 /opt/devdash/current/deploy/systemd/devdash-t3@.service /etc/systemd/system/devdash-t3@.service'))
  assert.equal(r.planned.at(-1), 'systemctl enable --now devdash-t3@alice')
  assert.ok(!r.planned.some((cmd) => cmd.includes('/home/')), 'root helper must never touch paths inside member homes')

  assert.match(call({ cmd: 't3-ensure', args: { username: 'root' } }).error!, /refused: invalid username/)
  assert.match(call({ cmd: 't3-ensure', args: { username: 'alice' } }).error!, /refused: not a member account/)
  assert.match(call({ cmd: 't3-ensure', args: { username: 'alice' } }, { DEVDASH_HELPER_FAKE_UID: '33' }).error!, /refused: not a member account/)
  assert.match(call({ cmd: 't3-ensure', args: { username: 'alice', port: 80 } }, { DEVDASH_HELPER_FAKE_UID: '1000' }).error!, /refused: invalid port/)
})

test('t3-update starts its own update unit without waiting; its status is read-only', () => {
  const r = call({ cmd: 't3-update' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.planned, ['systemctl start --no-block devdash-t3-update.service'])
  const s = call({ cmd: 't3-update-status' }) as unknown as { ok: boolean; state: string; planned: string[] }
  assert.equal(s.ok, true)
  assert.equal(s.state, 'inactive')
  assert.deepEqual(s.planned, [])
})

test('codex-update starts its own update unit without waiting; its status is read-only', () => {
  const r = call({ cmd: 'codex-update' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.planned, ['systemctl start --no-block devdash-codex-update.service'])
  const s = call({ cmd: 'codex-update-status' }) as unknown as { ok: boolean; state: string; planned: string[] }
  assert.equal(s.ok, true)
  assert.equal(s.state, 'inactive')
  assert.deepEqual(s.planned, [])
})
