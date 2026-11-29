import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
test('repeated and concurrent account setup preserves the existing profile, client key and account files', {
  skip: process.platform !== 'linux' || (process.getuid?.() ?? 0) < 1000,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), 'devdash-pool-'))
  try {
    const setup = join(home, 'setup.sh')
    copyFileSync(new URL('./account-pool.sh', import.meta.url), setup)
    const cache = join(home, '.cache/devdash/account-pool/8.1.8')
    mkdirSync(cache, { recursive: true })
    chmodSync(join(home, '.cache/devdash/account-pool'), 0o700)
    // No network, background server or upstream provider is required to test provisioning.
    writeFileSync(join(cache, 'cli-proxy-api'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    writeFileSync(join(home, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    const root = join(home, '.opencode-profiles')
    mkdirSync(join(root, 'account-pool'), { recursive: true })
    const init = () => run('bash', [setup, 'init'], { env: { ...process.env, HOME: home, PATH: home + ':' + process.env.PATH } })
    await Promise.all([init(), init()])
    const pool = join(root, 'account-pool-2')
    const cfg = readFileSync(join(pool, 'proxy.yaml'), 'utf8')
    const parsed = JSON.parse(cfg)
    assert.equal(parsed.server.host, '127.0.0.1')
    assert.equal(parsed.server.tls.enable, true)
    assert.equal(parsed.routing.strategy, 'round-robin')
    assert.equal(statSync(pool).mode & 0o777, 0o700)
    assert.equal(statSync(join(pool, 'client-key')).mode & 0o777, 0o600)
    writeFileSync(join(pool, 'accounts', 'fixture.json'), '{}')
    await init()
    assert.equal(readFileSync(join(pool, 'proxy.yaml'), 'utf8'), cfg)
    assert.equal(readFileSync(join(pool, 'client-key'), 'utf8'), parsed.access['api-keys'][0])
    assert.equal(readFileSync(join(pool, 'accounts', 'fixture.json'), 'utf8'), '{}')
    assert.throws(() => statSync(join(root, 'account-pool', '.devdash-pool-v1')), { code: 'ENOENT' })
  } finally { rmSync(home, { recursive: true, force: true }) }
})
