// Compacks (github.com/abdvlrqhman/compacks, by Acme): DevDash's memory layer on every agent. One binary for the whole
// server (deploy/compacks-update.sh), run here as the member, with their own state in ~/.compacks: packs, checkpoints,
// project pins (shared by a repository's worktrees) and session pins. No model call, no service, no self-update.
// Two entry points only, both upstream's: `compacks hook` (what to hand back after a compaction, at a session's start,
// to a subagent; and keeping a session's pack warm) and `compacks mcp` (the six tools); and its archive, where the
// memory before Compacks went (archive()). What DevDash adds around them:
// - the gate: the member's memory choice, and never the owner's memory in a teammate's turn (tool()),
// - which transcript and folder each call is about (no guessing the newest file in a shared folder),
// - who said what: the messages DevDash knows someone else sent go to every Compacks process (notOwnerEnv()) and into
//   the session's `.not-owner` file, so a full-access teammate's words are never the owner's rules, in any session,
// - which sessions are the project's: its worktree root and main checkout (projectDirs()), worktrees removed since too.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import * as ledger from './ledger.ts'
import { allowed, briefOn, devdashOn, type MemorySettings } from './memory-mode.ts'
import * as recall from './recall.ts'
import { redact } from './redact.ts'

export const bin = () => process.env.COMPACKS_BIN || '/opt/devdash/compacks/current/bin/compacks'
export const home = () => process.env.COMPACKS_HOME || join(homedir(), '.compacks')
/** The version DevDash is built and tested against (deploy/compacks-update.sh installs it). */
export const VERSION = '0.2.1'
let checked: { path: string; ok: boolean } | null = null
/**
 * The binary is there and at least VERSION: an older one has no archive (where the memory before Compacks went), or
 * (0.2.0) crowds it out of search across sessions and writes the member's files readable by others; before 0.1.4 it
 * reads a full-access teammate's queued or merged message as the owner's rule. DevDash runs without it instead. Asked
 * once per install.
 */
export function installed() {
  let path: string
  try { path = realpathSync(bin()) } catch { return false }
  if (checked?.path === path) return checked.ok
  let v: string | null = null
  try { v = /\d+\.\d+\.\d+/.exec(execFileSync(path, ['--version'], { env: env(), timeout: 5000, encoding: 'utf8' }))?.[0] ?? null } catch { /* broken: off until it's installed again */ }
  checked = { path, ok: !!v && v.localeCompare(VERSION, undefined, { numeric: true }) >= 0 }
  if (!checked.ok) console.error(`compacks: ${path} is ${v ?? 'of no known version'}; DevDash needs ${VERSION} or newer, and runs without it`)
  return checked.ok
}

/**
 * Every Compacks process: the member's own state; no self-update (the install is root's) and no model, ever; each
 * session's list of teammates' messages where DevDash writes it (ledger.othersFile).
 */
export function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, COMPACKS_HOME: home(), COMPACKS_NO_UPDATE: '1', COMPACKS_NOT_OWNER_DIR: ledger.DIR(), ...extra }
  for (const k of ['COMPACKS_LLM', 'COMPACKS_DISTILL_ON_COMPACT', 'DEVDASH_SESSION_ID']) delete e[k]
  for (const k of ['COMPACKS_TRANSCRIPT', 'COMPACKS_NOT_OWNER', 'COMPACKS_PROJECT_DIRS']) if (!extra[k]) delete e[k]
  return e
}

/**
 * COMPACKS_PROJECT_DIRS for a folder in a DevDash project: its worktree root and main checkout, so `search --all` finds
 * the sessions of worktrees removed since (git no longer lists them). Pure, tested.
 */
export function projectDirs(cwd: string | undefined, root = process.env.DEVDASH_PROJECTS_ROOT || '/srv/devdash'): Record<string, string> {
  const slug = cwd && new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(?:projects|worktrees)/([a-z0-9][a-z0-9-]*)(?:/|$)`).exec(cwd)?.[1]
  return slug ? { COMPACKS_PROJECT_DIRS: [join(root, 'worktrees', slug), join(root, 'projects', slug)].join(delimiter) } : {}
}

/** Runs the binary: its stdout, or an error with what it said. `cwd` that's gone: home (project pins then miss, nothing worse). */
export function run(args: string[], o: { cwd?: string; input?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const cwd = o.cwd && existsSync(o.cwd) ? o.cwd : homedir()
    const child = spawn(bin(), args, { cwd, env: env({ ...projectDirs(o.cwd), ...o.env }), stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', err = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), o.timeoutMs ?? 60_000)
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d })
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d })
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Compacks is not available here (${e.message}).`)) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolve(out)
      else reject(new Error(signal ? 'Compacks took too long.' : (err.replace(/\x1b\[[0-9;]*m/g, '').trim() || `compacks exited with ${code}`).slice(0, 500)))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(o.input ?? '')
  })
}

/** The installed version, e.g. "0.2.1", or null. */
export const version = () => run(['--version'], { timeoutMs: 5000 }).then((v) => /\d+\.\d+\.\d+/.exec(v)?.[0] ?? null, () => null)

const hooksLog = () => join(home(), 'hooks.log')
/** `compacks hook` says nothing when it fails (it never blocks a harness): its log's new lines, in the agent's log. */
function logSince(size: number, id: string) {
  try {
    const all = readFileSync(hooksLog(), 'utf8')
    const fresh = all.slice(size).trim()
    if (fresh) console.error(`compacks [${id.slice(0, 8)}] hook: ${fresh.split('\n').slice(-3).join(' | ').slice(0, 500)}`)
  } catch { /* no log: nothing went wrong */ }
}
const logSize = () => { try { return readFileSync(hooksLog()).length } catch { return 0 } }

export type HookTarget = { id: string; cwd: string; file: string | null }
/**
 * One of Compacks' lifecycle hooks, as Claude Code would call it: its additionalContext, or null. A hook about the
 * session's transcript needs that transcript: without it Compacks would guess the newest one in the folder, which on a
 * shared server may be another session's.
 */
export async function hook(event: 'SessionStart' | 'Stop' | 'SubagentStart', t: HookTarget, extra: Record<string, unknown> = {}): Promise<string | null> {
  const needsFile = !(event === 'SessionStart' && extra.source === 'startup')
  if (needsFile && !(t.file && existsSync(t.file))) return null
  const before = logSize()
  const out = await run(['hook'], { cwd: t.cwd, env: notOwnerEnv(t.id), input: JSON.stringify({ hook_event_name: event, session_id: t.id, transcript_path: t.file ?? '', cwd: t.cwd, ...extra }) })
  logSince(before, t.id)
  if (!out.trim()) return null
  const text = (JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: unknown } }).hookSpecificOutput?.additionalContext
  return typeof text === 'string' && text.trim() ? text : null
}

/** One call to Compacks' own MCP server, for one session's transcript and folder. Its answer's text; its error thrown. */
export async function mcp(name: string, args: Record<string, unknown>, t: { id: string; file: string | null; cwd: string }): Promise<string> {
  const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }
  const out = await run(['mcp'], { cwd: t.cwd, input: `${JSON.stringify(msg)}\n`, env: { ...notOwnerEnv(t.id), ...(t.file ? { COMPACKS_TRANSCRIPT: t.file } : {}) } })
  const r = JSON.parse(out.split('\n').find((l) => l.trim()) ?? '{}') as { result?: { content?: { text?: string }[]; isError?: boolean }; error?: { message?: string } }
  const text = r.result?.content?.map((c) => c.text ?? '').join('\n') ?? r.error?.message ?? 'Compacks gave no answer.'
  if (r.error || r.result?.isError) throw new Error(text)
  return text
}

// ---------------------------------------------------------------------------------------------------------------------
// Who said what. Compacks reads DevDash's teammate note itself, but a full-access teammate's message carries none: every
// Compacks process gets the session's messages someone other than the owner sent (ledger.sent, and the server's record
// of earlier ones) as COMPACKS_NOT_OWNER, and Compacks reads each other session's from its `.not-owner` file. Compacks
// reads those messages as a teammate's (a queued or merged one too, by the id DevDash sent it with): searchable, never
// rules. DevDash's, Hamasa's and autopilot's own messages stay the owner's: they relay the owner's rules.

/** COMPACKS_NOT_OWNER for one session: inline when short, else `@file` (its `.not-owner` file, written on each id). */
export function notOwnerEnv(id: string): Record<string, string> {
  const ids = ledger.state(id).others
  if (!ids.length) return {}
  return { COMPACKS_NOT_OWNER: ids.length <= 40 ? ids.join(',') : `@${ledger.othersFile(id)}` }
}

/** Rendered pack text without the sections left empty (a heading followed by nothing). Pure, tested. */
export function dropEmpty(text: string): string {
  const out = text.split('\n')
  const ends = (l: string | undefined) => l === undefined || l.startsWith('## ') || l.startsWith('</compact-pack>') || l.startsWith('_')
  return out.filter((l, i) => {
    if (!l.startsWith('## ')) return true
    let j = i + 1
    while (out[j] === '') j++
    return !ends(out[j])
  }).join('\n')
}

// ---------------------------------------------------------------------------------------------------------------------
// What a restore says it brought back: the pack's sections, counted, for the chip under the compaction note.

export type Counts = Record<string, number>
const SHORT: Record<string, string> = {
  'Rules the user set': 'rules', Goal: 'goal', Decisions: 'decisions', 'Dead ends': 'dead ends', 'Delegated work': 'delegated tasks',
  Plan: 'plan steps', Files: 'files', 'Open errors': 'open errors', 'Recent commands': 'commands', 'Exact identifiers': 'identifiers',
  'Latest from the user': 'of your messages', Notes: 'notes',
}
/** Items per section of a rendered pack. Pure, tested. */
export function countsOf(text: string): Counts {
  const c: Counts = {}
  let at: string | null = null
  let inQuote = false
  for (const l of text.split('\n')) {
    const h = /^## (.+?)(?: \(.*\))?$/.exec(l)
    if (h) { at = SHORT[h[1]!] ?? null; inQuote = false; continue }
    if (!at) continue
    const item = (l.startsWith('- ') && !l.startsWith('- … ')) || (l.startsWith('>') && !inQuote)
    if (item) c[at] = (c[at] ?? 0) + 1
    inQuote = l.startsWith('>') && !/‹[\d,]+›\s*$/.test(l)
  }
  return c
}
/** The chip's words. A chip from before Compacks (its counts: messages, pins, files, plan, failures) keeps its own. */
export const chipText = (c: Counts | Record<string, number | boolean>) => {
  const before = 'failures' in c
  const label: Record<string, string> = before ? { messages: 'of your messages', pins: 'pins', failures: 'dead ends' } : {}
  const parts = Object.entries(c).filter(([, n]) => n).map(([k, n]) => (n === true || k === 'goal' ? (k === 'goal' ? 'the goal' : k) : `${n} ${label[k] ?? k}`))
  return `${before ? 'Memory' : 'Compacks'} restored: ${parts.join(', ') || 'nothing to restore yet'}`
}

// ---------------------------------------------------------------------------------------------------------------------
// The moments DevDash hands memory back.

export type Restore = { text: string; counts: Counts; n: number }
/**
 * After a compaction (the session's restore owed, ledger.pending): what its fresh summary left out (Claude Code: the
 * summary is in the transcript; other agents' aren't readable, so the whole pack, in Compacks' default 3000 tokens).
 * Only for the owner's turn: a teammate's turn gets none of it, and the restore stays owed for the owner's next message.
 */
export async function restore(id: string, t: HookTarget, wrap = true): Promise<Restore | null> {
  const s = ledger.state(id)
  if (s.seen <= s.restored || !installed()) return null
  const text = await hook('SessionStart', t, { source: 'compact' })
  if (!text) return null
  return { text: wrap ? `<system-reminder>${text.trim()}\n</system-reminder>` : text, counts: countsOf(text), n: s.seen }
}

/**
 * A new session's first message, if the owner wrote it and it isn't a command: the project's pins and what the last
 * session here left open (Compacks' session-start memory), about 1,500 tokens at most. The last session's goal stays
 * out: it may be words someone else wrote there.
 */
export async function brief(o: { id: string; fresh: boolean; owner: boolean; command: boolean; content: unknown; mem: MemorySettings; cwd: string }) {
  if (!o.fresh || !o.owner || o.command || !briefOn(o.mem) || !installed() || !ledger.ownerWords(o.content) || !ledger.firstMessage(o.id)) return null
  try {
    const text = await hook('SessionStart', { id: o.id, cwd: o.cwd, file: null }, { source: 'startup' })
    if (!text) return null
    // Nor a pin a teammate's turn made in that session (it rides along with its decisions and dead ends).
    const noGoal = dropEmpty(text.replace(/\n## Goal\n(?:>[^\n]*\n)+/, '\n').split('\n').filter((l) => !l.includes(TEAMMATE_PIN)).join('\n'))
    return /\n## /.test(noGoal) ? `<system-reminder>${noGoal.trim()}\n</system-reminder>` : null
  } catch (err) {
    console.error(`compacks [${o.id.slice(0, 8)}] brief:`, (err as Error).message)
    return null
  }
}

/** A subagent starts in the owner's turn: the parent's rules, decisions and dead ends (Claude Code's SubagentStart). */
export async function handoff(t: HookTarget, h: Record<string, unknown>) {
  return hook('SubagentStart', t, { agent_type: h.agent_type ?? '', description: h.description ?? '', prompt: h.prompt ?? '' })
}

const warmAt = new Map<string, number>()
let warming: Promise<unknown> = Promise.resolve()
export const WARM_EVERY_MS = 10 * 60_000
/**
 * After a turn: the session's pack saved (where the next session's brief finds what this one left open), at most every
 * ten minutes per session and one session at a time: it reads the whole transcript (up to ~1 s and ~200 MB on the
 * biggest), and a member runs many sessions.
 */
export function afterTurn(t: HookTarget, mem: MemorySettings) {
  if (!devdashOn(mem)) return
  if (!installed() || Date.now() - (warmAt.get(t.id) ?? 0) < WARM_EVERY_MS) return
  warmAt.set(t.id, Date.now())
  warming = warming.then(() => hook('Stop', t)).catch((err: Error) => console.error(`compacks [${t.id.slice(0, 8)}] save:`, err.message))
}

// ---------------------------------------------------------------------------------------------------------------------
// The tools. Listed by the DevDash MCP server (packages/claude-plugin/mcp/devdash.mjs) as the member chose, answered here
// for the calling session. The tools of the memory before Compacks still answer, as the Compacks tool they became.

export const TOOLS = ['compacks_pack', 'compacks_search', 'compacks_expand', 'compacks_pin', 'compacks_handoff', 'compacks_verify'] as const
const ALIAS: Record<string, string> = {
  memory_pin: 'compacks_pin', session_state_get: 'compacks_pack', transcript_search: 'compacks_search', transcript_expand: 'compacks_expand',
  // An entry of the memory before Compacks is in the archive now, as devdash:<its #id>.
  memory_search: 'compacks_search', memory_get: 'compacks_expand', memory_timeline: 'compacks_expand',
}
export const toolName = (name: string) => ALIAS[name] ?? name
export const LEGACY_TOOLS = Object.keys(ALIAS)
/** claude-mem's recall on the other agents asks this before each call (claude-mem-recall.mjs). */
export const CLAUDE_MEM_CHECK = 'mcp.claude_mem_recall'
export const LOCAL_TOOLS = new Set([...TOOLS, ...LEGACY_TOOLS].map((t) => `mcp.${t}`).concat(CLAUDE_MEM_CHECK))

/** Where a session's transcript is, its folder, whose turn it is and the memory its member chose (claude.ts / harness.ts). */
export type Target = { file: string | null; cwd: string; teammate: boolean; memory: MemorySettings }

const PIN_KINDS = ['constraint', 'decision', 'dead_end', 'note', 'task', 'id']
const TEAMMATE_PIN = "pinned in a teammate's turn, not the owner's word"
/** The memory before Compacks named two kinds otherwise. */
const KIND: Record<string, string> = { fact: 'note', plan: 'task' }
const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim()

/** compacks_pin's arguments, checked at the boundary the model's input crosses (Compacks redacts what it keeps). Pure. */
export function pinArgs(args: Record<string, unknown>, teammate: boolean) {
  const kind = KIND[String(args.kind)] ?? String(args.kind ?? '')
  if (!PIN_KINDS.includes(kind)) throw new Error(`kind is one of ${PIN_KINDS.join(', ')}.`)
  const text = typeof args.text === 'string' ? oneLine(args.text) : ''
  let why = typeof args.why === 'string' ? oneLine(args.why) : ''
  if (!text) throw new Error('Give the text to pin.')
  if (text.length > 500 || why.length > 300) throw new Error('Keep it short: text under 500 characters, why under 300.')
  let replaces = typeof args.replaces === 'string' || typeof args.replaces === 'number' ? String(args.replaces).trim() : ''
  if (args.replaces !== undefined && args.replaces !== '' && !replaces) throw new Error('replaces: the id or exact text of an earlier pin.')
  if (teammate && replaces) throw new Error("Not in a teammate's turn: replacing a pin changes the owner's own memory. Pin it without replaces.")
  // A teammate's turn: this session only, and never as the owner's word.
  if (teammate) why = `${TEAMMATE_PIN}${why ? `: ${why}` : ''}`
  // The pin it names is kept redacted: so is the text that finds it.
  if (replaces) replaces = redact(replaces)
  return { kind, text, ...(why ? { why } : {}), scope: teammate ? 'session' : args.scope === 'session' ? 'session' : 'project', ...(replaces ? { replaces } : {}) }
}

/**
 * One memory tool call, for the session calling it (its own id). The member's choice holds: a tool their memory setting
 * leaves out is refused, even if an agent calls it anyway. In a teammate's turn only a pin, kept to this session.
 */
export async function tool(method: string, sessionId: unknown, args: Record<string, unknown>, target: (id: string) => Target | null) {
  if (typeof sessionId !== 'string' || !ledger.ID_RE.test(sessionId)) throw new Error('This works only inside a DevDash session.')
  const t = target(sessionId)
  if (!t) throw new Error('This session is not running on this server.')
  // claude-mem holds the owner's own memory, across projects: each of its calls asks here first.
  if (method === CLAUDE_MEM_CHECK) {
    if (t.teammate) throw new Error("Not in a teammate's turn: claude-mem holds the owner's own memory.")
    return 'ok'
  }
  const asked = method.replace(/^mcp\./, '')
  const name = toolName(asked)
  if (!allowed(t.memory, asked)) throw new Error(`${asked} is off: the owner's memory setting (Agent setup → Memory) leaves it out of their sessions.`)
  // An archive entry (compacks_expand by id) is memory across sessions too.
  if ((args.all === true || (name === 'compacks_expand' && args.id !== undefined)) && !devdashOn(t.memory)) throw new Error("Searching every earlier session is off: the owner's memory setting keeps Compacks to this session's own state.")
  if (name === 'compacks_pin') {
    // Without its transcript Compacks can't name the session, and would keep the pin for the whole project.
    if (t.teammate && !(t.file && existsSync(t.file))) throw new Error('This session has no transcript yet, so a pin from a teammate\'s turn has nowhere of its own to go.')
    return mcp('compacks_pin', pinArgs(args, t.teammate), { ...t, id: sessionId })
  }
  // Everything else reads the owner's own words: their transcripts, rules, pins and earlier sessions.
  if (t.teammate) throw new Error(`Not in a teammate's turn: ${asked} reads the owner's own conversations and memory.`)
  // What memory_search listed by #id (memory_timeline's neighbours are gone: the entry itself), from the archive.
  if (asked === 'memory_get' || asked === 'memory_timeline') {
    const ids = [...new Set((asked === 'memory_get' && Array.isArray(args.ids) ? args.ids : [args.ids ?? args.id]).map((n) => String(n).replace(/^#|^devdash:/, '')))]
      .filter((n) => /^\d+$/.test(n)).slice(0, 20)
    if (!ids.length) throw new Error('Give the id of an entry.')
    const one = (id: string) => mcp('compacks_expand', { id: `devdash:${id}` }, { ...t, id: sessionId }).catch((err: Error) => err.message)
    const out: string[] = []
    for (const id of ids) out.push(await one(id))
    return out.join('\n\n')
  }
  const a: Record<string, unknown> =
    asked === 'session_state_get' ? {}
      : asked === 'transcript_search' ? { query: args.query }
        : asked === 'transcript_expand' ? { n: Number(args.from), around: args.to === undefined ? 0 : Math.min(20, Math.max(0, Number(args.to) - Number(args.from))) }
          : asked === 'memory_search' ? { query: args.query, all: true, ...(args.limit ? { limit: args.limit } : {}) }
            : args
  // Across every session it can take long on a big history: Compacks answers with what it found within the budget, well
  // inside the 60 s a call may run.
  if (name === 'compacks_search' && a.all === true) a.max_ms = Math.min(Number(a.max_ms) || 20_000, 30_000)
  // Every session of the project and its archive (search --all), or an archive entry: no transcript of this session's needed.
  if (!(name === 'compacks_search' && a.all === true) && !(name === 'compacks_expand' && typeof a.id === 'string')) {
    if (!t.file || !existsSync(t.file)) throw new Error('This session has no transcript yet.')
  }
  return mcp(name, a, { ...t, id: sessionId })
}

// ---------------------------------------------------------------------------------------------------------------------
// The memory before Compacks, brought over once per member: the owner's pins from memory.db and from each session's
// ledger (~/.local/share/devdash/sessions/<id>.memory.json). Both stay as they were (rollback reads them again). A pin
// with a folder becomes a project pin there; one without (or from a teammate's turn) a pin of its own session. What
// came over is remembered by key, so running it again adds nothing.

const DEVDASH = () => join(homedir(), '.local', 'share', 'devdash')
export const markerFile = () => join(DEVDASH(), 'compacks-migrated.json')
type Src = { key: string; kind: string; text: string; why: string; cwd: string | null; session: string | null; teammate: boolean }

/** The session's transcript, and the folder it says it ran in (Claude Code's carry it; DevDash's own don't yet). */
function sessionFile(id: string, home = homedir()): { file: string | null; cwd: string | null } {
  const acp = join(DEVDASH(), 'sessions', `${id}.jsonl`)
  if (existsSync(acp)) return { file: acp, cwd: firstCwd(acp) }
  const roots = [join(home, '.claude')]
  try { roots.push(...readdirSync(join(home, '.claude-profiles')).map((p) => join(home, '.claude-profiles', p))) } catch { /* none */ }
  for (const r of roots) {
    let dirs: string[] = []
    try { dirs = readdirSync(join(r, 'projects')) } catch { continue }
    for (const d of dirs) {
      const f = join(r, 'projects', d, `${id}.jsonl`)
      if (existsSync(f)) return { file: f, cwd: firstCwd(f) }
    }
  }
  return { file: null, cwd: null }
}
function firstCwd(file: string): string | null {
  try {
    // Its head only: transcripts run to hundreds of MB, and this runs in every member's agent at start.
    const fd = openSync(file, 'r')
    const buf = Buffer.alloc(200_000)
    const n = readSync(fd, buf, 0, buf.length, 0)
    closeSync(fd)
    const head = buf.subarray(0, n).toString('utf8')
    return /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head)?.[1]?.replace(/\\(.)/g, '$1') ?? null
  } catch { return null }
}

/**
 * Where a pin's project is now: its folder, or for a worktree since removed, its project's main checkout (Compacks
 * files a worktree's pins under the main checkout too).
 */
export function folder(cwd: string | null, root = process.env.DEVDASH_PROJECTS_ROOT || '/srv/devdash'): string | null {
  if (!cwd) return null
  if (existsSync(cwd)) return cwd
  const slug = cwd.startsWith(`${root}/worktrees/`) ? /^([a-z0-9][a-z0-9-]*)\//.exec(cwd.slice(root.length + 11))?.[1] : null
  return slug && existsSync(join(root, 'projects', slug)) ? join(root, 'projects', slug) : null
}

export function sources(): Src[] {
  const out: Src[] = []
  const key = (kind: string, text: string) => createHash('sha1').update(`${kind}\n${text}`).digest('hex')
  // A pin replaced in Account → Memory or from another session can still be in its own session's ledger: it stays gone.
  const replaced = new Set<string>()
  for (const r of recall.rows(true)) {
    // Its text in full is the body's first line (the title is clipped); its reason, the "Why:" line.
    const text = r.body.split('\n')[0] || r.title
    if (r.superseded_by) { replaced.add(`${r.type}\n${oneLine(text)}`); continue }
    const why = /\nWhy: ([^\n]*)/.exec(r.body)?.[1] ?? ''
    out.push({ key: `db:${r.id}`, kind: r.type, text, why, cwd: r.cwd, session: r.session_id, teammate: !!r.teammate })
  }
  let files: string[] = []
  try { files = readdirSync(join(DEVDASH(), 'sessions')).filter((f) => f.endsWith('.memory.json')) } catch { /* none */ }
  for (const f of files) {
    const id = f.slice(0, -'.memory.json'.length)
    if (!ledger.ID_RE.test(id)) continue
    let pins: ledger.OldPin[] = []
    try { pins = (JSON.parse(readFileSync(join(DEVDASH(), 'sessions', f), 'utf8')) as { pins?: ledger.OldPin[] }).pins ?? [] } catch { continue }
    for (const p of pins) {
      if (!replaced.has(`${p.kind}\n${oneLine(p.text)}`)) out.push({ key: `json:${id}:${key(p.kind, p.text)}`, kind: p.kind, text: p.text, why: p.why ?? '', cwd: null, session: id, teammate: !!p.teammate })
    }
  }
  return out
}

/** Brings the earlier pins over (once per pin). Returns what it did; never throws for one bad pin. */
export async function migrate(): Promise<{ project: number; session: number; skipped: number; failed: number }> {
  const r = { project: 0, session: 0, skipped: 0, failed: 0 }
  if (!installed()) return r
  let done: Record<string, string> = {}
  try { done = JSON.parse(readFileSync(markerFile(), 'utf8')) as Record<string, string> } catch { /* first run */ }
  const seen = new Set<string>()
  for (const s of sources()) {
    if (done[s.key]) { r.skipped++; continue }
    const kind = KIND[s.kind] ?? s.kind
    // Scrubbed here too, though Compacks redacts what it keeps: a command line is readable by everyone on the server (ps).
    const text = redact(oneLine(s.text)).slice(0, 500)
    const where = s.session ? sessionFile(s.session) : { file: null, cwd: null }
    const cwd = folder(s.cwd) ?? folder(where.cwd)
    // A plan was the session's own (the brief before Compacks never carried one): it stays with its session.
    const asSession = s.teammate || !cwd || s.kind === 'plan'
    const twin = `${asSession ? s.session : cwd}\n${kind}\n${text}`
    try {
      if (!PIN_KINDS.includes(kind) || !text || (asSession && !where.file)) { r.skipped++; done[s.key] = 'skipped'; continue }
      if (!seen.has(twin)) {
        const why = redact(oneLine(s.teammate ? `${TEAMMATE_PIN}${s.why ? `: ${s.why}` : ''}` : s.why)).slice(0, 300)
        await run(['pin', kind, text, ...(why ? ['--why', why] : []), ...(asSession ? ['--session', '--transcript', where.file!] : [])], { cwd: cwd ?? homedir() })
        if (asSession) r.session++
        else r.project++
      } else r.skipped++
      seen.add(twin)
      done[s.key] = asSession ? 'session' : 'project'
    } catch (err) {
      r.failed++
      console.error(`compacks migrate ${s.key}:`, (err as Error).message)
    }
  }
  mkdirSync(DEVDASH(), { recursive: true, mode: 0o700 })
  writeFileSync(markerFile(), JSON.stringify(done), { mode: 0o600 })
  return r
}

/**
 * The member's Compacks files private: 0600 files in 0700 folders, as Compacks 0.2.1 creates them; files from before
 * keep their modes until Compacks next writes them. Runs while the top folder is open to others (so once, in effect),
 * symlinks left alone. Returns how many it changed.
 */
export function tighten(root = home()): number {
  let n = 0
  const walk = (p: string) => {
    const st = lstatSync(p, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink()) return
    if (st.mode & 0o077) { chmodSync(p, st.isDirectory() ? 0o700 : st.mode & 0o700 | 0o600); n++ }
    if (st.isDirectory()) for (const e of readdirSync(p)) walk(join(p, e))
  }
  const top = lstatSync(root, { throwIfNoEntry: false })
  if (top?.isDirectory() && top.mode & 0o077) walk(root)
  return n
}

// ---------------------------------------------------------------------------------------------------------------------
// Everything else the memory before Compacks kept (turns, commits, session cards, compaction summaries, claude-mem
// imports) goes to Compacks' archive, once per member: searchable with the project's sessions (search --all), read in
// full by id (devdash:<its #id>), never handed back unasked. One import per project folder. The ids that went are
// remembered: a run after a failure sends only the rest, and an entry the member deleted since stays gone. Once all went,
// memory.db is never opened again; it stays as it was (rollback).

export const archivedFile = () => join(DEVDASH(), 'compacks-archived.json')
type Archived = { done: boolean; at: number | null; moved: Record<string, number[]>; files: Record<string, string>; skipped: number; failed: number }
export type ArchiveResult = { moved: number; skipped: number; failed: number; done: boolean; projects: Record<string, number> }
const archived = (): Archived => {
  const empty: Archived = { done: false, at: null, moved: {}, files: {}, skipped: 0, failed: 0 }
  try { return { ...empty, ...(JSON.parse(readFileSync(archivedFile(), 'utf8')) as Partial<Archived>) } } catch { return empty }
}
const archiveResult = (m: Archived): ArchiveResult => ({
  moved: Object.values(m.moved).reduce((n, ids) => n + ids.length, 0), skipped: m.skipped, failed: m.failed, done: m.done,
  projects: Object.fromEntries(Object.entries(m.moved).map(([f, ids]) => [f, ids.length])),
})
/** What came over to the archive so far (Account → Memory), or null before any. */
export const archivedSoFar = () => (existsSync(archivedFile()) ? archiveResult(archived()) : null)

/**
 * Where an entry goes: its folder (a removed worktree's: its project's main checkout), else its project's main
 * checkout, else the member's home (Compacks' project of the home folder, where a session started at home searches).
 */
export function archiveFolder(r: Pick<recall.Row, 'cwd' | 'project'>, root = process.env.DEVDASH_PROJECTS_ROOT || '/srv/devdash', home = homedir()): string {
  const main = r.project && /^[a-z0-9][a-z0-9-]*$/.test(r.project) ? join(root, 'projects', r.project) : null
  return folder(r.cwd, root) ?? (main && existsSync(main) ? main : home)
}

/** One entry as `compacks archive import` takes it (Compacks redacts text and detail as it imports). Pure. */
export function archiveEntry(r: recall.Row) {
  const about = [r.type !== r.kind ? r.type : '', r.session_title ? `"${r.session_title}"` : '', r.project ?? ''].filter(Boolean).join(' · ')
  return {
    id: `devdash:${r.id}`, kind: r.kind,
    // Said in a teammate's turn: theirs, never the owner's word, in every search that finds it.
    text: `${r.teammate ? "(in a teammate's turn, not the owner's word) " : ''}${oneLine(r.title || r.body.split('\n')[0] || '')}`,
    detail: `${r.body}${about ? `\n\n${about}` : ''}`,
    at: r.created_at,
    ...(r.session_id ? { session_id: r.session_id } : {}), ...(r.agent ? { agent: r.agent } : {}),
    ...(r.files ? { files: r.files.split('\n').filter(Boolean) } : {}),
  }
}

/** Brings memory.db's entries other than pins to the archive (once; again only what didn't go). Never throws for one project. */
export async function archive(): Promise<ArchiveResult | null> {
  if (!installed()) return null
  const m = archived()
  if (m.done) return archiveResult(m)
  const moved = new Set(Object.values(m.moved).flat())
  const by = new Map<string, recall.Row[]>()
  for (const r of recall.rows(false)) {
    if (moved.has(r.id)) continue
    const f = archiveFolder(r)
    by.set(f, [...(by.get(f) ?? []), r])
  }
  mkdirSync(DEVDASH(), { recursive: true, mode: 0o700 })
  m.failed = 0
  for (const [f, rows] of by) {
    // A file of the member's own (0600, their home): the entries are too long for a command line, and private.
    const file = join(DEVDASH(), `.archive-import-${process.pid}.jsonl`)
    try {
      writeFileSync(file, `${rows.map((r) => JSON.stringify(archiveEntry(r))).join('\n')}\n`, { mode: 0o600 })
      const out = await run(['archive', 'import', file], { cwd: f, timeoutMs: 300_000 })
      const path = /^\s*(\/\S+\/archive\.jsonl)\s*$/m.exec(out)?.[1]
      // Worktrees share their main checkout's archive: the main checkout is the folder that stays.
      if (path && (!m.files[path] || !f.includes('/worktrees/'))) m.files[path] = f
      m.skipped += Number(/(\d+) skipped/.exec(out)?.[1] ?? 0)
      m.moved[f] = [...(m.moved[f] ?? []), ...rows.map((r) => r.id)]
    } catch (err) {
      m.failed += rows.length
      console.error(`compacks archive ${f}:`, (err as Error).message)
    } finally { rmSync(file, { force: true }) }
  }
  m.done = m.failed === 0
  m.at = Date.now()
  writeFileSync(archivedFile(), JSON.stringify(m), { mode: 0o600 })
  return archiveResult(m)
}

// ---------------------------------------------------------------------------------------------------------------------
// Account → Memory: the member's one memory, Compacks: their pins, every project's and every session's, and the
// archive of every project, in one list. Deleting a pin retires it (Compacks' own way: a copy marked superseded, so the
// history stays and nothing reads it as current); deleting an archive entry is `compacks archive remove` in its project.

export type PinRow = { id: string; kind: string; text: string; detail: string | null; project: string; scope: 'project' | 'session'; file: string }
type Item = { id: string; kind: string; text: string; detail?: string | null; status?: string; at?: number }
/** A JSON-lines file of Compacks' items, the last line of each id winning. */
function itemsIn(file: string): Item[] {
  const out = new Map<string, Item>()
  for (const line of (() => { try { return readFileSync(file, 'utf8').split('\n') } catch { return [] } })()) {
    try {
      const it = JSON.parse(line) as Item
      if (typeof it.id !== 'string') continue
      out.delete(it.id)
      out.set(it.id, it)
    } catch { /* not an item */ }
  }
  return [...out.values()]
}
const pinsIn = (file: string) => itemsIn(file).filter((i) => i.status !== 'superseded')
const dirs = (p: string) => { try { return readdirSync(p) } catch { return [] } }
const projectName = (d: string) => d.replace(/-[0-9a-f]{8}$/, '')
export function listPins(): PinRow[] {
  const out: PinRow[] = []
  for (const d of dirs(join(home(), 'projects'))) {
    const file = join(home(), 'projects', d, 'pins.jsonl')
    for (const it of pinsIn(file)) out.push({ id: it.id, kind: it.kind, text: it.text, detail: it.detail ?? null, project: projectName(d), scope: 'project', file })
  }
  for (const d of dirs(join(home(), 'sessions'))) {
    const file = join(home(), 'sessions', d, 'pins.jsonl')
    for (const it of pinsIn(file)) out.push({ id: it.id, kind: it.kind, text: it.text, detail: it.detail ?? null, project: `session ${d.slice(0, 8)}`, scope: 'session', file })
  }
  return out
}
/** Retires one of the member's pins, by its id in one of their pins files. */
export function retirePin(id: string, file: string) {
  const root = home()
  const ok = file.startsWith(`${root}/projects/`) || file.startsWith(`${root}/sessions/`)
  if (!ok || !file.endsWith('/pins.jsonl') || file.includes('..')) throw new Error('Not one of your pins.')
  const it = pinsIn(file).find((p) => p.id === id)
  if (!it) return false
  writeFileSync(file, `${JSON.stringify({ ...it, status: 'superseded' })}\n`, { flag: 'a', mode: 0o600 })
  return true
}

export type ArchiveRow = { id: string; kind: string; text: string; detail: string | null; at: number | null; project: string; file: string }
/** Every project's archive, newest first. */
export function listArchive(): ArchiveRow[] {
  const out: ArchiveRow[] = []
  for (const d of dirs(join(home(), 'projects'))) {
    const file = join(home(), 'projects', d, 'archive.jsonl')
    for (const it of itemsIn(file)) {
      const at = typeof it.at === 'number' ? (it.at < 1e12 ? it.at * 1000 : it.at) : null // Unix s or ms, as Compacks takes it
      out.push({ id: it.id, kind: it.kind || 'imported', text: it.text, detail: it.detail ?? null, at, project: projectName(d), file })
    }
  }
  return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
}
/** The folder an archive file is the project of (where `compacks archive` must run), as its import recorded it. */
function archiveDir(file: string) {
  if (!file.startsWith(`${home()}/projects/`) || !file.endsWith('/archive.jsonl') || file.includes('..')) throw new Error('Not one of your archive entries.')
  // A worktree removed since: its main checkout. A folder gone would make Compacks act on the home folder's project instead.
  const f = folder(archived().files[file] ?? null)
  if (!f) throw new Error('Its project folder is gone: remove it with `compacks archive remove` in that project.')
  return f
}

export type MemoryItem = { id: string; source: 'pin' | 'archive'; kind: string; text: string; snippet: string | null; at: number | null; project: string; scope: 'project' | 'session' | 'archive'; file: string }
const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t)
/**
 * Account → Memory's one list: pins first (a project's before a session's), then the archive, newest first; filtered by
 * kind and by every word of `q` (case and Arabic letter forms aside), at most `limit`.
 */
export function memoryList(q: string, kind: string | null, limit = 50): { items: MemoryItem[]; total: number } {
  const norm = (t: string) => t.toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/[\u064B-\u065F\u0640]/g, '')
  const words = norm(q).split(/\s+/).filter(Boolean)
  const all: MemoryItem[] = [
    ...listPins().sort((a, b) => Number(a.scope === 'session') - Number(b.scope === 'session') || a.project.localeCompare(b.project))
      .map((p) => ({ id: p.id, source: 'pin' as const, kind: p.kind, text: p.text, snippet: p.detail, at: null, project: p.project, scope: p.scope, file: p.file })),
    ...listArchive().map((a) => ({ id: a.id, source: 'archive' as const, kind: a.kind, text: a.text, snippet: a.detail, at: a.at, project: a.project, scope: 'archive' as const, file: a.file })),
  ]
  const hits = all.filter((i) => (!kind || i.kind === kind) && words.every((w) => norm(`${i.text}\n${i.snippet ?? ''}\n${i.project}`).includes(w)))
  return { items: hits.slice(0, Math.min(Math.max(limit, 1), 100)).map((i) => ({ ...i, snippet: i.snippet && clip(oneLine(i.snippet), 220) })), total: hits.length }
}
/** How much there is: pins, archive entries, and both by kind (Account → Memory's filter). */
export function memoryCounts() {
  const pins = listPins(), archive = listArchive()
  const kinds: Record<string, number> = {}
  for (const i of [...pins, ...archive]) kinds[i.kind] = (kinds[i.kind] ?? 0) + 1
  return { pins: pins.length, archive: archive.length, kinds }
}
/** One entry in full. */
export function memoryText(id: string, file: string) {
  if (file.endsWith('/pins.jsonl')) {
    const p = listPins().find((x) => x.id === id && x.file === file)
    return p ? `${p.text}${p.detail ? `\n\n${p.detail}` : ''}` : null
  }
  const a = listArchive().find((x) => x.id === id && x.file === file)
  return a ? `${a.text}${a.detail ? `\n\n${a.detail}` : ''}` : null
}
/** Deletes one: a pin retired, an archive entry removed. */
export async function forget(id: string, file: string) {
  if (file.endsWith('/pins.jsonl')) return retirePin(id, file)
  if (!/^[\w.:][\w.:-]{0,199}$/.test(id)) throw new Error('Not one of your archive entries.')
  return /removed [1-9]/.test(await run(['archive', 'remove', id], { cwd: archiveDir(file) }))
}
/** Deletes all of it: every pin retired, every project's archive cleared. */
export async function forgetAll() {
  let n = 0
  for (const p of listPins()) if (retirePin(p.id, p.file)) n++
  let failed: Error | null = null
  for (const file of new Set(listArchive().map((a) => a.file))) {
    try { n += Number(/cleared (\d+)/.exec(await run(['archive', 'clear'], { cwd: archiveDir(file) }))?.[1] ?? 0) } catch (err) { failed = err as Error }
  }
  if (failed) throw failed
  return n
}
