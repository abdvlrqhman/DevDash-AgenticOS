// Google Antigravity's CLI (`agy`, antigravity.google/docs/cli), one of the coding agents harness.ts drives over ACP,
// through its own ACP mode (`agy acp`). Installed for everyone by deploy/antigravity-update.sh; checked against 1.5.29.
// DevDash's rules and MCP servers go in over ACP itself (session/new), so nothing is written into the member's ~/.gemini;
// their own settings.json still applies, as it does in any editor that runs agy.
//
// Only its owner drives a session, by hand, in Chat (the server enforces it, claude/service.ts soloAgent): Google's terms
// don't allow one person's plan to be shared with others or used as a model backend, and DevDash's permission gate is
// only verified where a person answers. So: no teammates sending, team roles, Hamasa, autopilot, one-off jobs or CLI mode.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const ANTIGRAVITY_HOME = process.env.DEVDASH_ANTIGRAVITY_HOME ?? '/opt/devdash/antigravity/current'
export const AGY_BIN = join(ANTIGRAVITY_HOME, 'bin', 'agy')
/** Its self-updater stays off (the install is root's: deploy/antigravity-update.sh). It takes "true"; "1" is ignored. */
const ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }

export const installed = () => existsSync(AGY_BIN)
export async function version() {
  if (!installed()) return null
  const out = await run(AGY_BIN, ['--version'], { timeout: 10_000, env: { ...process.env, ...ENV } }).then((r) => r.stdout, () => '')
  return out.match(/\d+\.\d+\.\d+/)?.[0] ?? null
}

/**
 * One sign-in per member, where agy keeps it (their OS keyring, else ~/.gemini/antigravity-cli): it has no switch that
 * keeps several apart for its sign-in, its ACP mode and its terminal app alike, so there are no extra profiles.
 */
export const profileNames = () => ['default']
export function createProfile(_name: string) {
  throw new Error('Antigravity has one sign-in per member. To use another Google account, sign in again on the default profile.')
}
export const profileEnv = (_profile: string): Record<string, string> => ENV

/**
 * Signed in or not, from `agy login --status`'s exit code: DevDash never reads its tokens, so it doesn't know whose. A
 * member who never ran agy isn't (and asking would make agy set up ~/.gemini in their home).
 */
export async function providers(_profile: string): Promise<string[]> {
  if (!installed() || !existsSync(join(homedir(), '.gemini', 'antigravity-cli'))) return []
  return run(AGY_BIN, ['login', '--status'], { env: { ...process.env, ...ENV }, timeout: 15_000, cwd: homedir() }).then(() => ['google'], () => [])
}

type Mcp = Record<string, { type: 'local'; command: string[]; environment: Record<string, string> } | { type: 'remote'; url: string }>
/**
 * What a session gets over ACP, at session/new and session/load alike: DevDash's MCP servers, with their tools loaded up
 * front (agy otherwise reaches client servers through its call_mcp_tool, where the step list and the gate would see only
 * that), and DevDash's rules added to its system prompt. Pure, so it is unit-tested.
 */
export function sessionParams({ rules, mcp }: { rules: string; mcp: Mcp }) {
  return {
    mcpServers: Object.entries(mcp).map(([name, s]) => (s.type === 'local'
      ? { name, command: s.command[0], args: s.command.slice(1), env: Object.entries(s.environment).map(([k, value]) => ({ name: k, value })) }
      : { type: 'http', name, url: s.url, headers: [] })),
    _meta: { antigravity: { systemPrompt: { append: rules }, eagerMcpServers: Object.keys(mcp) } },
  }
}

/** Its own commands, offered before a session reports its list. */
export const COMMANDS = [
  { name: 'plan', description: 'Research and plan before changing anything' },
  { name: 'compact', description: 'Compact the conversation' },
]

export const acpArgs = ['acp']
/** Its own sign-in in a terminal tab: a link to open on any device, and a code to paste back. */
export const SIGN_INS: Record<string, string | null> = { login: null }
export const loginArgs = (_target: string | null) => ['login', '--no-browser']
/**
 * agy's session modes for DevDash's: Plan is its read-only plan mode; everything else is its `default`, which asks
 * before commands and edits, so DevDash decides each (and allows them itself in Accept edits and Bypass). Never its
 * `auto` or `accept-edits`, which approve some calls without asking anyone.
 */
export const modeFor = (permissionMode: string) => (permissionMode === 'plan' ? 'plan' : 'default')
