// Which memory a member's sessions get, on every agent: DevDash's own (ledger.ts, recall.ts), claude-mem (memory.ts),
// both, or none. The member chooses on the server (Agent setup, Account); each session launch carries the choice, so it
// holds at session start whatever an agent's own config says. Pure apart from the default's file reads.
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const MODES = ['devdash', 'claude-mem', 'both', 'off'] as const
export type Mode = (typeof MODES)[number]
/** `restore`: Phase 1's compaction restore, in every mode but off. `brief`, `cards`: DevDash memory's session-start brief and session cards. */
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
 * claude-mem on start on both, so nothing they rely on goes away unasked; everyone else on DevDash memory.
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
export const cardsOn = (s: MemorySettings) => devdashOn(s) && s.cards

/**
 * Which of DevDash's memory tools a session lists (the MCP server reads it from DEVDASH_MEMORY): all of them, only the
 * session's own state and transcript (what a compaction restore points to), or none.
 */
export type Tools = 'all' | 'state' | 'none'
export const toolsOf = (s: MemorySettings): Tools => (devdashOn(s) ? 'all' : restoreOn(s) ? 'state' : 'none')
export const STATE_TOOLS = ['session_state_get', 'transcript_search', 'transcript_expand']
export const ALL_TOOLS = ['memory_pin', 'memory_search', 'memory_timeline', 'memory_get', ...STATE_TOOLS]
export const allowed = (s: MemorySettings, tool: string) => (toolsOf(s) === 'all' ? ALL_TOOLS : toolsOf(s) === 'state' ? STATE_TOOLS : []).includes(tool)

/** The line in every agent's rules, or none: no tokens spent on a memory the member turned off. */
export function rulesLine(s: MemorySettings): string {
  if (devdashOn(s)) return `Pin hard constraints, key decisions and dead ends with memory_pin as they happen. Search earlier sessions with memory_search when something might have been decided before.${restoreOn(s) ? ' If your context was just compacted (summarized), call session_state_get before continuing.' : ''}`
  return restoreOn(s) ? 'If your context was just compacted (summarized), call session_state_get before continuing.' : ''
}
