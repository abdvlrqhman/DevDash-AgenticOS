// What goes into the member's memory (recall.ts), read from what the sessions already wrote: no model call. Per turn
// of the transcript: what was asked (the owner's own words only), the agent's closing reply, the files it changed, the
// commands it ran and how they ended, errors and whether a later step fixed them, tests and their result, commits, and
// what it did through DevDash (tasks, PRs, deploys). Each gets a type by plain rules. Plus a session card (the digest),
// pins, and compaction summaries. Live after each turn (claude.ts, harness.ts), and as a one-off backfill.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import * as ledger from './ledger.ts'
import { linesFrom, ownerWords, strip, textOf, type Acc, type Pin } from './ledger.ts'
import { briefOn, cardsOn, devdashOn, type MemorySettings } from './memory-mode.ts'
import * as recall from './recall.ts'

const run = promisify(execFile)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Line = Record<string, any>
type Block = { type?: string; text?: string; name?: string; id?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; is_error?: boolean }

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t)
const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim()

/** The session a memory belongs to: its title, folder, project (the server's slug when known) and agent. */
export type Meta = { id: string; title?: string | null; cwd: string; project?: string | null; agent?: string | null; /** One of its subagents (Claude Code's agent id). */ sub?: string }

const AGENTS: Record<string, string> = { claude: 'Claude Code', opencode: 'OpenCode', codex: 'Codex', antigravity: 'Antigravity' }
/** What memories call a session's agent, from its harness. */
export const agentName = (harness: string | null | undefined) => AGENTS[harness ?? ''] ?? harness ?? null

/** A project's short name from a folder: /srv/devdash/projects/<slug>, its worktrees, ~/projects/<name>; else the folder's name. */
export function projectOf(cwd: string, root = process.env.DEVDASH_PROJECTS_ROOT || '/srv/devdash') {
  const m = new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(?:projects|worktrees)/([a-z0-9][a-z0-9-]*)`).exec(cwd)
    ?? new RegExp(`^${homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/projects/([^/]+)`).exec(cwd)
  return m ? m[1]! : basename(cwd) || null
}

export type Turn = {
  n: number; at: number
  /** The owner's own words; null when someone else started it (`by`). */
  prompt: string | null
  by: 'owner' | 'teammate' | 'devdash'
  /** DevDash's own message that started it (a delegated task, a schedule, a job's result), clipped. */
  via: string | null
  reply: string
  edited: string[]
  commands: { cmd: string; ok: boolean; code: string | null }[]
  errors: { what: string; key: string; error: string; fixed: boolean }[]
  tests: { cmd: string; ok: boolean; summary: string }[]
  commits: { sha: string | null; subject: string; message: string | null }[]
  devdash: string[]
  /** What its subagents reported back (Claude Code's Agent/Task results and background task notifications). */
  subagents: string[]
  reads: number
}
const TEST_RE = /\b(npm (run )?test|npx (vitest|jest|playwright test)|node --test|pytest|jest|vitest|go test|cargo test|flutter test|gradle\w* test|mvn test|bun test|deno test|phpunit|rspec)\b/
const EDIT = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
const DEVDASH_TOOL = /devdash.*?__(task_create|task_update|task_comment|devdash_deploy_request|review_card_update|delegate_task|note_upsert|session_message)$/

function testSummary(out: string) {
  const pass = /(?:^|\n)[#ℹ] pass (\d+)/.exec(out)?.[1] ?? /(\d+) (?:passed|passing)/.exec(out)?.[1]
  const fail = /(?:^|\n)[#ℹ] fail (\d+)/.exec(out)?.[1] ?? /(\d+) (?:failed|failing)/.exec(out)?.[1]
  return [pass && `${pass} passed`, fail && `${fail} failed`].filter(Boolean).join(', ')
}
const target = (name: string, input: Record<string, unknown>) => {
  const p = input.file_path ?? input.notebook_path ?? input.path
  if (typeof p === 'string') return `${name} ${p}`
  return typeof input.command === 'string' ? `${name} ${input.command.trim().split(/\s+/).slice(0, 3).join(' ')}` : name
}

/**
 * The transcript's turns, each from a message that isn't a tool result to the next, fed one line at a time (transcripts
 * run to 100 MB: nothing but the turns is kept). `others`: ids of messages a teammate sent (their words never kept).
 * `start(t, end)`: a turn began; `end` is where the line before it ended.
 */
export function turnReader(others: ledger.Others = new Set(), start: (t: Turn, before: { end: number; n: number }) => void = () => {}, o: { subagent?: boolean } = {}) {
  const out: Turn[] = []
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>()
  let t: Turn | null = null
  let prev = { end: 0, n: 0 }
  const feed = (n: number, line: Line | null, end = 0) => {
    const before = prev
    prev = { end, n }
    // A subagent's own transcript is all sidechain; in the session's, the sidechain lines are its subagents' (read apart).
    if (!line || (line.isSidechain && !o.subagent) || line.parent_tool_use_id || line.isCompactSummary || line.isMeta) return
    const at = Date.parse(line.timestamp ?? '') || 0
    const queued = line.type === 'attachment' && line.attachment?.type === 'queued_command'
    const content = queued ? line.attachment.prompt : line.message?.content
    if (line.type === 'user' || queued) {
      const results = Array.isArray(content) ? (content as Block[]).filter((b) => b.type === 'tool_result') : []
      if (results.length) {
        if (t) for (const r of results) result(t, r, calls, line)
        return
      }
      const uuid: string | undefined = queued ? line.attachment.source_uuid ?? line.uuid : line.uuid
      const raw = strip(textOf(content))
      if (!raw) return
      // A subagent's brief is its parent's words, not the owner's.
      const words = o.subagent || (uuid && others.has(uuid)) ? null : ownerWords(content, line)
      const teammate = !o.subagent && ((!!uuid && others.has(uuid)) || /^\s*<system-reminder>This message is from [^<]*a teammate/.test(textOf(content)))
      const note = /^<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>[\s\S]*?(?:<result>([\s\S]*?)(?:<\/result>|$))?/.exec(raw)
      t = { n, at, prompt: words, by: words ? 'owner' : teammate ? 'teammate' : 'devdash',
        via: words || teammate ? null : note ? oneLine(note[1]!) : clip(oneLine(raw), o.subagent ? 600 : 300),
        reply: '', edited: [], commands: [], errors: [], tests: [], commits: [], devdash: [], subagents: note?.[2] ? [clip(note[2].trim(), 1500)] : [], reads: 0 }
      out.push(t)
      calls.clear()
      start(t, before)
      return
    }
    if (!t || line.type !== 'assistant' || !Array.isArray(content)) return
    for (const b of content as Block[]) {
      if (b.type === 'text' && b.text?.trim()) t.reply = strip(b.text)
      if (b.type !== 'tool_use' || !b.name) continue
      const input = (b.input ?? {}) as Record<string, unknown>
      if (b.id) calls.set(b.id, { name: b.name, input })
      const path = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : null
      if (path && EDIT.has(b.name) && !t.edited.includes(path)) t.edited.push(path)
      if (b.name === 'Read' || b.name === 'Grep' || b.name === 'Glob') t.reads++
      const dd = DEVDASH_TOOL.exec(b.name)
      if (dd) t.devdash.push(`${dd[1]}${input.number ? ` #${input.number}` : input.branch ? ` ${input.branch}` : typeof input.title === 'string' ? ` "${clip(input.title, 60)}"` : ''}`)
    }
  }
  return { feed, turns: out }
}
/** All of a transcript's turns at once (tests). */
export function turns(lines: Iterable<{ n: number; line: Line | null }>, others: ledger.Others = new Set()): Turn[] {
  const r = turnReader(others)
  for (const { n, line } of lines) r.feed(n, line)
  return r.turns
}

function result(t: Turn, r: Block, calls: Map<string, { name: string; input: Record<string, unknown> }>, line: Line) {
  const call = calls.get(r.tool_use_id ?? '')
  if (!call) return
  calls.delete(r.tool_use_id!)
  const text = typeof r.content === 'string' ? r.content : textOf(r.content)
  const ok = !r.is_error
  if ((call.name === 'Agent' || call.name === 'Task') && ok && text.trim() && !/^Async agent launched/i.test(text)) {
    t.subagents.push(`${typeof call.input.description === 'string' ? `${call.input.description}: ` : ''}${clip(text.trim(), 1200)}`)
  }
  const key = target(call.name, call.input)
  if (ok) {
    for (const e of t.errors) if (!e.fixed && e.key === key) e.fixed = true
  } else t.errors.push({ what: key, key, error: clip(oneLine(text) || 'failed', 160), fixed: false })
  if (call.name !== 'Bash' || typeof call.input.command !== 'string') return
  const cmd = oneLine(call.input.command)
  const code = ok ? null : /Exit code (\d+)/.exec(text)?.[1] ?? null
  t.commands.push({ cmd: clip(cmd, 140), ok, code })
  if (TEST_RE.test(cmd)) t.tests.push({ cmd: clip(cmd, 100), ok, summary: testSummary(text || String(line.toolUseResult?.stdout ?? '')) })
  if (ok && /\bgit\b[^|;&]*\bcommit\b/.test(cmd)) {
    const c = commitOf(call.input.command, text)
    if (c) t.commits.push(c)
  }
  if (ok && /\bgh pr create\b/.test(cmd)) {
    const url = /https:\/\/github\.com\/\S+\/pull\/\d+/.exec(text)?.[0]
    t.devdash.push(`opened PR${url ? ` ${url}` : ''}`)
  }
}

/**
 * A commit from its command and output: the message from -m or a heredoc (-F -), the sha from git's "[branch sha]" line or
 * a `git log --oneline` line after it. Null when neither is there. Pure, tested.
 */
export function commitOf(cmd: string, out: string): { sha: string | null; subject: string; message: string | null } | null {
  const here = /\bcommit\b[^\n]*<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\b/.exec(cmd)?.[2]
  const ms = [...cmd.matchAll(/\s-m\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g)].map((m) => (m[1] ?? m[2] ?? '').replace(/\\(["\\$`])/g, '$1'))
  const message = (here ?? ms.join('\n\n')).trim() || null
  const head = /\[([^\]\s]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\] ([^\n]+)/.exec(out)
  const subject = message?.split('\n')[0]!.trim() ?? head?.[3]!.trim()
  if (!subject) return null
  const logged = new RegExp(`^([0-9a-f]{7,40}) ${subject.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm').exec(out)
  return { sha: head?.[2] ?? logged?.[1] ?? null, subject: clip(subject, 200), message }
}

/** A type by plain rules: bugfix, feature, change, failure, discovery or decision. Pure, tested. */
export function typeOf(t: Turn): string {
  const fixed = t.errors.some((e) => e.fixed)
  const open = t.errors.filter((e) => !e.fixed).length
  const testsFail = t.tests.length > 0 && !t.tests.at(-1)!.ok
  const words = `${t.prompt ?? t.via ?? ''} ${t.reply.slice(0, 400)} ${t.subagents.join(' ').slice(0, 400)}`
  if (t.commits.length) return commitType(t.commits.at(-1)!.subject)
  if (/\b(decided|decision|we'?ll go with|going with|chose|settled on)\b/i.test(t.reply.slice(0, 600)) && !t.edited.length) return 'decision'
  const changed = t.edited.length > 0 || t.subagents.some((x) => /\b(commit|merged|fixed|added)\b/i.test(x))
  if (changed && (fixed || /\b(fix|bug|broken|crash|regression|error|fails?)\b/i.test(words))) return 'bugfix'
  if (testsFail || (open && !t.edited.length && !t.reply)) return 'failure'
  if (changed && /\b(add|new|implement|build|create|support|introduce)\b/i.test(words)) return 'feature'
  if (changed) return 'change'
  return 'discovery'
}
export const commitType = (subject: string) =>
  /\b(fix|fixes|fixed|bug|broken|crash|regress\w*|no longer|never|again)\b/i.test(subject) ? 'bugfix'
    : /\b(add|adds|added|new|support|introduce|implement|build|builds)\b/i.test(subject) ? 'feature' : 'change'

/** One turn as a memory entry (null when it did and said nothing worth keeping). Pure, tested. */
export function turnEntry(t: Turn, meta: Meta): recall.Entry | null {
  if (!t.reply && !t.edited.length && !t.commands.length && !t.commits.length && !t.subagents.length) return null
  const asked = t.prompt ? `Asked: ${clip(t.prompt, 400)}` : t.by === 'teammate' ? "Asked by a teammate (their words aren't kept here)." : `Started by DevDash: ${t.via}`
  // A long report kept searchable whole (index lines and snippets clip it again).
  const lines = [
    asked,
    t.reply && `Answer: ${clip(t.reply, 3000)}`,
    t.edited.length && `Changed: ${t.edited.slice(0, 12).join(', ')}${t.edited.length > 12 ? ` (+${t.edited.length - 12})` : ''}`,
    t.commands.length && `Ran: ${t.commands.slice(-8).map((c) => `${c.ok ? '✓' : '✗'} ${c.cmd}${c.code ? ` (exit ${c.code})` : ''}`).join('; ')}`,
    t.tests.length && `Tests: ${t.tests.map((x) => `${x.ok ? 'passed' : 'failed'} ${x.cmd}${x.summary ? ` (${x.summary})` : ''}`).join('; ')}`,
    t.errors.length && `Errors: ${t.errors.slice(-5).map((e) => `${e.what}: ${e.error}${e.fixed ? ' (fixed later)' : ''}`).join('; ')}`,
    t.commits.length && `Commits: ${t.commits.map((c) => `${c.sha ?? ''} ${c.subject}`.trim()).join('; ')}`,
    t.devdash.length && `DevDash: ${t.devdash.join('; ')}`,
    t.subagents.length && `Subagents reported: ${t.subagents.map((x) => clip(x, 1500)).join('\n')}`,
  ].filter(Boolean) as string[]
  // Where it is, last and never clipped away (recall.put keeps 8,000 characters; its dedupe reads this line).
  const where = meta.sub ? `(subagent ${meta.sub} of session ${meta.id})` : `(transcript #${t.n}: transcript_expand with session_id ${meta.id} reads it)`
  const title = t.prompt ? oneLine(t.prompt) : t.reply ? oneLine(t.reply) : t.via ?? 'Turn'
  return {
    kind: 'turn', type: typeOf(t), title: clip(title, 140), body: `${clip(lines.join('\n'), 7000)}\n${where}`, files: t.edited, teammate: t.by === 'teammate',
    sessionId: meta.id, sessionTitle: meta.title, project: meta.project ?? projectOf(meta.cwd), cwd: meta.cwd, agent: meta.agent, at: t.at || undefined, key: `turn:${meta.id}${meta.sub ? `:${meta.sub}` : ''}:${t.n}`,
  }
}

/** A commit's full message from the session's own git (the transcript has only its first line), or null. */
async function commitMessage(cwd: string, sha: string) {
  if (!/^[0-9a-f]{7,40}$/.test(sha) || !existsSync(cwd)) return null
  try {
    return (await run('git', ['-C', cwd, 'log', '-1', '--format=%B', sha], { timeout: 3000, maxBuffer: 64 * 1024 })).stdout.trim() || null
  } catch {
    return null
  }
}

/** The session card: what it was about and where it got, from the ledger. Deterministic, tested. */
export function digest(meta: Meta, acc: Acc, pins: Pin[], turnCount: number): recall.Entry | null {
  const opening = acc.owner[0]?.text
  const files = Object.entries(acc.files).sort((a, b) => (b[1].edited + b[1].written) - (a[1].edited + a[1].written) || b[1].last - a[1].last).slice(0, 10)
    .map(([p, f]) => `${p}${f.edited + f.written ? ` (changed ${f.edited + f.written})` : ' (read)'}`)
  const plan = acc.planFrom === 'tasks' ? Object.values(acc.tasks) : acc.plan ?? []
  const mark = (s: string) => (s === 'completed' ? '[done]' : s === 'in_progress' ? '[doing]' : '[ ]')
  const own = pins.filter((p) => !p.teammate)
  if (!opening && !files.length && !own.length) return null
  const body = [
    `Session "${meta.title ?? 'untitled'}"${meta.agent ? ` on ${meta.agent}` : ''}, in ${meta.cwd}.`,
    opening && `Opening message: ${clip(opening, 500)}`,
    files.length && `Files: ${files.join('; ')}`,
    plan.length && `Plan: ${plan.slice(0, 12).map((t) => `${mark(t.status)} ${clip(oneLine(t.content), 100)}`).join('; ')}`,
    own.length && `Pins: ${own.slice(-10).map((p) => `${p.kind}: ${clip(p.text, 160)}`).join('; ')}`,
    `${acc.owner.length} owner message${acc.owner.length === 1 ? '' : 's'} kept, ${turnCount} turn${turnCount === 1 ? '' : 's'} recorded.`,
  ].filter(Boolean).join('\n')
  return {
    kind: 'digest', type: 'session', title: `Session: ${meta.title ?? clip(oneLine(opening ?? 'untitled'), 80)}`, body, files: files.map((f) => f.replace(/ \(.*\)$/, '')),
    sessionId: meta.id, sessionTitle: meta.title, project: meta.project ?? projectOf(meta.cwd), cwd: meta.cwd, agent: meta.agent, key: `digest:${meta.id}`,
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Running it: after each turn, serially per session, from where the last pass stopped.

const chains = new Map<string, Promise<unknown>>()
const serial = <T>(id: string, fn: () => Promise<T>): Promise<T> => {
  const next = (chains.get(id) ?? Promise.resolve()).catch(() => {}).then(fn)
  chains.set(id, next)
  void next.finally(() => { if (chains.get(id) === next) chains.delete(id) }).catch(() => {})
  return next
}
const lastDigest = new Map<string, number>()
export const DIGEST_EVERY_MS = 10 * 60_000

/**
 * Records the turns appended to `file` since the last pass. The last turn is read again next time (it may still grow),
 * and written in place: one entry per turn. Returns how many entries it wrote.
 */
export function captureTurns(meta: Meta, file: string, others: ledger.Others, o: { git?: boolean } = {}) {
  const cap = `cap:${meta.id}${meta.sub ? `:${meta.sub}` : ''}`
  return serial(meta.id, async () => {
    const saved = JSON.parse(recall.meta(cap) ?? '{"end":0,"n":0}') as { end: number; n: number }
    try { if (statSync(file).size < saved.end) Object.assign(saved, { end: 0, n: 0 }) } catch { return 0 }
    let resume = saved
    let read = 0
    const r = turnReader(others, (_t, before) => { resume = before.n >= saved.n ? before : saved }, { subagent: !!meta.sub })
    for await (const l of linesFrom(file, saved.end, saved.n)) { r.feed(l.n, l.line, l.end); read++; if (!r.turns.length) resume = { end: l.end, n: l.n } }
    if (!read) return 0
    let wrote = 0
    for (const t of r.turns) {
      const e = turnEntry(t, meta)
      if (e) { recall.put(e); wrote++ }
      for (const c of t.commits) {
        const msg = c.message ?? (o.git !== false && c.sha ? await commitMessage(meta.cwd, c.sha) : null) ?? c.subject
        recall.put({ kind: 'commit', type: commitType(c.subject), title: c.subject, body: msg, files: t.edited, teammate: t.by === 'teammate',
          sessionId: meta.id, sessionTitle: meta.title, project: meta.project ?? projectOf(meta.cwd), cwd: meta.cwd, agent: meta.agent, at: t.at || undefined, key: `commit:${c.sha ?? `${meta.id}:${t.n}`}` })
        wrote++
      }
    }
    // The next pass starts at the last turn's first line, so that turn is written again, whole.
    recall.setMeta(cap, JSON.stringify({ end: resume.end, n: resume.n }))
    return wrote
  })
}

/**
 * Claude Code's subagents of a session (<transcript>/subagents/agent-*.jsonl): their own turns, commits included, under
 * the session. Only files changed since `since`.
 */
export async function captureSubagents(meta: Meta, file: string, o: { git?: boolean; since?: number } = {}) {
  const dir = join(file.replace(/\.jsonl$/, ''), 'subagents')
  let names: string[] = []
  try { names = readdirSync(dir).filter((f) => /^agent-[\w-]+\.jsonl$/.test(f)) } catch { return 0 }
  let wrote = 0
  for (const f of names) {
    const path = join(dir, f)
    try { if (o.since && statSync(path).mtimeMs < o.since) continue } catch { continue }
    const sub = f.slice(0, -6)
    let desc = ''
    try { desc = String((JSON.parse(readFileSync(join(dir, `${sub}.meta.json`), 'utf8')) as { description?: unknown }).description ?? '') } catch { /* none */ }
    wrote += await captureTurns({ ...meta, sub, title: `${meta.title ?? 'session'} › ${desc || sub}` }, path, new Set(), o)
  }
  return wrote
}

/** The session card, now. */
export function captureDigest(meta: Meta, acc: Acc, pins: Pin[]) {
  lastDigest.set(meta.id, Date.now())
  const e = digest(meta, acc, pins, recall.turnCount(meta.id))
  return e ? recall.put(e) : null
}
const later = new Map<string, NodeJS.Timeout>()
/** The card at most every ten minutes per session; a turn inside that window gets a write at its end, so the last one counts. */
function card(meta: Meta, file: string) {
  const write = async () => captureDigest(meta, await ledger.ledgerOf(file, ledger.live(meta.id)), ledger.state(meta.id).pins)
  const wait = DIGEST_EVERY_MS - (Date.now() - (lastDigest.get(meta.id) ?? 0))
  if (wait <= 0) return write()
  if (!later.has(meta.id)) later.set(meta.id, setTimeout(() => { later.delete(meta.id); void write().catch(() => {}) }, wait).unref())
}

/** A pin, also kept across sessions; `replaces`: an earlier memory's id it supersedes. Returns its id. */
export function capturePin(meta: Meta, p: Pin, replaces?: number) {
  const id = recall.put({
    kind: 'pin', type: p.kind, title: p.text, body: `${p.text}${p.why ? `\nWhy: ${p.why}` : ''}`, teammate: !!p.teammate, sessionId: meta.id, sessionTitle: meta.title,
    project: meta.project ?? projectOf(meta.cwd), cwd: meta.cwd, agent: meta.agent, key: `pin:${meta.id}:${p.kind}:${createHash('sha1').update(p.text).digest('hex')}`, // the text itself only scrubbed, in the body
  })
  if (replaces !== undefined) recall.supersede(replaces, id)
  return id
}

/** A compaction summary the agent wrote (Claude Code's PostCompact). */
export function captureSummary(meta: Meta, text: string) {
  if (!text.trim()) return null
  return recall.put({ kind: 'summary', type: 'summary', title: `Compaction summary: ${meta.title ?? 'session'}`, body: text, sessionId: meta.id, sessionTitle: meta.title,
    project: meta.project ?? projectOf(meta.cwd), cwd: meta.cwd, agent: meta.agent, key: `summary:${meta.id}:${Date.now()}` })
}

const subagentsAt = new Map<string, number>()
/**
 * After a turn (both drivers), in the background: the turns since the last pass, the subagents' turns, and the session
 * card; or, with `summary`, the compaction summary the agent just wrote. Only with DevDash memory on.
 */
export function afterTurn(meta: Meta, file: string | null, mem: MemorySettings, o: { summary?: string } = {}) {
  if (!devdashOn(mem)) return
  void (async () => {
    recall.pruneDaily(mem.retentionDays)
    if (o.summary) return void captureSummary(meta, o.summary)
    if (!file) return
    // Who sent what, as each line is read (ledger.live): a teammate's message sent during this pass is marked by then.
    const others = ledger.live(meta.id)
    await captureTurns(meta, file, others)
    const since = subagentsAt.get(meta.id) ?? 0
    subagentsAt.set(meta.id, Date.now())
    await captureSubagents(meta, file, { since })
    if (cardsOn(mem)) await card(meta, file)
  })().catch((err: Error) => console.error(`memory [${meta.id.slice(0, 8)}] capture:`, err.message))
}

/**
 * The session-start brief: with a new session's first message, if the owner wrote it (not a teammate, not DevDash's own
 * message starting a delegated task, a schedule or a job), and it isn't a slash command. Null otherwise.
 */
export function startBrief(o: { id: string; fresh: boolean; owner: boolean; command: boolean; content: unknown; mem: MemorySettings; project: string | null; cwd: string }) {
  // The owner's first message of their own: a session opened by a command, a teammate or DevDash still gets it then.
  if (!o.fresh || !o.owner || o.command || !briefOn(o.mem) || !ownerWords(o.content) || !ledger.firstMessage(o.id)) return null
  try { return recall.brief(o.project ?? projectOf(o.cwd), o.cwd) } catch (err) { console.error('memory brief:', (err as Error).message); return null }
}

// ---------------------------------------------------------------------------------------------------------------------
// Backfill: the member's existing transcripts, once, on request (Account → Memory). One file at a time, yielding between.

/** The member's transcripts: Claude Code's under every profile, and DevDash's own for the other agents. */
export function transcripts(home = homedir()): string[] {
  const roots = [join(home, '.claude', 'projects')]
  try { for (const p of readdirSync(join(home, '.claude-profiles'))) roots.push(join(home, '.claude-profiles', p, 'projects')) } catch { /* none */ }
  const files: string[] = []
  for (const r of roots) {
    let dirs: string[] = []
    try { dirs = readdirSync(r) } catch { continue }
    for (const d of dirs) try { for (const f of readdirSync(join(r, d))) if (f.endsWith('.jsonl')) files.push(join(r, d, f)) } catch { /* not a folder */ }
  }
  const acp = join(home, '.local', 'share', 'devdash', 'sessions')
  try { for (const f of readdirSync(acp)) if (f.endsWith('.jsonl')) files.push(join(acp, f)) } catch { /* none */ }
  return files
}

/** What the server knows of one of the member's sessions (memory/routes.ts backfill), by its id. */
export type Known = { cwd: string; project: string | null; harness: string | null; title: string | null }

/**
 * The session behind a transcript: its id (the file's name), folder, title and agent. From the server's record when it
 * has one (DevDash's ACP transcripts said no folder before keep() wrote it on each line), else from its own lines; read
 * only as far as needed.
 */
async function metaOf(file: string, known?: Known): Promise<Meta | null> {
  const id = basename(file, '.jsonl')
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return null
  const acp = file.includes('/.local/share/devdash/')
  let cwd = known?.cwd ?? '', title: string | null = null, first: string | null = null, agent: string | null = null, k = 0
  for await (const { line } of linesFrom(file)) {
    if (!line) continue
    if (!cwd && typeof line.cwd === 'string') cwd = line.cwd
    if (!agent && typeof line.agent === 'string') agent = line.agent
    if (line.type === 'custom-title' && typeof line.customTitle === 'string') title = line.customTitle
    if (line.type === 'summary' && typeof line.summary === 'string' && !title) title = line.summary
    if (!first && line.type === 'user') first = ownerWords(line.message?.content, line)
    // Claude Code may write its title lines later on; DevDash's own transcripts have none.
    if (cwd && (known?.title || ((title || first) && (acp || ++k > 400)))) break
  }
  try { title = String((JSON.parse(readFileSync(join(file.replace(/\.jsonl$/, ''), 'custom-title.json'), 'utf8')) as { customTitle?: unknown }).customTitle ?? '') || title } catch { /* none */ }
  title = known?.title || title
  return {
    id, cwd: cwd || '/', title: title ? clip(oneLine(title), 120) : first ? clip(oneLine(first), 80) : null, project: known?.project ?? null,
    agent: (known?.harness && agentName(known.harness)) || agent || (acp ? 'other agent' : 'Claude Code'),
  }
}

/**
 * Records the member's transcripts changed in the last `days` days. Idempotent: entries are keyed, passes resume.
 * `sessions`: the server's record of the member's sessions; entries of one recorded before it was known get its folder,
 * project and agent.
 */
export async function backfill(o: { days: number; files?: string[]; git?: boolean; onFile?: (f: string) => void; sessions?: Record<string, Known> }) {
  const since = Date.now() - o.days * 86_400_000
  let files = 0, entries = 0
  for (const f of o.files ?? transcripts()) {
    try { if (statSync(f).mtimeMs < since) continue } catch { continue }
    const known = o.sessions && Object.hasOwn(o.sessions, basename(f, '.jsonl')) ? o.sessions[basename(f, '.jsonl')] : undefined
    const meta = await metaOf(f, known)
    if (!meta) continue
    o.onFile?.(f)
    if (known) recall.relabel(meta.id, meta.cwd, meta.project ?? projectOf(meta.cwd), meta.agent ?? null)
    const state = ledger.state(meta.id) // its pins and teammates' messages, kept next to DevDash's transcripts
    entries += await captureTurns(meta, f, ledger.live(meta.id), { git: o.git })
    entries += await captureSubagents(meta, f, { git: o.git, since })
    for (const p of state.pins) { capturePin(meta, p); entries++ }
    files++
    await new Promise((r) => setImmediate(r)) // the agent answers its sessions between files
  }
  return { files, entries }
}
