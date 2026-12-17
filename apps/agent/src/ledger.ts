// Compaction survival. When an agent compacts its context, most of the
// working detail goes: the owner's exact words, the files in flight, the plan, what failed. This module rebuilds that
// "working state ledger" from the session's own transcript, here in the member's agent (no model call; the transcript
// never leaves this process), adds what the agent pinned, and decides when to hand it back. claude.ts and harness.ts
// detect compactions and inject; main.ts answers the MCP tools (memory_pin, session_state_get, transcript_search/expand).
// Claude Code's `.jsonl` and DevDash's own ACP transcripts are both Claude-shaped, so one reducer reads both.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

export const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Line = Record<string, any>
type Block = { type?: string; text?: string; name?: string; id?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; is_error?: boolean }

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t)
const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim()

/** DevDash's and Claude Code's notes inside a message, which aren't the person's words (web transcript.ts strips the same). */
export const strip = (t: string) => t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
  .replace(/^\s*<devdash-page\b[^>]*\/>\s*/, '').replace(/^\s*<devdash-voice\b[^>]*\/>\s*/, '').trim()

const textOf = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? (content as Block[]).map((b) => (b.type === 'text' ? b.text ?? '' : '')).filter(Boolean).join('\n') : ''

/**
 * Messages DevDash, Claude Code or a feature sent in the owner's name (web transcript.ts `injected` tells the same ones
 * apart), never the owner typing. A teammate's message starts with DevDash's note naming them.
 */
const MACHINE = /^(\((DevDash|Autopilot)\)|\[Request interrupted|\(From |⏰ Scheduled:|Continue where you left off\. \(DevDash|Base directory for this skill:|Caveat: The messages below|A teammate wrote:|<(command-name|command-message|local-command-|task-notification|bash-|user-prompt-submit-hook))/
const ONLY_TAG = /^<([a-z][a-z0-9-]*)>[\s\S]*<\/\1>$/
export function ownerWords(raw: unknown, line: Line = {}): string | null {
  if (line.isMeta || line.isSynthetic || line.isCompactSummary || line.isVisibleInTranscriptOnly) return null
  if (line.origin && line.origin.kind !== 'human') return null
  const full = textOf(raw)
  if (/^\s*<system-reminder>This message is from [^<]*a teammate/.test(full)) return null
  const said = strip(full)
  if (!said || MACHINE.test(said) || ONLY_TAG.test(said)) return null
  return said
}

/** What a tool call was, in a few words: the command, or the file, or the tool. */
function brief(name: string, input: Record<string, unknown> = {}) {
  const v = input.command ?? input.file_path ?? input.notebook_path ?? input.path ?? input.pattern ?? input.url ?? input.query
  return typeof v === 'string' && v ? `${name} ${clip(oneLine(v), 120)}` : name
}

const EDIT = new Set(['Edit', 'MultiEdit', 'NotebookEdit'])
export type Todo = { content: string; status: string }
/** The ledger as the transcript gives it, folded line by line (n: the line's number in the file, 1-based). */
export type Acc = {
  /** The owner's own messages: the first one always, and the newest (FIRST_KEEP + OWNER_KEEP at most). */
  owner: { n: number; uuid?: string; text: string }[]
  files: Record<string, { edited: number; written: number; read: number; last: number }>
  plan: Todo[] | null
  /** Claude Code's TaskCreate/TaskUpdate list, by task id; `planFrom`: which list was written last. */
  tasks: Record<string, Todo>
  planFrom: 'todos' | 'tasks' | null
  errors: { n: number; what: string; error: string }[]
  /** Tool calls waiting for their result, to say what failed (and to read a new task's id from its result). */
  calls: Map<string, { what: string; task?: string }>
  summary: string | null
  compactions: number
  uuids: Set<string>
}
export const emptyAcc = (): Acc => ({ owner: [], files: {}, plan: null, tasks: {}, planFrom: null, errors: [], calls: new Map(), summary: null, compactions: 0, uuids: new Set() })
const OWNER_KEEP = 40
const OWNER_CLIP = 4000

/** Adds one transcript line to the ledger. `others`: ids of messages DevDash knows weren't typed by the owner. */
export function fold(acc: Acc, line: Line, n: number, others: Set<string> = new Set()): Acc {
  if (!line || line.isSidechain || line.parent_tool_use_id) return acc // subagents' own work
  if (line.type === 'system' && line.subtype === 'compact_boundary') acc.compactions++
  if (line.type === 'user' && line.isCompactSummary) acc.summary = clip(textOf(line.message?.content), 8000)
  // A message Claude Code took in mid-turn is kept only as this attachment, under the id DevDash sent it with.
  const queued = line.type === 'attachment' && line.attachment?.type === 'queued_command'
  const content = queued ? line.attachment.prompt : line.message?.content
  if (line.type === 'user' || queued) {
    const results = Array.isArray(content) ? (content as Block[]).filter((b) => b.type === 'tool_result') : []
    if (results.length) {
      for (const r of results) result(acc, r, line, n)
      return acc
    }
    const uuid: string | undefined = queued ? line.attachment.source_uuid ?? line.uuid : line.uuid
    if (uuid && (acc.uuids.has(uuid) || others.has(uuid))) return acc
    const said = ownerWords(content, line)
    if (!said) return acc
    if (uuid) acc.uuids.add(uuid)
    const text = clip(said, OWNER_CLIP)
    // Claude Code can write a message taken mid-turn twice (its attachment, then a prompt under another id).
    if (acc.owner.slice(-5).some((m) => m.text === text)) return acc
    acc.owner.push({ n, uuid, text })
    if (acc.owner.length > OWNER_KEEP + 1) acc.owner.splice(1, 1) // the first message holds the brief: kept
    return acc
  }
  if (line.type !== 'assistant' || !Array.isArray(line.message?.content)) return acc
  for (const b of line.message.content as Block[]) {
    if (b.type !== 'tool_use' || !b.name) continue
    const input = (b.input ?? {}) as Record<string, unknown>
    const path = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : null
    if (path && (EDIT.has(b.name) || b.name === 'Write' || b.name === 'Read')) {
      const f = (acc.files[path] ??= { edited: 0, written: 0, read: 0, last: n })
      f.last = n
      if (EDIT.has(b.name)) f.edited++
      else if (b.name === 'Write') f.written++
      else f.read++
    }
    if (b.name === 'TodoWrite' && Array.isArray(input.todos)) {
      acc.plan = (input.todos as { content?: unknown; status?: unknown }[]).map((t) => ({ content: String(t.content ?? ''), status: String(t.status ?? 'pending') }))
      acc.planFrom = 'todos'
    }
    if (b.name === 'TaskUpdate' && typeof input.taskId === 'string') {
      const t = acc.tasks[input.taskId]
      if (input.status === 'deleted') delete acc.tasks[input.taskId]
      else if (t || typeof input.subject === 'string') {
        acc.tasks[input.taskId] = { content: typeof input.subject === 'string' ? input.subject : t!.content, status: typeof input.status === 'string' ? input.status : t?.status ?? 'pending' }
      }
      acc.planFrom = 'tasks'
    }
    if (b.id) {
      acc.calls.set(b.id, { what: brief(b.name, input), ...(b.name === 'TaskCreate' && typeof input.subject === 'string' ? { task: input.subject } : {}) })
      // Calls that never got a result (a stop): forgotten oldest first.
      if (acc.calls.size > 500) acc.calls.delete(acc.calls.keys().next().value!)
    }
  }
  return acc
}

function result(acc: Acc, r: Block, line: Line, n: number) {
  const call = acc.calls.get(r.tool_use_id ?? '')
  if (!call) return
  acc.calls.delete(r.tool_use_id!)
  const text = typeof r.content === 'string' ? r.content : textOf(r.content)
  if (call.task && !r.is_error) {
    const id = line.toolUseResult?.task?.id ?? /Task #(\w+)/.exec(text)?.[1]
    if (id) acc.tasks[String(id)] = { content: call.task, status: 'pending' }
    acc.planFrom = 'tasks'
  }
  if (r.is_error) {
    acc.errors.push({ n, what: call.what, error: clip(oneLine(text) || 'failed', 300) })
    if (acc.errors.length > 10) acc.errors.shift()
  }
}

const planOf = (acc: Acc) => (acc.planFrom === 'tasks' ? Object.values(acc.tasks) : acc.plan ?? [])

export type Pin = { kind: string; text: string; why?: string; at: string; teammate?: true }
export type Counts = { messages: number; pins: number; files: number; plan: boolean; failures: number }
/**
 * The ledger as text. `compact`: the version injected after a compaction (about 1,500 tokens at most); otherwise the full
 * one session_state_get returns. `owner: false`: a teammate's turn, so none of the owner's own messages (nor the summary,
 * which retells them).
 */
export function render(acc: Acc, pins: Pin[], o: { compact: boolean; owner: boolean; summary?: string | null }): { text: string; counts: Counts } {
  const B = o.compact
    ? { pins: 1500, owner: 2400, each: 700, first: 500, plan: 800, planItem: 140, files: 700, fileCount: 15, errors: 500, error: 120, errorCount: 5 }
    : { pins: 8000, owner: 24_000, each: 2000, first: 2000, plan: 6000, planItem: 400, files: 6000, fileCount: 80, errors: 4000, error: 300, errorCount: 10 }
  const out: string[] = []
  const counts: Counts = { messages: 0, pins: 0, files: 0, plan: false, failures: 0 }
  const section = (title: string, items: string[], budget: number) => {
    const kept: string[] = []
    let used = 0
    for (const it of items) {
      if (used + it.length > budget && kept.length) break
      kept.push(it)
      used += it.length + 1
    }
    if (kept.length) out.push(title, ...kept)
    return kept.length
  }
  counts.pins = section('Pinned (memory_pin):', pins.map((p) => `- ${p.kind}${p.teammate ? ' (pinned in a teammate\'s turn, not the owner\'s word)' : ''}: ${p.text}${p.why ? ` (why: ${p.why})` : ''}`), B.pins)
  if (o.owner && acc.owner.length) {
    // Newest first within the budget; the first message (usually the brief, where constraints are) is kept clipped.
    const [first, ...rest] = acc.owner
    const quote = (m: { n: number; text: string }, max: number) => `- #${m.n}: "${clip(m.text, max)}"`
    const firstLine = quote(first!, B.first)
    const items = rest.reverse().map((m) => quote(m, B.each))
    const kept: string[] = []
    let used = firstLine.length
    for (const it of items) {
      if (used + it.length > B.owner) break
      kept.push(it)
      used += it.length + 1
    }
    out.push("The owner's own messages in this session, newest first, verbatim (long ones clipped; the first is the session's opening):", ...kept, firstLine)
    counts.messages = kept.length + 1
  }
  const plan = planOf(acc)
  if (plan.length) {
    const mark = (s: string) => (s === 'completed' ? '[done]' : s === 'in_progress' ? '[doing]' : '[ ]')
    counts.plan = section('Plan (latest to-do list):', plan.map((t) => `- ${mark(t.status)} ${clip(oneLine(t.content), B.planItem)}`), B.plan) > 0
  }
  const files = Object.entries(acc.files).sort((a, b) => b[1].last - a[1].last).slice(0, B.fileCount).map(([p, f]) =>
    `${p} (${[f.edited && `edited ${f.edited}`, f.written && `written ${f.written}`, f.read && `read ${f.read}`].filter(Boolean).join(', ')})`)
  if (files.length) {
    const kept: string[] = []
    let used = 0
    for (const f of files) { if (used + f.length > B.files) break; kept.push(f); used += f.length + 2 }
    out.push(`Files touched, latest first: ${kept.join('; ')}`)
    counts.files = kept.length
  }
  counts.failures = section('Recent failures (dead ends; don\'t repeat them blindly):', acc.errors.slice(-B.errorCount).reverse().map((e) => `- #${e.n} ${e.what}: ${clip(e.error, B.error)}`), B.errors)
  const summary = o.summary ?? acc.summary
  if (!o.compact && o.owner && summary) out.push('Latest compaction summary:', clip(summary, 6000))
  if (!out.length) out.push('Nothing recorded yet.')
  return { text: out.join('\n'), counts }
}

/** The ledger injected after a compaction, as a reminder for the model (the web doesn't show reminders). */
/** `wrap` false: Claude Code puts a hook's context in a reminder of its own. */
export const reminder = (body: string, wrap = true) => {
  const text = `DevDash restored this session's working state after its context was compacted, rebuilt from the full transcript (#N: a transcript line, for transcript_expand). This is what session_state_get would give now, shorter: call it only if you need more; transcript_search finds exact earlier turns.\n${body}`
  return wrap ? `<system-reminder>${text}\n</system-reminder>` : text
}
export const chipText = (c: Counts) => `Memory restored: ${[
  c.messages && `${c.messages} of your messages`, c.pins && `${c.pins} pin${c.pins === 1 ? '' : 's'}`, c.files && `${c.files} file${c.files === 1 ? '' : 's'}`, c.plan && 'plan',
  c.failures && `${c.failures} dead end${c.failures === 1 ? '' : 's'}`,
].filter(Boolean).join(', ') || 'nothing to restore yet'}`

// ---------------------------------------------------------------------------------------------------------------------
// Reading transcripts: only the bytes appended since the last read (the files carry base64 images and API blobs).

/**
 * The complete lines of a file from byte `from` on, with their numbers and where each ends. One splitter for the ledger,
 * search and expand, on "\n" only (readline also splits on U+2028, which JSON leaves raw: the #N would drift). A last
 * line with no newline yet is being written: it waits for the next read.
 */
async function* split(file: string, from = 0, n = 0): AsyncGenerator<{ n: number; raw: string; end: number }> {
  let fh
  try { fh = await open(file, 'r') } catch { return }
  try {
    const size = (await fh.stat()).size
    let at = from
    let rest = Buffer.alloc(0)
    const chunk = Buffer.alloc(1 << 20)
    while (at + rest.length < size) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, at + rest.length)
      if (!bytesRead) break
      rest = Buffer.concat([rest, chunk.subarray(0, bytesRead)])
      let nl
      while ((nl = rest.indexOf(10)) >= 0) {
        const raw = rest.subarray(0, nl).toString('utf8')
        rest = rest.subarray(nl + 1)
        at += nl + 1
        yield { n: ++n, raw, end: at }
      }
    }
  } finally {
    await fh.close()
  }
}
// A hard reboot leaves NULs glued to the front of the next line (harness.ts readTranscript).
const parse = (raw: string): Line | null => { try { return raw ? JSON.parse(raw.replace(/^\0+/, '')) as Line : null } catch { return null } }

type Tail = { offset: number; n: number; acc: Acc; job: Promise<unknown> }
const tails = new Map<string, Tail>()
/** The ledger of one transcript file, brought up to date by reading what was appended since last time. */
export async function ledgerOf(file: string, others: Set<string> = new Set()): Promise<Acc> {
  const t = tails.get(file) ?? { offset: 0, n: 0, acc: emptyAcc(), job: Promise.resolve() }
  tails.set(file, t)
  const next = t.job.catch(() => {}).then(async () => {
    try {
      if ((await stat(file)).size < t.offset) Object.assign(t, { offset: 0, n: 0, acc: emptyAcc() }) // rewritten: start again
    } catch { return }
    for await (const { n, raw, end } of split(file, t.offset, t.n)) {
      const line = parse(raw)
      if (line) fold(t.acc, line, n, others)
      t.offset = end
      t.n = n
    }
  })
  t.job = next
  await next
  return t.acc
}

/** Every line of a transcript with its number (search and expand read on demand). */
async function* lines(file: string): AsyncGenerator<{ n: number; line: Line | null }> {
  for await (const { n, raw } of split(file)) yield { n, line: parse(raw) }
}

/** A line as searchable text: who said it and what (tool inputs and results included, images and blobs left out). */
export function lineText(line: Line | null): { who: string; text: string } | null {
  if (!line || line.isSidechain || line.parent_tool_use_id) return null
  if (line.type === 'system' && line.subtype === 'compact_boundary') return { who: 'note', text: 'Conversation compacted' }
  const queued = line.type === 'attachment' && line.attachment?.type === 'queued_command'
  if (line.type !== 'user' && line.type !== 'assistant' && !queued) return null
  const content = queued ? line.attachment.prompt : line.message?.content
  if (typeof content === 'string') return { who: line.isCompactSummary ? 'summary' : 'user', text: strip(content) }
  if (!Array.isArray(content)) return null
  const parts = (content as Block[]).map((b) => {
    if (b.type === 'text') return strip(b.text ?? '')
    if (b.type === 'tool_use') return `[${b.name}] ${clip(JSON.stringify(b.input ?? {}), 2000)}`
    if (b.type === 'tool_result') return `[result${b.is_error ? ', error' : ''}] ${clip(typeof b.content === 'string' ? b.content : textOf(b.content), 4000)}`
    return ''
  }).filter(Boolean)
  if (!parts.length) return null
  const tool = (content as Block[]).some((b) => b.type === 'tool_result')
  return { who: line.type === 'assistant' ? 'assistant' : tool ? 'tool' : line.isCompactSummary ? 'summary' : 'user', text: parts.join('\n') }
}

/** A /regex/flags query, or null for plain text (matched case-insensitively). */
function regexOf(q: string): RegExp | null {
  const m = /^\/(.+)\/([gimsuy]*)$/s.exec(q)
  if (!m) return null
  try { return new RegExp(m[1]!, m[2]!.replace('g', '')) } catch { throw new Error(`Not a valid regular expression: ${q}`) }
}

/**
 * Lines of the transcript that match, newest last, with a snippet around the match. A regex runs inside a time limit (a
 * model-written pattern can backtrack for minutes, which would stall every session of this member).
 */
export async function search(file: string, query: string, limit = 20): Promise<string> {
  const q = query.trim()
  if (!q || q.length > 300) throw new Error('Give a query of 1 to 300 characters: plain text, or /regex/.')
  const re = regexOf(q)
  const deadline = Date.now() + 500 // the member's whole agent waits meanwhile
  const hits: string[] = []
  let total = 0
  let batch: { n: number; who: string; text: string }[] = []
  const flush = () => {
    if (!batch.length) return
    let found: number[]
    if (re) {
      const left = deadline - Date.now()
      if (left <= 0) throw new Error('That regular expression took too long. Try plain text or a simpler pattern.')
      try {
        found = vm.runInNewContext('texts.map((t, i) => (re.test(t) ? i : -1)).filter((i) => i >= 0)', { texts: batch.map((b) => b.text), re }, { timeout: left }) as number[]
      } catch {
        throw new Error('That regular expression took too long. Try plain text or a simpler pattern.')
      }
    } else found = batch.flatMap((b, i) => (b.text.toLowerCase().includes(q.toLowerCase()) ? [i] : []))
    for (const i of found) {
      const b = batch[i]!
      total++
      const at = re ? Math.max(0, b.text.search(re)) : b.text.toLowerCase().indexOf(q.toLowerCase())
      const from = Math.max(0, at - 80)
      hits.push(`#${b.n} ${b.who}: ${from ? '…' : ''}${oneLine(b.text.slice(from, at + 160))}${at + 160 < b.text.length ? '…' : ''}`)
      if (hits.length > limit) hits.shift() // the newest matches are kept
    }
    batch = []
  }
  for await (const { n, line } of lines(file)) {
    const t = lineText(line)
    if (t?.text) batch.push({ n, ...t })
    if (batch.length >= 200) flush()
  }
  flush()
  if (!total) return 'No matches in this session\'s transcript.'
  return `${total} matching line${total === 1 ? '' : 's'}${total > hits.length ? `, the newest ${hits.length} shown` : ''} (transcript_expand reads one in full):\n${hits.join('\n')}`
}

/** Lines `from` to `to` (inclusive, at most 40), verbatim but clipped. */
export async function expand(file: string, from: number, to: number = from): Promise<string> {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) throw new Error('Give line numbers: from (and to, not before from), as in #123.')
  const last = Math.min(to, from + 39)
  const out: string[] = []
  let used = 0
  for await (const { n, line } of lines(file)) {
    if (n < from) continue
    if (n > last) break
    const t = lineText(line)
    if (!t?.text) continue
    const item = `#${n} ${t.who}:\n${clip(t.text, 3000)}`
    if (used + item.length > 16_000) { out.push(`(stopped before #${n}: that's enough for one call)`); break }
    out.push(item)
    used += item.length
  }
  return out.length ? `${out.join('\n\n')}${to > last ? `\n\n(only up to #${last}; ask again from #${last + 1})` : ''}` : `Nothing to show in #${from}–#${last}.`
}

// ---------------------------------------------------------------------------------------------------------------------
// Per-session state, kept next to DevDash's own transcripts: compactions seen and restored, pins, the latest compaction
// summary, which messages weren't the owner's, and the restore chips of Claude sessions (whose transcript isn't ours).

export type State = {
  /** Compactions seen, and how many of them a restore was delivered for: one is pending while seen > restored. */
  seen: number; restored: number
  pins: Pin[]
  summary?: string
  /** Ids of messages in this session that someone other than the owner sent. */
  others: string[]
  chips: { at: string; counts: Counts }[]
}
const DIR = () => join(homedir(), '.local', 'share', 'devdash', 'sessions')
const stateFile = (id: string) => join(DIR(), `${id}.memory.json`)
const states = new Map<string, State>()
export function state(id: string): State {
  if (!ID_RE.test(id)) throw new Error('invalid session id')
  let s = states.get(id)
  if (!s) {
    try { s = JSON.parse(readFileSync(stateFile(id), 'utf8')) as State } catch { s = { seen: 0, restored: 0, pins: [], others: [], chips: [] } }
    s.pins ??= []; s.others ??= []; s.chips ??= []
    states.set(id, s)
  }
  return s
}
function save(id: string) {
  mkdirSync(DIR(), { recursive: true, mode: 0o700 })
  const tmp = `${stateFile(id)}.${process.pid}`
  writeFileSync(tmp, JSON.stringify(states.get(id)), { mode: 0o600 })
  renameSync(tmp, stateFile(id))
}
/** Forgets what's cached in memory (tests). */
export const reset = () => { states.clear(); tails.clear() }

export const pending = (id: string) => { const s = state(id); return s.seen > s.restored }
const log = (id: string, what: string) => console.log(`memory [${id.slice(0, 8)}] ${what}`)

/** A compaction happened (`how`: what said so). Counted once per compaction; the callers dedupe their own signals. */
export function compacted(id: string, how: string) {
  const s = state(id)
  s.seen++
  save(id)
  log(id, `compaction detected (${how}); ${s.seen - s.restored} restore pending`)
}

/**
 * Remembers a message someone else sent (a teammate, full access included), so the ledger never quotes it as the owner's.
 * DevDash's own messages in the owner's name are told by their words (ownerWords); unknown is left to those too.
 */
export function sent(id: string, uuid: string, byOwner: boolean | undefined) {
  if (byOwner !== false) return
  const s = state(id)
  if (s.others.includes(uuid)) return
  s.others.push(uuid)
  if (s.others.length > 2000) s.others.splice(0, s.others.length - 2000)
  save(id)
}

/** The full ledger (session_state_get); `owner` false in a teammate's turn. */
export async function full(id: string, file: string | null, owner: boolean) {
  const s = state(id)
  const acc = file ? await ledgerOf(file, new Set(s.others)) : emptyAcc()
  return render(acc, s.pins, { compact: false, owner, summary: s.summary }).text
}

/**
 * The injected ledger for a pending restore, or null. `n`: what it restores, for delivered(). `except`: the message it
 * goes in front of, already in DevDash's transcript: not quoted twice.
 */
export async function restore(id: string, file: string | null, owner: boolean, wrap = true, except?: string) {
  const s = state(id)
  if (s.seen <= s.restored) return null
  const acc = file ? await ledgerOf(file, new Set(s.others)) : emptyAcc()
  const r = render(except ? { ...acc, owner: acc.owner.filter((m) => m.uuid !== except) } : acc, s.pins, { compact: true, owner })
  return { text: reminder(r.text, wrap), counts: r.counts, n: s.seen }
}

/** A restore reached the agent; `chip`: kept for history (Claude's transcript isn't DevDash's to write). */
export function delivered(id: string, n: number, counts: Counts, how: string, chip = false) {
  const s = state(id)
  s.restored = Math.max(s.restored, n)
  if (chip) {
    s.chips.push({ at: new Date().toISOString(), counts })
    if (s.chips.length > 20) s.chips.shift()
  }
  save(id)
  log(id, `restored (${how}): ${counts.messages} owner messages, ${counts.pins} pins, ${counts.files} files, plan ${counts.plan ? 'yes' : 'no'}, ${counts.failures} failures`)
}
/** Logged only: a teammate's turn got the ledger without the owner's messages; the full one waits for the owner. */
export const partial = (id: string, counts: Counts) => log(id, `partial restore in a teammate's turn (${counts.files} files, ${counts.pins} pins); the owner's next message gets the rest`)

export const KINDS = ['constraint', 'decision', 'dead_end', 'fact', 'plan'] as const
/** memory_pin: validated here, at the boundary the model's input crosses. */
export function pin(id: string, args: Record<string, unknown>, teammate: boolean) {
  const kind = String(args.kind ?? '')
  if (!(KINDS as readonly string[]).includes(kind)) throw new Error(`kind is one of ${KINDS.join(', ')}.`)
  const text = typeof args.text === 'string' ? oneLine(args.text) : ''
  const why = typeof args.why === 'string' ? oneLine(args.why) : ''
  if (!text) throw new Error('Give the text to pin.')
  if (text.length > 500 || why.length > 300) throw new Error('Keep it short: text under 500 characters, why under 300.')
  const s = state(id)
  s.pins = s.pins.filter((p) => !(p.kind === kind && p.text === text))
  s.pins.push({ kind, text, ...(why ? { why } : {}), at: new Date().toISOString(), ...(teammate ? { teammate: true as const } : {}) })
  // 40 at most: the oldest that isn't a constraint goes first.
  if (s.pins.length > 40) s.pins.splice(Math.max(0, s.pins.findIndex((p) => p.kind !== 'constraint')), 1)
  save(id)
  return `Pinned (${kind}). It comes back after a compaction, and in session_state_get.`
}

/** Remembers the latest compaction summary Claude Code wrote (its PostCompact hook): free, and gone from context next time. */
export function summary(id: string, text: unknown) {
  if (typeof text !== 'string' || !text.trim()) return
  state(id).summary = clip(text.trim(), 8000)
  save(id)
}

/** Where a session's transcript is and whose turn it is, for the MCP tools (claude.ts / harness.ts memoryTarget). */
export type Target = { file: string | null; teammate: boolean }
export const LOCAL_TOOLS = new Set(['mcp.memory_pin', 'mcp.session_state_get', 'mcp.transcript_search', 'mcp.transcript_expand'])
/** One of the memory MCP tools, answered here in the member's agent: only for the session calling it (its own id). */
export async function tool(method: string, sessionId: unknown, args: Record<string, unknown>, target: (id: string) => Target | null) {
  if (typeof sessionId !== 'string' || !ID_RE.test(sessionId)) throw new Error('This works only inside a DevDash session.')
  const t = target(sessionId)
  if (!t) throw new Error('This session is not running on this server.')
  if (method === 'mcp.memory_pin') return pin(sessionId, args, t.teammate)
  if (method === 'mcp.session_state_get') return full(sessionId, t.file, !t.teammate)
  // The transcript holds the owner's own words: not for a teammate's turn (session_state_get leaves them out too).
  if (t.teammate) throw new Error("Not in a teammate's turn: the transcript holds the owner's own conversation. session_state_get has the shared state.")
  if (!t.file) throw new Error('This session has no transcript yet.')
  if (method === 'mcp.transcript_search') return search(t.file, String(args.query ?? ''))
  return expand(t.file, Number(args.from), args.to === undefined ? undefined : Number(args.to))
}

/**
 * Whether a context report shows a compaction: the context fell by more than 35% from a meaningful level. The fallback
 * for agents that don't say they compacted (Antigravity), and a backstop for the others. Pure, tested.
 */
export const tokenDrop = (prev: number | null | undefined, used: number) => typeof prev === 'number' && prev >= 20_000 && used < prev * 0.65
