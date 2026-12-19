// `devdash session send|after`: a job wakes a DevDash session when it has news, so no agent polls or sleeps on it.
// Works the same for every agent; the server's rules are in apps/server/src/modules/claude/wake.ts.
import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { parseArgs } from 'node:util'

export type Call = (method: string, params: object) => Promise<Record<string, unknown>>

export const SESSION_HELP = `Wake one of your DevDash sessions when a job has news, instead of having it poll or wait.

  devdash session send [<session-id>] <text>        a message into the session (default: this one, $DEVDASH_SESSION_ID)
                                                    text "-" reads it from stdin
  devdash session after [--id <session-id>] [--quiet-on-success] -- <command...>
                                                    runs the command, then sends its exit code, duration and last
                                                    lines of output; exits with the command's code

It arrives as "(DevDash) Job: ...": queued while the session works, starting it when it's idle. Your own sessions only.
Detached, so it outlives the session's turn:  setsid nohup devdash session after -- make render > /tmp/render.log 2>&1 &`

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const noSession = () => new Error('Which session? Pass its id, or run this from a DevDash session (it sets DEVDASH_SESSION_ID).')

/** `send`'s words: an id first only when it looks like one and text follows, so `send render done` is all text. */
export function parseSend(args: string[], env: Record<string, string | undefined>) {
  const rest = args[0] === '--' ? args.slice(1) : args
  const id = rest.length > 1 && ID.test(rest[0]!) ? rest[0]! : env.DEVDASH_SESSION_ID
  const text = (id === rest[0] ? rest.slice(1) : rest).join(' ')
  if (!text) throw new Error('Usage: devdash session send [<session-id>] <text>   ("-" reads the text from stdin)')
  if (!id) throw noSession()
  return { id, text }
}

/** `after`'s options, then the command after `--`. One word with spaces runs in sh (`-- 'make a && make b'`). */
export function parseAfter(args: string[], env: Record<string, string | undefined>) {
  const at = args.indexOf('--')
  if (at < 0 || at === args.length - 1) throw new Error('Usage: devdash session after [--id <session-id>] [--quiet-on-success] -- <command...>')
  const { values } = parseArgs({ args: args.slice(0, at), options: { id: { type: 'string' }, 'quiet-on-success': { type: 'boolean' } } })
  const id = values.id ?? env.DEVDASH_SESSION_ID
  if (!id) throw noSession()
  const command = args.slice(at + 1)
  return { id, quiet: !!values['quiet-on-success'], command, argv: command.length === 1 ? ['/bin/sh', '-c', command[0]!] : command }
}

export const duration = (ms: number) => {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

/** The last lines a person would see: colours gone, a progress bar's last state, long lines clipped. */
export function lastLines(out: string, n = 20) {
  const lines = out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').map((l) => (l.split('\r').filter((x) => x.trim()).at(-1) ?? '').trimEnd())
  while (lines.length && !lines.at(-1)) lines.pop()
  return lines.slice(-n).map((l) => (l.length > 300 ? `${l.slice(0, 299)}…` : l).replaceAll('```', "'''"))
}

/** The message `after` sends: what ran, how it ended, and its last lines. */
export function afterText(command: string[], end: { code: number | null; signal: string | null; error?: string }, ms: number, out: string) {
  const cmd = command.join(' ')
  const what = `\`${cmd.length > 120 ? `${cmd.slice(0, 119)}…` : cmd}\``
  const head = end.error ? `${what} couldn't start: ${end.error}`
    : end.signal ? `${what} was killed by ${end.signal} after ${duration(ms)}`
    : end.code === 0 ? `${what} finished: exit 0 after ${duration(ms)}`
    : `${what} failed: exit ${end.code} after ${duration(ms)}`
  const lines = lastLines(out)
  return lines.length ? `${head}\n\nLast lines of its output:\n\`\`\`\n${lines.join('\n')}\n\`\`\`` : head
}

// Writing to a closed stdout (the terminal went away, a pipe closed) must not stop the command or the report.
const write = (s: NodeJS.WritableStream, d: Buffer) => { try { s.write(d) } catch { /* gone */ } }

/** Runs the command with its output passed through, then wakes the session. Resolves to the command's exit code. */
export async function runAfter(a: ReturnType<typeof parseAfter>, send: (id: string, text: string) => Promise<unknown>, io = { out: process.stdout as NodeJS.WritableStream, err: process.stderr as NodeJS.WritableStream }) {
  const started = Date.now()
  let tail = ''
  const keep = (d: Buffer) => { tail = (tail + d.toString('utf8')).slice(-32_000) }
  for (const s of [io.out, io.err]) s.on('error', () => {})
  const child = spawn(a.argv[0]!, a.argv.slice(1), { stdio: ['inherit', 'pipe', 'pipe'] })
  child.stdout.on('data', (d: Buffer) => { write(io.out, d); keep(d) })
  child.stderr.on('data', (d: Buffer) => { write(io.err, d); keep(d) })
  // Stopping this wrapper stops the command, and the session still hears how it ended.
  const forward = (sig: NodeJS.Signals) => () => { child.kill(sig) }
  const sigs = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((sig) => [sig, forward(sig)] as const)
  for (const [sig, fn] of sigs) process.on(sig, fn)
  const end = await new Promise<{ code: number | null; signal: string | null; error?: string }>((resolve) => {
    child.on('error', (err) => resolve({ code: 127, signal: null, error: err.message }))
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
  for (const [sig, fn] of sigs) process.off(sig, fn)
  const code = end.code ?? 128 + (constants.signals[end.signal as NodeJS.Signals] ?? 0)
  if (!(a.quiet && code === 0)) {
    try {
      await send(a.id, afterText(a.command, end, Date.now() - started, tail))
    } catch (err) {
      io.err.write(`devdash: couldn't tell the session: ${(err as Error).message}\n`)
    }
  }
  return code
}

// A deploy restarts the agent and the server for a minute or two: a job's news waits for them rather than being lost.
const TRANSIENT = /Can't reach DevDash|not connected to your account|did not answer in time/
export async function patient<T>(fn: () => Promise<T>, tries = 6, waitMs = 30_000): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (err) {
      if (i >= tries || !TRANSIENT.test((err as Error).message)) throw err
      await new Promise((r) => setTimeout(r, waitMs))
    }
  }
}

const stdin = async () => {
  let s = ''
  for await (const c of process.stdin) s += c
  return s.trim()
}

/** Returns the exit code. */
export async function cli(cmd: string | undefined, args: string[], call: Call, env = process.env): Promise<number> {
  // `after`: an `after` job starting or ending, so DevDash knows the session still has work out (a followed one isn't done yet).
  const send = (id: string, text: string, check = false, after?: 'start' | 'end') => call('session.send', { id, text, from: env.DEVDASH_SESSION_ID ?? null, check, ...(after ? { after } : {}) })
  switch (cmd) {
    case 'send': {
      const a = parseSend(args, env)
      const r = await send(a.id, a.text === '-' ? await stdin() : a.text)
      console.log(`Sent to "${String(r.title)}" (${String(r.note)}).`)
      return 0
    }
    case 'after': {
      const a = parseAfter(args, env)
      // A wrong or archived session fails now, not after an hour's render; DevDash restarting doesn't stop the job.
      await send(a.id, '', true, 'start').catch((err: Error) => {
        if (!TRANSIENT.test(err.message)) throw err
        console.error(`devdash: ${err.message} Running it anyway; the session hears when it ends.`)
      })
      const code = await runAfter(a, (id, text) => patient(() => send(id, text, false, 'end')))
      // Quiet on success sends no news: DevDash still hears that the job is over.
      if (a.quiet && code === 0) await send(a.id, '', true, 'end').catch(() => {})
      return code
    }
    default:
      console.log(SESSION_HELP)
      return cmd && !['help', '--help', '-h'].includes(cmd) ? 1 : 0
  }
}
