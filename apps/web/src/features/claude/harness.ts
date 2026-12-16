import type { PermissionMode } from './data'

/** The coding agents a session can run (the server's HARNESSES), and what DevDash offers with each. */
export type Harness = 'claude' | 'opencode' | 'codex' | 'antigravity'

type Info = {
  label: string
  /** How messages and notifications name it: "OpenCode finished". */
  name: string
  hint: string
  /** Profiles: separate sign-ins (Claude logins; OpenCode provider keys) and settings. */
  profiles: boolean
  /** Its plan's limits (5-hour, weekly…) beside a session's own usage, where the agent reports them. */
  planLimits: boolean
  /**
   * Effort (another agent's: its model's own levels, which it reports), Claude Code's fast mode (another agent's shows
   * when its model has one: Codex's) and Remote Control (Claude Code's own).
   */
  effort: boolean
  fast: boolean
  /** Claude Code's advisor tool: a stronger model it consults on hard steps. */
  advisor: boolean
  remote: boolean
  /** The permission modes it can run in. */
  modes: PermissionMode[]
  /** Text for the model picker's "another model" field. */
  modelHint: string
  /** What its own default model is: the one a session gets when nobody picks one. */
  defaultModel: string
  /** Its terminal app, for CLI mode; null: Chat only. */
  cli: string | null
  /** Why it has no CLI mode, said where the switch would be. */
  noCli?: string
  /** Commands the palette offers before a session reports its own. */
  commands: { name: string; description: string }[]
  /**
   * Only its owner drives it: teammates who'd send as guests watch its sessions, and team roles and autopilot's
   * supervisor don't run on it (the server's ownerOnly). The personal agent does when the member picks it for it.
   */
  ownerOnly?: boolean
  /** And only by its owner's hand: nobody else sends, not even with full access (the server's soloAgent). */
  solo?: boolean
  /** Unless the member opens it to teammates and automations (Agent setup): what they risk then, said next to the switch. */
  openCaution?: string
}

/** DevDash runs /model and /effort itself, for every agent (the server's command). */
const DEVDASH_COMMANDS = [
  { name: 'model', description: 'Change the model' },
  { name: 'effort', description: 'Change how hard it thinks' },
]

export const HARNESS: Record<Harness, Info> = {
  claude: {
    label: 'Claude Code', name: 'Claude', hint: "Anthropic's coding agent, on your Claude plan",
    profiles: true, planLimits: true, effort: true, fast: true, advisor: true, remote: true,
    modes: ['bypassPermissions', 'acceptEdits', 'plan', 'default', 'auto'],
    modelHint: 'Any model ID Claude Code accepts, for a specific version.',
    defaultModel: 'Claude Code picks it for your plan, and may change it when it updates.',
    cli: 'The real Claude Code terminal',
    commands: [
      { name: 'compact', description: 'Summarize the conversation to free up context' },
      { name: 'context', description: 'Show how much context is used' },
      { name: 'cost', description: 'Tokens and cost of this session' },
      { name: 'clear', description: 'Start a fresh conversation' },
      ...DEVDASH_COMMANDS,
      { name: 'init', description: 'Write a CLAUDE.md for this project' },
      { name: 'memory', description: 'Edit memory files' },
      { name: 'review', description: 'Review a pull request' },
    ],
  },
  opencode: {
    label: 'OpenCode', name: 'OpenCode', hint: 'Open-source coding agent, with any model provider you connect',
    profiles: true, planLimits: false, effort: true, fast: false, advisor: false, remote: false,
    modes: ['bypassPermissions', 'acceptEdits', 'plan', 'default'],
    modelHint: 'A provider/model ID OpenCode knows, like anthropic/claude-sonnet-4-5.',
    defaultModel: 'The model in your OpenCode settings, or OpenCode\'s own pick.',
    cli: 'The OpenCode terminal app', commands: DEVDASH_COMMANDS,
  },
  codex: {
    label: 'Codex', name: 'Codex', hint: "OpenAI's coding agent, on your ChatGPT plan or an API key",
    profiles: true, planLimits: true, effort: true, fast: false, advisor: false, remote: false,
    modes: ['bypassPermissions', 'acceptEdits', 'plan', 'default'],
    modelHint: 'A model ID Codex knows, as its /model command lists them.',
    defaultModel: "The model in your Codex settings, or Codex's own pick.",
    cli: 'The Codex terminal app', commands: DEVDASH_COMMANDS,
    ownerOnly: true,
    openCaution: "Its approval prompts haven't been verified with every automation yet. It asks only for what its permission mode doesn't already allow, so a teammate's message can use your access without asking you.",
  },
  antigravity: {
    label: 'Antigravity', name: 'Antigravity', hint: "Google's coding agent, on your own Google account. Only you can send in its sessions.",
    profiles: false, planLimits: true, effort: true, fast: false, advisor: false, remote: false,
    modes: ['bypassPermissions', 'acceptEdits', 'plan', 'default'],
    modelHint: 'A model ID Antigravity offers, like gemini-4-neon.',
    defaultModel: 'The model in your Antigravity settings, or its own pick.',
    cli: null, ownerOnly: true, solo: true, commands: DEVDASH_COMMANDS,
    noCli: "Chat only: Antigravity's terminal app takes neither DevDash's rules and tools nor a mode that asks before it acts.",
    openCaution: "Google's terms forbid sharing one person's plan across several people, so letting teammates send in your sessions may risk your Antigravity access.",
  },
}
export const HARNESSES = Object.keys(HARNESS) as Harness[]
/** The agents to offer: Claude Code, the others installed on this server, and `keep` (a choice already made) so it stays visible. */
export const offeredHarnesses = (agents: { harness: string; installed: boolean }[] | undefined, keep?: string) =>
  HARNESSES.filter((h) => h === 'claude' || h === keep || !!agents?.find((a) => a.harness === h)?.installed)

export const harnessOf = (s: { harness?: string | null } | undefined): Harness => (s?.harness && Object.hasOwn(HARNESS, s.harness) ? s.harness as Harness : 'claude')
export const agentName = (h: string | null | undefined) => HARNESS[harnessOf({ harness: h })].name

/**
 * Claude Code's own session settings another agent doesn't have, said once in its menu rather than left out silently.
 * `fast`: its model offers a fast mode of its own (Codex's).
 */
export function claudeOnlyNote(h: Harness, fast: boolean): string | null {
  const a = HARNESS[h]
  const missing = [!a.advisor && 'the advisor', !a.remote && 'Remote Control', !a.fast && !fast && 'fast mode'].filter(Boolean) as string[]
  if (!missing.length) return null
  const list = missing.length === 1 ? missing[0]! : `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}`
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} ${missing.length === 1 ? 'is' : 'are'} Claude Code's own: ${a.label} has no such setting.`
}

/** A permission mode's hint for an agent: only Claude Code has a plan to approve; another's Plan ends with the plan. */
export const modeHint = (h: Harness, mode: { value: string; hint: string } | undefined) =>
  mode?.value === 'plan' && h !== 'claude' ? `Reads and plans, changes nothing. ${HARNESS[h].label} has no plan to approve: switch the mode when you want it to make the changes.` : mode?.hint
