import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { accountLimits } from './account-pool-limits.ts'
import { drainPoolUsage, poolRoster, poolTokenUsage } from './account-pool-usage.ts'

test('linked accounts keep isolated quota probes and durable, period-filtered proxy token counts', {
  skip: process.platform !== 'linux' || (process.getuid?.() ?? 0) < 1000,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), 'devdash-pool-meter-'))
  const dir = join(home, '.opencode-profiles', 'account-pool')
  const oldHome = process.env.HOME
  process.env.HOME = home
  const write = (path: string, content: string) => writeFileSync(join(dir, path), content, { mode: 0o600 })
  mkdirSync(join(dir, 'accounts'), { recursive: true, mode: 0o700 })
  write('.devdash-pool-v1', '')
  write('usage-key', 'fixture-management')
  for (const name of ['a', 'b', 'g', 'c']) write('accounts/' + name + '.json', JSON.stringify({
    type: name === 'g' ? 'antigravity' : name === 'c' ? 'claude' : 'codex', email: name + '@example.test', account_id: name,
    access_token: 'fixture-' + name, token_uri: 'https://invalid.test', base_url: 'https://invalid.test',
  }))
  symlinkSync(join(dir, 'accounts/a.json'), join(dir, 'accounts/duplicate.json'))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.pem')], { stdio: 'ignore' })
  // openssl may make the (public) certificate 0644 depending on the test runner's umask.
  chmodSync(join(dir, 'tls.pem'), 0o600)
  const calls: (string | undefined)[] = []
  let records: unknown[] = [], protectedQueue = false
  const server = createServer({ cert: readFileSync(join(dir, 'tls.pem')), key: readFileSync(join(dir, 'tls.key')) }, (req, res) => {
    assert.equal(req.url, '/v8/management/observability/usage/queue?count=32')
    calls.push(req.headers.authorization)
    res.writeHead(protectedQueue && req.headers.authorization !== 'Bearer fixture-management' ? 401 : 200)
    res.end(JSON.stringify(records))
  })
  try {
    const accounts = poolRoster()
    assert.equal(accounts.length, 4)
    assert.equal(new Set(accounts.map(a => a.id)).size, 4)
    for (const account of accounts) {
      const name = account.label.slice(0, 1)
      const result = await accountLimits(account, async (url, opts) => {
        const headers = new Headers(opts?.headers)
        assert.equal(opts?.redirect, 'error')
        assert.equal(headers.get('Authorization'), 'Bearer fixture-' + name)
        if (account.driver === 'codex') {
          assert.equal(String(url), 'https://chatgpt.com/backend-api/wham/usage')
          assert.equal(headers.get('ChatGPT-Account-Id'), name)
          return Response.json({ rate_limit: { primary_window: { used_percent: name === 'a' ? 23 : 75, limit_window_seconds: 18000, reset_at: 1820000000 } } })
        }
        if (account.driver === 'claude') return Response.json({ five_hour: { utilization: 0 }, seven_day: null })
        if (String(url).endsWith('fetchLicenses')) return Response.json({})
        if (String(url).endsWith('getUserQuotaSummary')) return new Response(null, { status: 403 })
        assert.ok(['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com'].includes(new URL(String(url)).hostname))
        if (String(url).endsWith('loadCodeAssist')) return Response.json({ paidTier: { name: 'Test plan' } })
        if (String(url).endsWith('fetchAvailableModels')) return Response.json({ models: {
          'gemini-a': { displayName: 'Gemini A', quotaInfo: { remainingFraction: 0.5 } },
          'gemini-b': { displayName: 'Gemini B', quotaInfo: { remainingFraction: 0.5 } },
        } })
        assert.ok(String(url).endsWith('retrieveUserQuotaSummary'))
        return Response.json({ groups: [{ displayName: 'Claude and GPT models', buckets: [
          { bucketId: '3p-5h', window: '5h', remainingFraction: 1 },
          { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.91 },
        ] }] })
      })
      assert.equal(result.windows[0]?.remainingPercent, { a: 77, b: 25, g: 50, c: 100 }[name])
      if (account.driver === 'antigravity') {
        assert.deepEqual(result.windows.map(w => [w.group, w.label]), [
          ['Gemini models', 'Model quota'], ['Claude & GPT models', 'Session'], ['Claude & GPT models', 'Weekly'],
        ])
        assert.equal(result.windows[0]?.groupDetail, 'Gemini A, Gemini B')
        assert.equal(result.plan, 'Test plan')
      }
      assert.doesNotMatch(JSON.stringify(result), /fixture-|invalid\.test/)
    }
    const a = accounts.find(a => a.label.startsWith('a@'))!, b = accounts.find(a => a.label.startsWith('b@'))!
    assert.match((await accountLimits(a, async () => new Response(null, { status: 401 }))).message!, /Sign in again/)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    write('port', String((server.address() as AddressInfo).port))
    await assert.rejects(() => drainPoolUsage(dir), /authentication/)
    assert.deepEqual(calls, [undefined])
    protectedQueue = true
    const now = Date.now()
    const event = (id: string, t: number, input: number, output: number) => ({
      timestamp: new Date(t).toISOString(), auth_index: id, execution_id: 'execution-' + id,
      api_key: 'never-persist-fixture', fail: { body: 'never-persist-fixture' }, generate: true,
      token_breakdown: { schema_version: 2, total_tokens: input + output, unclassified_tokens: 0,
        input: { total_tokens: input, cache_read_tokens: 2 }, output: { total_tokens: output } },
    })
    records = [event(a.id, now - 120000, 13, 3), event(b.id, now - 150000, 29, 2), event(a.id, now - 3 * 86400000, 50, 7)]
    await drainPoolUsage(dir)
    await drainPoolUsage(dir)
    assert.deepEqual(calls.slice(1), [undefined, 'Bearer fixture-management', undefined, 'Bearer fixture-management'])
    const oneDay = poolTokenUsage('day', 'America/New_York')
    assert.deepEqual(oneDay.find(a => a.label === 'a@example.test')?.tokens, { total: 16, input: 13, cached: 2, output: 3 })
    assert.equal(oneDay.find(a => a.label === 'b@example.test')?.tokens?.total, 31)
    assert.equal(oneDay.find(a => a.driver === 'antigravity')?.tokens?.total, 0)
    assert.equal(poolTokenUsage('week', 'Pacific/Auckland').find(row => row.id === a.id)?.tokens?.total, 73)
    assert.doesNotMatch(JSON.stringify(oneDay), /fixture|\.json|usage-key/)
    assert.equal(readFileSync(join(dir, 'usage.sqlite')).includes('never-persist-fixture'), false)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  }
})
