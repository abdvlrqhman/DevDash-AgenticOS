import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { poolProvider } from './account-pool.ts'

test('pool discovery verifies authentication before using the key and keeps the key out of OpenCode arguments', {
  skip: process.platform !== 'linux' || (process.getuid?.() ?? 0) < 1000,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), 'pool-catalog-'))
  const dir = join(home, '.opencode-profiles', 'account-pool')
  const oldHome = process.env.HOME
  process.env.HOME = home
  const calls: (string | undefined)[] = []
  let protectedEndpoint = false
  mkdirSync(dir, { recursive: true })
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.pem')], { stdio: 'ignore' })
  const server = createServer({ cert: readFileSync(join(dir, 'tls.pem')), key: readFileSync(join(dir, 'tls.key')) }, (req, res) => {
    calls.push(req.headers.authorization)
    res.writeHead(protectedEndpoint && !req.headers.authorization ? 401 : 200)
    res.end(JSON.stringify({ data: [{ id: 'fixture' }, { id: 'fixture' }, { id: 'invalid model' }, { id: 'antigravity/gemini-demo-high', owned_by: 'antigravity' }] }))
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    writeFileSync(join(dir, 'port'), String((server.address() as AddressInfo).port))
    writeFileSync(join(dir, 'client-key'), 'fixture-secret')
    writeFileSync(join(dir, '.devdash-pool-v1'), '')
    await assert.rejects(() => poolProvider('account-pool'), /authentication/)
    assert.deepEqual(calls, [undefined])
    protectedEndpoint = true
    const provider = await poolProvider('account-pool')
    assert.deepEqual(calls, [undefined, undefined, 'Bearer fixture-secret'])
    assert.deepEqual(provider.ids, ['antigravity/gemini-demo-high', 'fixture'])
    assert.deepEqual((await poolProvider('account-pool', 'antigravity')).ids, ['antigravity/gemini-demo-high'])
    assert.deepEqual((await poolProvider('account-pool', 'other')).ids, ['fixture'])
    assert.doesNotMatch(JSON.stringify(provider), /fixture-secret/)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  }
})
