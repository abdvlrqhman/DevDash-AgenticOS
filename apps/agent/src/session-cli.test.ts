import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { afterText, cli, duration, lastLines, parseAfter, parseSend, patient, runAfter } from './session-cli.ts'

const ID = '0b4c6c2e-1f7a-4d6b-9a51-5a4f0e1d2c3b'
const OTHER = '9f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f'
const env = { DEVDASH_SESSION_ID: ID }

test('send: the session defaults to the one the job came from; an id first only when it looks like one', () => {
  assert.deepEqual(parseSend(['render done'], env), { id: ID, text: 'render done' })
  assert.deepEqual(parseSend(['render', 'done'], env), { id: ID, text: 'render done' }, 'unquoted words are all text')
  assert.deepEqual(parseSend([OTHER, 'render done'], env), { id: OTHER, text: 'render done' })
  assert.deepEqual(parseSend([OTHER, '-'], {}), { id: OTHER, text: '-' }, 'stdin')
  assert.deepEqual(parseSend([OTHER], env), { id: ID, text: OTHER }, 'an id alone is the text, not a target')
  assert.throws(() => parseSend(['done'], {}), /Which session/)
  assert.throws(() => parseSend([], env), /Usage/)
})

test('after: options before --, the command after it; one word with spaces runs in sh', () => {
  assert.deepEqual(parseAfter(['--', 'make', '-j4'], env), { id: ID, quiet: false, command: ['make', '-j4'], argv: ['make', '-j4'] })
  assert.deepEqual(parseAfter(['--id', OTHER, '--quiet-on-success', '--', 'make a && make b'], {}),
    { id: OTHER, quiet: true, command: ['make a && make b'], argv: ['/bin/sh', '-c', 'make a && make b'] })
  assert.throws(() => parseAfter(['make'], env), /Usage/)
  assert.throws(() => parseAfter(['--'], env), /Usage/)
  assert.throws(() => parseAfter(['--', 'make'], {}), /Which session/)
})

test("after's message: how it ended, how long, and the last lines as a person would see them", () => {
  assert.equal(duration(4_400), '4s')
  assert.equal(duration(192_000), '3m 12s')
  assert.equal(duration(2 * 3600_000 + 5 * 60_000), '2h 5m')
  assert.deepEqual(lastLines('\x1b[32mok\x1b[0m\n10%\r50%\r100%\n\n\n'), ['ok', '100%'])
  assert.equal(lastLines(Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')).length, 20)
  assert.equal(lastLines('x'.repeat(1000))[0]!.length, 300)
  assert.equal(afterText(['make'], { code: 0, signal: null }, 3000, ''), '`make` finished: exit 0 after 3s')
  assert.equal(afterText(['make'], { code: 2, signal: null }, 3000, 'boom\n'), '`make` failed: exit 2 after 3s\n\nLast lines of its output:\n```\nboom\n```')
  assert.equal(afterText(['sleep', '9'], { code: null, signal: 'SIGTERM' }, 1000, ''), '`sleep 9` was killed by SIGTERM after 1s')
  assert.equal(afterText(['nope'], { code: 127, signal: null, error: 'spawn nope ENOENT' }, 0, ''), "`nope` couldn't start: spawn nope ENOENT")
})

const io = () => ({ out: new PassThrough(), err: new PassThrough() })

test('after runs the command, passes its output through, sends exit code and tail, and exits with its code', async () => {
  const sent: [string, string][] = []
  const streams = io()
  let shown = ''
  streams.out.on('data', (d) => { shown += d })
  const code = await runAfter(parseAfter(['--', 'echo one; echo two >&2; exit 3'], env), async (id, text) => void sent.push([id, text]), streams)
  assert.equal(code, 3)
  assert.equal(shown, 'one\n')
  assert.equal(sent.length, 1)
  assert.equal(sent[0]![0], ID)
  assert.match(sent[0]![1], /^`echo one; echo two >&2; exit 3` failed: exit 3 after \d+s\n\nLast lines of its output:\n```\none\ntwo\n```$/)
})

test('after: quiet on success sends nothing; a failed send or a missing program never changes the exit code', async () => {
  const sent: string[] = []
  assert.equal(await runAfter(parseAfter(['--quiet-on-success', '--', 'true'], env), async (_id, t) => void sent.push(t), io()), 0)
  assert.equal(sent.length, 0)
  const streams = io()
  let errs = ''
  streams.err.on('data', (d) => { errs += d })
  assert.equal(await runAfter(parseAfter(['--', 'exit 5'], env), async () => { throw new Error('session archived') }, streams), 5)
  assert.match(errs, /couldn't tell the session: session archived/)
  assert.equal(await runAfter(parseAfter(['--', 'no-such-program-xyz', 'a'], env), async (_id, t) => void sent.push(t), io()), 127)
  assert.match(sent[0]!, /couldn't start/)
})

test('the CLI checks the session before a long command, and sends with the session the job came from', async () => {
  const calls: Record<string, unknown>[] = []
  const call = async (method: string, params: object) => {
    calls.push({ method, ...params })
    if ((params as { id: string }).id === OTHER) throw new Error(`There is no session ${OTHER} of yours.`)
    return { ok: true, title: 'Render', note: '"Render" starts on it now' }
  }
  assert.equal(await cli('send', ['render', 'done'], call, env), 0)
  assert.deepEqual(calls[0], { method: 'session.send', id: ID, text: 'render done', from: ID, check: false })
  await assert.rejects(cli('after', ['--id', OTHER, '--', 'touch /tmp/never-run-by-devdash-test'], call, env), /no session/)
  assert.equal(calls.at(-1)!.check, true)
  assert.equal(calls.at(-1)!.after, 'start', 'DevDash hears a job is out for the session')
  assert.equal(calls.length, 2, 'nothing ran, nothing sent')
})

test("the job's news waits out a restart of DevDash, but not a refusal", async () => {
  let n = 0
  assert.equal(await patient(async () => { if (++n < 3) throw new Error("Can't reach DevDash (/run/x.sock)."); return 'sent' }, 6, 0), 'sent')
  n = 0
  await assert.rejects(patient(async () => { n++; throw new Error('"Render" is archived') }, 6, 0), /archived/)
  assert.equal(n, 1)
})

test("after runs the command even when DevDash is restarting at the start", async () => {
  let checked = 0
  const sent: string[] = []
  const call = async (_m: string, params: object) => {
    if ((params as { check: boolean }).check) { checked++; throw new Error("Can't reach DevDash (/run/x.sock).") }
    sent.push((params as { text: string }).text)
    return { ok: true }
  }
  assert.equal(await cli('after', ['--', 'exit 4'], call, env), 4)
  assert.equal(checked, 1)
  assert.match(sent[0]!, /failed: exit 4/)
})

test("after tells DevDash when the job ends, also when it's quiet on success", async () => {
  const calls: Record<string, unknown>[] = []
  const call = async (_m: string, params: object) => { calls.push(params as Record<string, unknown>); return { ok: true, title: 'Render' } }
  assert.equal(await cli('after', ['--quiet-on-success', '--', 'true'], call, env), 0)
  assert.deepEqual(calls.map((c) => [c.check, c.after, c.text]), [[true, 'start', ''], [true, 'end', '']])
  calls.length = 0
  assert.equal(await cli('after', ['--', 'exit 2'], call, env), 2)
  assert.deepEqual(calls.map((c) => [c.check, c.after]), [[true, 'start'], [false, 'end']])
})
