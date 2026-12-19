// Which memory a member's sessions get, on every agent: Compacks (compacks.ts; stored as 'devdash', its name from before,
// so switching back finds the choice as it was), claude-mem (memory.ts), both, or none. The member chooses on the server (Agent setup, Account); each session launch carries the choice, so it
// holds at session start whatever an agent's own config says. Pure apart from the default's file reads.
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const MODES = ['devdash', 'claude-mem', 'both', 'off'] as const
export type Mode = (typeof MODES)[number]
/**
 * `restore`: Compacks' restore after a compaction, in every mode but off. `brief`: Compacks' session-start memory.
 * `cards` and `retentionDays` were the memory before Compacks' options: still carried as stored, read by nothing.
 */
export type MemorySettings = { mode: Mode; brief: boolean; cards: boolean; restore: boolean; retentionDays: number }
export const DEFAULTS: Omit<MemorySettings, 'mode'> = { brief: true, cards: true, restore: true, retentionDays: 180 }
export const CLAUDE_MEM = 'claude-mem@thedotmack'

/** Whether any of the member's Claude profiles has claude-mem turned on (memory.ts enabled, without importing claude.ts). */
export function claudeMemEnabled(home = homedir()): boolean {
  const on = (dir: string) => {
    try { return (JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { enabledPlugins?: Record<string, unknown> }).enabledPlugins?.[CLAUDE_MEM] === true } catch { return false }
  }
  if (on(join(home, '.claude'))) return true
  try { return readdirSync(join(home, '.claude-profiles')).some((p) => on(join(home, '.claude-profiles', p))) } catch { return false }
}

/**
 * The settings a session runs with. `given`: what the server sent (null: the member never chose). Members who had
 * claude-mem on start on both, so nothing they rely on goes away unasked; everyone else on Compacks.
 */
export function effective(given: Partial<MemorySettings> | null | undefined, hadClaudeMem: () => boolean = claudeMemEnabled): MemorySettings {
  const mode = given?.mode && (MODES as readonly string[]).includes(given.mode) ? given.mode : hadClaudeMem() ? 'both' : 'devdash'
  const flag = (k: 'brief' | 'cards' | 'restore') => (typeof given?.[k] === 'boolean' ? given[k] : DEFAULTS[k])
  const days = Number(given?.retentionDays)
  return { mode, brief: flag('brief'), cards: flag('cards'), restore: flag('restore'), retentionDays: Number.isInteger(days) && days >= 7 && days <= 3650 ? days : DEFAULTS.retentionDays }
}

export const devdashOn = (s: MemorySettings) => s.mode === 'devdash' || s.mode === 'both'
export const claudeMemOn = (s: MemorySettings) => s.mode === 'claude-mem' || s.mode === 'both'
export const restoreOn = (s: MemorySettings) => s.mode !== 'off' && s.restore
export const briefOn = (s: MemorySettings) => devdashOn(s) && s.brief

/**
 * Which Compacks tools a session lists (the MCP server reads it from DEVDASH_MEMORY): all of them, only the session's
 * own state and transcript (what a compaction restore points to), or none. The tools of the memory before Compacks
 * answer as the Compacks tool they became (compacks.ts toolName), allowed as that one is.
 */
export type Tools = 'all' | 'state' | 'none'
export const toolsOf = (s: MemorySettings): Tools => (devdashOn(s) ? 'all' : restoreOn(s) ? 'state' : 'none')
export const STATE_TOOLS = ['compacks_pack', 'compacks_search', 'compacks_expand']
export const ALL_TOOLS = [...STATE_TOOLS, 'compacks_pin', 'compacks_handoff', 'compacks_verify']
const OLD: Record<string, string> = { session_state_get: 'compacks_pack', transcript_search: 'compacks_search', transcript_expand: 'compacks_expand' }
/** `memory_*` searched or wrote the member's memory across sessions: all of Compacks only. */
export const allowed = (s: MemorySettings, tool: string) => {
  const t = tool.startsWith('memory_') ? 'compacks_pin' : OLD[tool] ?? tool
  return (toolsOf(s) === 'all' ? ALL_TOOLS : toolsOf(s) === 'state' ? STATE_TOOLS : []).includes(t)
}

/** The line in every agent's rules, or none: no tokens spent on a memory the member turned off. */
export function rulesLine(s: MemorySettings): string {
  const after = 'If your context was just compacted (summarized) and Compacks restored nothing, call compacks_pack before continuing.'
  if (devdashOn(s)) return `Memory is Compacks: pin hard constraints, key decisions and dead ends with compacks_pin as they happen; compacks_search with all: true searches earlier sessions when something might have been decided before.${restoreOn(s) ? ` ${after}` : ''}`
  return restoreOn(s) ? after : ''
}
