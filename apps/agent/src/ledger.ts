// The per-session memory state DevDash keeps around Compacks (compacks.ts), next to its own transcripts: compactions
// seen and restored, the messages someone other than the owner sent, the restore chips of Claude sessions (whose
// transcript isn't DevDash's to write), and whether a session-start brief went. Plus whether a message is the owner's
// own typing (ownerWords: the session-start brief goes only with that). claude.ts and harness.ts detect compactions here.
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Line = Record<string, any>
type Block = { type?: string; text?: string }

/** DevDash's and Claude Code's notes inside a message, which aren't the person's words (web transcript.ts strips the same). */
export const strip = (t: string) => t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
  .replace(/^\s*<devdash-page\b[^>]*\/>\s*/, '').replace(/^\s*<devdash-voice\b[^>]*\/>\s*/, '').trim()

export const textOf = (content: unknown): string => typeof content === 'string' ? content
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

export type OldPin = { kind: string; text: string; why?: string; at: string; teammate?: true }
/** What a restore brought back, by section (compacks.ts countsOf). */
export type Counts = Record<string, number>

// ---------------------------------------------------------------------------------------------------------------------
// Per-session state, kept next to DevDash's own transcripts: compactions seen and restored, which messages weren't the owner's, and the restore chips of Claude sessions (whose transcript isn't ours).

export type State = {
  /** Compactions seen, and how many of them a restore was delivered for: one is pending while seen > restored. */
  seen: number; restored: number
  /** The memory before Compacks kept pins here; read once by compacks.ts migrate(), never written again. */
  pins?: OldPin[]
  /** Ids of messages in this session that someone other than the owner sent. */
  others: string[]
  chips: { at: string; counts: Counts }[]
  /** The session's first message was seen: a session-start brief, if any, went with it (compacks.ts brief). */
  briefed?: boolean
}
export const DIR = () => join(homedir(), '.local', 'share', 'devdash', 'sessions')
const stateFile = (id: string) => join(DIR(), `${id}.memory.json`)
const states = new Map<string, State>()
export function state(id: string): State {
  if (!ID_RE.test(id)) throw new Error('invalid session id')
  let s = states.get(id)
  if (!s) {
    try { s = JSON.parse(readFileSync(stateFile(id), 'utf8')) as State } catch { s = { seen: 0, restored: 0, others: [], chips: [] } }
    s.others ??= []; s.chips ??= []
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
/**
 * The session's ids of messages someone else sent, one per line, in `<id>.not-owner` (0600): Compacks reads it for
 * every session it reads, so another session's search finds them a teammate's too. Its path.
 */
export function othersFile(id: string) {
  const ids = state(id).others
  mkdirSync(DIR(), { recursive: true, mode: 0o700 })
  const file = join(DIR(), `${id}.not-owner`)
  writeFileSync(`${file}.${process.pid}`, `${ids.join('\n')}\n`, { mode: 0o600 })
  renameSync(`${file}.${process.pid}`, file)
  return file
}
/** At start: every session that has such ids gets its file (sessions from before they were written on each id). */
export function othersFiles() {
  let names: string[] = []
  try { names = readdirSync(DIR()) } catch { return 0 }
  const ids = names.map((n) => /^(.+)\.memory\.json$/.exec(n)?.[1]).filter((id): id is string => !!id && ID_RE.test(id) && state(id).others.length > 0)
  for (const id of ids) othersFile(id)
  return ids.length
}
/** Forgets what's cached in memory (tests). */
export const reset = () => { states.clear() }

export const pending = (id: string) => { const s = state(id); return s.seen > s.restored }
const log = (id: string, what: string) => console.log(`memory [${id.slice(0, 8)}] ${what}`)

/**
 * A compaction happened (`how`: what said so). Counted once per compaction; the callers dedupe their own signals.
 * `restore`: the session's restore setting. Off, no restore is owed for it, so turning restore on later replays none.
 */
export function compacted(id: string, how: string, restore = true) {
  const s = state(id)
  s.seen++
  if (!restore) s.restored = s.seen
  save(id)
  log(id, `compaction detected (${how}); ${restore ? `${s.seen - s.restored} restore pending` : 'restore is off'}`)
}
/** The session runs with restore off: a restore still owed from before is dropped, not delivered once it's on again. */
export function settle(id: string) {
  const s = state(id)
  if (s.seen <= s.restored) return
  s.restored = s.seen
  save(id)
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
  othersFile(id)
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
  log(id, `restored by Compacks (${how}): ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ') || 'nothing'}`)
}
/** Whether this is the session's first message: true once, then false (the brief goes with the first one only). */
export function firstMessage(id: string) {
  const s = state(id)
  if (s.briefed) return false
  s.briefed = true
  save(id)
  return true
}

/**
 * Whether a context report shows a compaction: the context fell by more than 35% from a meaningful level. The fallback
 * for agents that don't say they compacted (Antigravity), and a backstop for the others. Pure, tested.
 */
export const tokenDrop = (prev: number | null | undefined, used: number) => typeof prev === 'number' && prev >= 20_000 && used < prev * 0.65
