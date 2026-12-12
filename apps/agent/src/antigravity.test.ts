import { test } from 'node:test'
import assert from 'node:assert/strict'
import { explain, locationIn, modeFor, poolsFromUsage, sessionParams } from './antigravity.ts'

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

test('its plan limits from `agy usage --json`: what is used of each window, per group of models', () => {
  // Its real answer's shape (1.5.29), trimmed.
  const out = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.998, reset_time: '2026-12-18T23:39:47Z' },
      { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-12T04:39:47Z' },
    ] },
    { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 }, { id: 'x', name: 'Monthly Limit Remaining', window: 'monthly' }] },
  ] } } })
  assert.deepEqual(poolsFromUsage(out), [
    { poolId: 'Gemini Models', label: 'Gemini Models', meters: [
      { meterId: 'gemini-weekly', window: 'P7D', usedPercent: 0.2, resetsAt: '2026-12-18T23:39:47Z' },
      { meterId: 'gemini-5h', window: 'PT5H', usedPercent: 25, resetsAt: '2026-12-12T04:39:47Z' },
    ] },
    { poolId: 'Claude and GPT models', label: 'Claude and GPT models', meters: [{ meterId: '3p-5h', window: 'PT5H', usedPercent: 0 }, { meterId: 'x', label: 'Monthly Limit' }] },
  ])
  assert.deepEqual(poolsFromUsage(''), [])
  assert.deepEqual(poolsFromUsage('{"status":"ERROR"}'), [])
})

test("Google's location block: its one-line error said plainly, and the country its log names, for Agent setup", () => {
  assert.match(explain('\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n', true)!, /this server's location.*An admin/)
  assert.equal(explain('User location is not supported for the API use, it said.', true), null, 'a reply needs its ⚠')
  assert.match(explain('transport error (InvalidArgument, HTTP 400): User location is not supported for the API use.: FAILED_PRECONDITION')!, /An admin/)
  assert.equal(explain('Here is why "User location is not supported" happens:\n1. Google geolocates the address.'), null, 'a reply about it is a reply')
  assert.equal(explain('Done.'), null)
  const log = 'W1212 01:23:11 aicode_scope.go:418] AICode rejected request with LOCATION_NOT_ELIGIBLE\nW1212 01:23:11 aicode_fallback.go:117] PERMISSION_DENIED (code 403): Your location is not eligible for this service at this time. Detected location: XX.); falling back'
  assert.deepEqual(locationIn(log), { country: 'XX' })
  assert.deepEqual(locationIn('LOCATION_NOT_ELIGIBLE'), { country: null })
  assert.equal(locationIn('I1212 OAuth: authenticated'), null)
})
