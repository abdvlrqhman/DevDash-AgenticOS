import type { Block, ToolBlock } from './transcript'

/**
 * What a subagent's side panel shows: its own conversation (Claude Code keeps one for each), else the steps nested under
 * the Task step that started it (another agent's, e.g. OpenCode's, which keeps none of its own for DevDash to read).
 */
export const subagentSteps = (own: Block[], blocks: Block[], toolUseId: string | undefined): Block[] =>
  own.length ? own : blocks.find((b): b is ToolBlock => b.kind === 'tool' && b.id === toolUseId)?.children ?? []
