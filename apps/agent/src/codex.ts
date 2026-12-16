// OpenAI Codex, one of the coding agents harness.ts drives over ACP, through its official adapter
// (@agentclientprotocol/codex-acp), which runs Codex's own app-server: the same Codex as its terminal app. Installed for
// everyone by deploy/codex-update.sh. What DevDash needs it to do differently goes in per session through the adapter's
// CODEX_CONFIG and INITIAL_AGENT_MODE (the CLI gets the same as flags), so nothing is written into anyone's files.
// Checked against codex-acp 2.14.0 with Codex 0.176.1.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const CODEX_HOME = process.env.DEVDASH_CODEX_HOME ?? '/opt/devdash/codex/current'
/** The adapter. `codex-acp cli …` runs the Codex CLI it came with: the sign-in and the terminal app. */
export const CODEX_BIN = join(CODEX_HOME, 'bin', 'codex-acp')
const PROFILE_RE = /^[a-z0-9][a-z0-9-]{0,20}$/

/** A profile is its own CODEX_HOME: its sign-in, settings and sessions. The default is Codex's own ~/.codex. */
export const profileDir = (p: string) => join(homedir(), '.codex-profiles', p)
/** A profile's CODEX_HOME: the default is Codex's own ~/.codex. */
export const homeOf = (p: string) => (p === 'default' ? join(homedir(), '.codex') : profileDir(p))
export const profileEnv = (p: string): Record<string, string> => (p === 'default' ? {} : { CODEX_HOME: profileDir(p) })

export function profileNames() {
  const root = join(homedir(), '.codex-profiles')
  return ['default', ...(existsSync(root) ? readdirSync(root).filter((n) => PROFILE_RE.test(n) && n !== 'default') : [])]
}
export function createProfile(name: string) {
  if (!PROFILE_RE.test(name) || name === 'default') throw new Error('Profile names use lowercase letters, digits and dashes.')
  mkdirSync(profileDir(name), { recursive: true, mode: 0o700 })
}
/**
 * Retires a profile, reversibly: its folder (sign-ins, sessions, settings) moves to ~/.codex-profiles-archive/<name>-<time>,
 * outside the profiles the agent lists. Moving it back as <name> restores it. Returns where it went.
 */
export function removeProfile(name: string) {
  if (!PROFILE_RE.test(name) || name === 'default') throw new Error('Only a profile you added can be removed, not the default one.')
  if (!existsSync(profileDir(name))) throw new Error(`No Codex profile ${name}.`)
  const to = join(homedir(), '.codex-profiles-archive', `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
  renameSync(profileDir(name), to)
  return to
}

export const installed = () => existsSync(CODEX_BIN)
/** Codex's own version (the adapter's is the Server page's). `-V`: the adapter answers any `--version` itself. */
export async function version() {
  if (!installed()) return null
  const out = await run(CODEX_BIN, ['cli', '-V'], { timeout: 15_000 }).then((r) => r.stdout, () => '')
  return out.match(/\d+\.\d+\.\d+/)?.[0] ?? null
}

/**
 * Whether Codex's sandbox can run a command here. On Ubuntu 24.04 its bubblewrap may make the user namespaces it needs
 * only once deploy/apparmor/devdash-codex-sandbox is loaded. Without it nothing is loosened: Codex asks to run each
 * command outside its sandbox, and Plan refuses. Asked once per installed version, a "no" again after 10 minutes.
 * Null: Codex isn't installed.
 */
let sandboxSeen: { key: string; ok: boolean; at: number } | null = null
export async function sandboxWorks(bin = CODEX_BIN) {
  let key: string
  try { key = realpathSync(bin) } catch { return null }
  if (sandboxSeen?.key === key && (sandboxSeen.ok || Date.now() - sandboxSeen.at < 10 * 60_000)) return sandboxSeen.ok
  const ok = await run(bin, ['cli', 'sandbox', '--', 'true'], { timeout: 15_000, cwd: homedir() }).then(() => true, () => false)
  sandboxSeen = { key, ok, at: Date.now() }
  return ok
}

/** How `codex login status` says a profile is signed in. Only that: no token, key or account is read. Pure, tested. */
export function signedInWith(out: string): string[] {
  if (/not logged in/i.test(out)) return []
  if (/logged in using chatgpt/i.test(out)) return ['ChatGPT']
  if (/logged in using an api key/i.test(out)) return ['API key']
  return /logged in/i.test(out) ? ['Signed in'] : []
}
export async function providers(profile: string): Promise<string[]> {
  const out = await run(CODEX_BIN, ['cli', 'login', 'status'], { env: { ...process.env, ...profileEnv(profile) }, timeout: 30_000, cwd: homedir() })
    .then((r) => `${r.stdout}\n${r.stderr}`, () => '')
  return signedInWith(out)
}

/**
 * The adapter's approval and sandbox presets for DevDash's permission modes, never a looser one than chosen: Bypass is
 * Full access; everything else Read-only, where Codex asks before every edit, every MCP tool that may change something,
 * and every command that would leave its sandbox (commands inside it only read) unless the project's own rules allow it,
 * and DevDash answers as the mode says (Accept edits approves the edits). Never "agent" (Auto review), the adapter's default, where a reviewer model answers
 * instead of the person, nor Workspace access, which runs commands unasked inside the project. Pure, tested.
 */
export const modeFor = (permissionMode: string) => (permissionMode === 'bypassPermissions' ? 'agent-full-access' : 'read-only')
/** The same for its terminal app, where the person at it answers; in Plan nothing is asked (only the project's rules let a command out). */
const cliFlags = (mode: string) => mode === 'bypassPermissions' ? ['--dangerously-bypass-approvals-and-sandbox']
  : ['--sandbox', 'read-only', '--ask-for-approval', mode === 'plan' ? 'never' : 'on-request']

/**
 * The folder Codex trusts a session's by: its repository's (a checkout or a worktree), else its own. Codex reads a
 * subfolder's .codex/ by the repository's trust, not the subfolder's.
 */
export function projectRoot(cwd: string) {
  for (let d = cwd; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d
    if (dirname(d) === d) return cwd
  }
}

type Mcp = Record<string, { type: 'local'; command: string[]; environment: Record<string, string> } | { type: 'remote'; url: string }>
/**
 * The session's config, as dotted keys over the member's own: DevDash's rules as developer instructions (Codex keeps
 * them in the session from its start), and its MCP servers next to theirs (winning over same-named ones). The session's
 * project is trusted, as Claude Code's folder is (claude.ts trustFolder): what the repository commits in .codex/ applies,
 * its config, hooks, and rules that can let commands run without asking, like a project's Claude Code allow rules.
 */
/**
 * The largest context any of the profile's models allows (max_context_window in Codex's model list, from OpenAI): set as
 * model_context_window, Codex lowers it to each model's own maximum (its 95% of that is the usable part). Null when the
 * list isn't there yet (before its first run): then Codex keeps its default. Checked against Codex 0.177's model_info.rs.
 */
export function maxContextWindow(profile = 'default'): number | null {
  try {
    const list = JSON.parse(readFileSync(join(homeOf(profile), 'models_cache.json'), 'utf8')) as { models?: { max_context_window?: unknown }[] }
    const max = Math.max(...(list.models ?? []).map((m) => (typeof m.max_context_window === 'number' ? m.max_context_window : 0)))
    return max > 0 ? max : null
  } catch {
    return null
  }
}

/**
 * `fullContext`: the largest context its models allow (DevDash's default), instead of Codex's smaller one (272k on most).
 * `hideSkills`: My skills meant for other folders (skill-scope.ts), turned off by the path of their link in the profile's
 * skills folder (skills.ts syncProfiles). A nested table: the adapter adds its own rules to `skills.config`, and Codex
 * keeps the member's own rules from config.toml next to these (checked against Codex 0.177).
 */
export function config(o: { rulesFile: string; mcp: Mcp; cwd?: string; profile?: string; fullContext?: boolean; hideSkills?: string[] }) {
  const window = o.fullContext ? maxContextWindow(o.profile) : null
  return {
    developer_instructions: readFileSync(o.rulesFile, 'utf8'),
    ...(window ? { model_context_window: window } : {}),
    ...(o.hideSkills?.length ? { skills: { config: o.hideSkills.map((n) => ({ path: join(homeOf(o.profile ?? 'default'), 'skills', n, 'SKILL.md'), enabled: false })) } } : {}),
    ...(o.cwd ? { projects: { [projectRoot(o.cwd)]: { trust_level: 'trusted' } } } : {}),
    ...Object.fromEntries(Object.entries(o.mcp).map(([name, s]) => [`mcp_servers.${name}`, s.type === 'local'
      ? { command: s.command[0], args: s.command.slice(1), env: s.environment }
      : { url: s.url }])),
    check_for_update_on_startup: false, // the install is root's: deploy/codex-update.sh updates it for everyone
  }
}

/** A value as TOML, for the CLI's `-c key=value`: JSON strings, numbers and booleans are TOML already. Pure, tested. */
export const toml = (v: unknown): string => Array.isArray(v) ? `[${v.map(toml).join(', ')}]`
  : v !== null && typeof v === 'object' ? `{ ${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)} = ${toml(x)}`).join(', ')} }`
  : JSON.stringify(v)

/**
 * Its own commands, offered before a session has said which it has (the adapter reports its list, skills included,
 * once it starts). A prompt that starts with one runs it.
 */
export const COMMANDS = [
  { name: 'review', description: 'Review the current changes' },
  { name: 'review-branch', description: 'Review this branch against another', argumentHint: '<branch>' },
  { name: 'compact', description: 'Compact the session' },
  { name: 'goal', description: 'Keep working until an objective is met', argumentHint: '<objective>' },
]

/** The adapter is the agent: no subcommand. */
export const acpArgs: string[] = []
/**
 * Its terminal app on the same session (the adapter's session id is Codex's thread id), in the session's mode, with
 * DevDash's rules and MCP servers. Without its background daemon, so these settings are the ones that apply.
 */
export const cliArgs = (nativeId: string, o?: { rulesFile: string; mcp: Mcp; cliMode?: string; cwd?: string; profile?: string; fullContext?: boolean; hideSkills?: string[] }) => [
  'cli', 'resume', nativeId, '--no-daemon', ...cliFlags(o?.cliMode ?? 'default'),
  ...(o ? Object.entries(config(o)).flatMap(([k, v]) => ['-c', `${k}=${toml(v)}`]) : []),
]
/**
 * Its own sign-in, in a terminal tab: a ChatGPT account with a code entered on any device, or in a browser (its last
 * step, back to this server, is finished from DevDash: harness.ts finishSignIn), or an API key, read from the tab
 * without showing it and handed to Codex on its input (harness.ts loginCommand), never on a command line.
 */
export const SIGN_INS: Record<string, string | null> = { device: '--device-auth', chatgpt: null, key: '--with-api-key' }
export const loginArgs = (target: string | null) => ['cli', 'login', ...(target ? [target] : [])]
