// Coding agents other than Claude Code, driven over ACP (acp.ts). Each session runs in its own agent process, as the
// member, and looks to the server exactly like a Claude Chat session (claude.ts): the same events, the same transcript
// messages, the same permission cards and guest gate. CLI mode runs the agent's own terminal app in tmux, in the same
// c-<id> session Claude's CLI uses. Today those are OpenCode (opencode.ts), Codex (codex.ts) and Antigravity
// (antigravity.ts); another ACP agent is another entry in AGENTS.
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { notFound, PROTOCOL_VERSION, Rpc, Transcriber, type ToolCall, type Usage } from './acp.ts'
import {
  cliSession, ensureStorage, IDLE_CLOSE_MS, memoryOf, pageOf, PLUGIN_DIR, PROFILE_RE, forget, profileNames, setupTailnet, systemAppend, teardownTailnet, took, tookAlready, validate,
  type From, type Guest, type HistoryMessage, type Launch, type Pending, type Status, type Took,
} from './claude.ts'
import * as ledger from './ledger.ts'
import * as compacks from './compacks.ts'
import { claudeMemOn, restoreOn, toolsOf, type MemorySettings } from './memory-mode.ts'
import { searchServer } from './memory.ts'
import { guestMay } from './guest.ts'
import type { PermissionResult } from './sdk.ts'
import { hasSession, tmux } from './tmux.ts'
import * as opencode from './opencode.ts'
import * as codex from './codex.ts'
import * as antigravity from './antigravity.ts'
import { sessionSkills } from './skill-scope.ts'
import * as skills from './skills.ts'

/** What DevDash needs to know about one ACP agent. */
type Agent = {
  name: string
  bin: string
  installed: () => boolean
  version: () => Promise<string | null>
  profileNames: () => string[]
  createProfile: (name: string) => void
  profileEnv: (profile: string) => Record<string, string>
  providers: (profile: string) => Promise<string[]>
  /** Every model a profile can use; without it, the models its sessions reported over ACP. */
  models?: (profile: string) => Promise<string[]>
  /**
   * Env for one session: its rules and MCP servers, its permission mode and folder, and in the CLI how it asks and which
   * session the plugin reports.
   */
  sessionEnv: (o: SessionOptions & { nativeId?: string; permissionMode?: string }) => Record<string, string>
  /**
   * Its terminal app resumes only a conversation it has saved, and it saves a new one only once there is something in
   * it (Codex): one that starts in the CLI is given a title first, which is something, and no prompt.
   */
  cliSavesOnTitle?: boolean
  /**
   * It reads no .claude/skills (Codex, Antigravity): the session's own skills folder goes into its workspace over ACP
   * (skills.ts sessionSkills); `mine`, My skills too (Antigravity; Codex reads them from its own folder).
   */
  skillsFolder?: { mine: boolean }
  /** What session/new and session/load also carry, for an agent that takes DevDash's rules and MCP servers over ACP. */
  sessionParams?: (o: { rules: string; mcp: SessionOptions['mcp'] }) => Record<string, unknown>
  /**
   * Its own mode is part of its gate (Codex, Antigravity): checked, and kept, so a session doesn't run in any other (its
   * own default may ask less than the member chose), and in Plan its edits are refused.
   */
  strictMode?: boolean
  /**
   * It asks only for what its mode doesn't already allow, not about every call (Codex: its sandbox and the project's own
   * rules decide the rest). So in Plan whatever it asks is refused, and it takes no teammate's turn: the guest gate
   * wouldn't see most calls.
   */
  asksBeyondMode?: boolean
  /** false: not used for DevDash's own one-off jobs (complete), unless the member opened it to automations: Antigravity's terms; Codex can't be kept to no tools. */
  oneOffs?: false
  acpArgs: string[]
  /** Its terminal app on the same session; `o`: the session's rules, tools, mode and folder, for an app that takes them as flags. None: no CLI mode. */
  cliArgs?: (nativeId: string, o?: SessionOptions) => string[]
  loginArgs: (target: string | null) => string[]
  /** Its sign-ins by kind (login: any provider), as the integration each opens. */
  signIns: Record<string, string | null>
  modeFor: (permissionMode: string) => string
  /** Its commands before a session reports its own. */
  commands: Command[]
  /**
   * Its plan limits as ACP quota pools: 'acp', asked over ACP's quota/status (Codex); a function, read its own way
   * (Antigravity's `agy usage`). None: it reports none (OpenCode: each provider bills its own way).
   */
  limits?: 'acp' | ((profile: string) => Promise<Pool[]>)
  /**
   * A failure the member can act on, said plainly (else null): from an error it answered with, or (`reply`) a reply
   * that is only its own error line.
   */
  explain?: (text: string, reply?: boolean) => string | null
  /** Something about this server that stops its sessions, for Agent setup (Antigravity: Google blocks the location). */
  blocked?: () => { country: string | null; at: string } | null
  /** Whether its own sandbox runs commands on this server, for Agent setup (Codex). */
  sandbox?: () => Promise<boolean | null>
}
/** ACP's quota pools (unstable quota/status), as agents report them: every value optional, none made up. */
type Pool = {
  poolId: string; label?: string | null; state?: string | null
  meters: { meterId: string; label?: string | null; usedPercent?: number | null; window?: string | null; resetsAt?: string | null; status?: string | null }[]
}
type Command = { name: string; description: string; argumentHint?: string }
type SessionOptions = Parameters<typeof opencode.config>[0] & { cwd?: string; profile?: string; fullContext?: boolean }

export const AGENTS: Record<string, Agent> = {
  opencode: {
    name: 'OpenCode', bin: opencode.OPENCODE_BIN, installed: opencode.installed, version: opencode.version,
    profileNames: opencode.profileNames, createProfile: opencode.createProfile, profileEnv: opencode.profileEnv,
    providers: opencode.providers, models: opencode.models,
    sessionEnv: ({ nativeId, ...o }) => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify(opencode.config(o)), ...(nativeId ? { DEVDASH_OPENCODE_SESSION: nativeId } : {}) }),
    acpArgs: opencode.acpArgs, cliArgs: opencode.cliArgs, loginArgs: opencode.loginArgs, signIns: opencode.SIGN_INS, modeFor: opencode.modeFor, commands: opencode.COMMANDS,
  },
  codex: {
    name: 'Codex', bin: codex.CODEX_BIN, installed: codex.installed, version: codex.version,
    profileNames: codex.profileNames, createProfile: codex.createProfile, profileEnv: codex.profileEnv, providers: codex.providers,
    // Its terminal app (cliMode) takes them as flags only: the adapter's env too would double a command line tmux can't take.
    sessionEnv: ({ rulesFile, mcp, permissionMode, cwd, cliMode, profile, fullContext, hideSkills }): Record<string, string> => (cliMode ? {} : { CODEX_CONFIG: JSON.stringify(codex.config({ rulesFile, mcp, cwd, profile, fullContext, hideSkills })), INITIAL_AGENT_MODE: codex.modeFor(permissionMode ?? 'default') }),
    skillsFolder: { mine: false }, cliSavesOnTitle: true, strictMode: true, asksBeyondMode: true, oneOffs: false, limits: 'acp', sandbox: codex.sandboxWorks,
    acpArgs: codex.acpArgs, cliArgs: codex.cliArgs, loginArgs: codex.loginArgs, signIns: codex.SIGN_INS, modeFor: codex.modeFor, commands: codex.COMMANDS,
  },
  // No CLI mode: its terminal app takes neither DevDash's rules and tools nor a mode that asks (`--mode default` isn't one).
  antigravity: {
    name: 'Antigravity', bin: antigravity.AGY_BIN, installed: antigravity.installed, version: antigravity.version,
    profileNames: antigravity.profileNames, createProfile: antigravity.createProfile, profileEnv: antigravity.profileEnv,
    providers: antigravity.providers, sessionEnv: () => ({}), sessionParams: antigravity.sessionParams, skillsFolder: { mine: true }, strictMode: true, oneOffs: false,
    limits: antigravity.limits, explain: antigravity.explain, blocked: antigravity.blocked,
    acpArgs: antigravity.acpArgs, loginArgs: antigravity.loginArgs, signIns: antigravity.SIGN_INS, modeFor: antigravity.modeFor, commands: antigravity.COMMANDS,
  },
}
export const isAcp = (harness: unknown): harness is string => typeof harness === 'string' && Object.hasOwn(AGENTS, harness)
/** The session's own skills folder (skills.ts sessionSkills), for an agent that takes one; null if none or it failed. */
const skillsFolder = (agent: Agent, dir: string, cwd: string, hide: string[] | undefined) => (agent.skillsFolder
  ? skills.sessionSkills(join(dir, 'skills'), cwd, agent.skillsFolder.mine, hide ?? []).catch((err: Error) => { console.error('skills:', err.message); return null })
  : Promise.resolve(null))
const agentOf = (harness: string) => {
  const a = AGENTS[harness]
  if (!a) throw new Error(`Unknown agent: ${harness}`)
  if (!a.installed()) throw new Error(`${a.name} isn't installed on this server yet. An admin can install it from the Server page.`)
  return a
}

let emit: (ev: Record<string, unknown>) => void = () => {}
export const setEmitter = (fn: typeof emit) => { emit = fn }

type Config = { id: string; category?: string; currentValue?: string; options?: { value: string; name?: string; description?: string }[] }
type Modes = { currentModeId?: string; availableModes?: { id: string; name?: string }[] }
type Chat = {
  launch: Launch; agent: Agent; child: ChildProcess; rpc: Rpc; sessionId: string; t: Transcriber
  /** A child session's (subagent's) own transcriber, nested under the Task step that started it. */
  children: Map<string, Transcriber>
  status: Status; pending: Map<string, Pending>; guest: Guest | null; lastActive: number
  queue: { content: unknown[]; uuid: string; guest: boolean; owner: boolean }[]; turn: boolean; lastTaken: number
  /** Someone other than the owner wrote in the turn running now: the owner's own words stay out of it (ledger.ts). */
  teammate: boolean
  /** The memory it started with (claude.ts memoryOf). */
  mem: MemorySettings
  /** The context last reported (a fall shows a compaction), the last compaction seen, and Codex's compaction steps running. */
  ctx: number | null; compactedAt: number; compactedHow: string; compactSteps: Set<string>
  /** The session's total cost so far (the agent reports it), its context, and its config options (model, mode). */
  cost: number | null; model: string | null; config: Config[]; fresh: boolean; mcpNames: string[]
  /** ACP's session modes, for an agent that reports its mode there rather than as a config option. */
  modes: Modes | null
  replay: Record<string, unknown>[] | null
  /** Set while DevDash stops it: the turn it cuts short ends as stopped, not as an error. */
  stopping: boolean
  /** What "Always allow" covers in this session (alwaysKey). */
  /** The commands it has (its own report, else the agent's built-ins). */
  commands: Command[]
  always: Set<string>
  /** The effort levels last reported for its model, to report only changes. */
  effortsSent?: string
  /** It answers ACP's quota/status (its initialize said so). */
  quota: boolean
  /** When it started, and whether a turn failed for want of a sign-in: it read its login once, then (retire). */
  startedAt: number; authFailed: boolean
  /** A turn its thread took by itself, no prompt started it (Codex's /goal going on): since when, and whether it was stopped. */
  followUp: { at: number; cancelled: boolean; error?: string } | null
  childTranscriber: (sessionId: string, parent?: string) => Transcriber
  done: Promise<void>
}
const chats = new Map<string, Chat>()
export const has = (id: string) => chats.has(id)

const DIR = () => join(homedir(), '.local', 'share', 'devdash', 'sessions')
const transcriptFile = (id: string) => join(DIR(), `${id}.jsonl`)

/** Every message of a session, as DevDash keeps it: the agent's own storage is its business, this is ours. */
function readTranscript(id: string): (HistoryMessage & { timestamp?: string })[] {
  const file = transcriptFile(id)
  if (!existsSync(file)) return []
  const out: (HistoryMessage & { timestamp?: string })[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue
    // A hard reboot leaves the writes it lost as NULs, glued to the front of the next line written: that line is good.
    try { out.push(JSON.parse(line.replace(/^\0+/, ''))) } catch { /* a line being written */ }
  }
  return out
}
const AGENT_NAMES: Record<string, string> = { opencode: 'OpenCode', codex: 'Codex', antigravity: 'Antigravity' }
/**
 * Each line says its folder, agent and session, as Claude Code's say theirs: Compacks reads them (the project its pins
 * belong to, the session its pack and pins are kept under).
 */
function keep(l: Pick<Launch, 'id' | 'cwd' | 'harness'>, msgs: Record<string, unknown>[]) {
  if (!msgs.length) return
  mkdirSync(DIR(), { recursive: true, mode: 0o700 })
  const at = new Date().toISOString()
  const agent = AGENT_NAMES[l.harness ?? ''] ?? l.harness ?? null
  // The folder first: Compacks' search across sessions finds a transcript by its folder in the file's first 16 KB.
  appendFileSync(transcriptFile(l.id), msgs.map((m) => {
    const where = { cwd: m.cwd ?? l.cwd, sessionId: m.sessionId ?? l.id }
    return `${JSON.stringify({ ...where, ...m, ...where, timestamp: m.timestamp ?? at, agent: m.agent ?? agent })}\n`
  }).join(''), { mode: 0o600 })
}

/** A user message that is the person's own prompt (not a tool result). */
const isPrompt = (m: { type?: string; isSynthetic?: boolean; message?: { content?: unknown } }) =>
  m.type === 'user' && !m.isSynthetic && Array.isArray(m.message?.content) && !(m.message!.content as { type?: string }[]).some((b) => b.type === 'tool_result')

/**
 * What a replayed session has that DevDash's transcript doesn't: the turns typed in the agent's own terminal app. Ours
 * has the first `k` prompts; everything in the replay from its (k+1)-th prompt on is new. Pure, so it is unit-tested.
 */
export function newFromReplay<T extends { type?: string; message?: { content?: unknown } }>(ours: T[], replay: T[]): T[] {
  const k = ours.filter(isPrompt).length
  let seen = 0
  const i = replay.findIndex((m) => isPrompt(m) && ++seen > k)
  return i < 0 ? [] : replay.slice(i)
}

function setStatus(c: Chat | undefined, id: string, status: Status, detail?: string) {
  if (c) {
    if (c.status === status && !detail) return
    c.status = status
  }
  emit({ ev: 'claude.status', id, status, ...(detail ? { detail } : {}) })
}

/** ACP prompt content from the Claude-shaped blocks the server sends: text, images, attached documents. */
export function toPrompt(content: unknown[]): Record<string, unknown>[] {
  return content.flatMap((b): Record<string, unknown>[] => {
    const x = b as { type?: string; text?: string; title?: string; source?: { type?: string; media_type?: string; data?: string } }
    if (x.type === 'text' && x.text) return [{ type: 'text', text: x.text }]
    if (x.type === 'image' && x.source?.type === 'base64') return [{ type: 'image', mimeType: x.source.media_type, data: x.source.data }]
    if (x.type === 'document' && x.source?.data) {
      const uri = `file:///${encodeURIComponent(x.title ?? 'attachment')}`
      return [{ type: 'resource', resource: x.source.type === 'text' ? { uri, mimeType: 'text/plain', text: x.source.data } : { uri, mimeType: x.source.media_type, blob: x.source.data } }]
    }
    return []
  })
}

/**
 * A prompt that names one of the session's commands ("/review src/auth.ts"), as the transcript text Claude Code writes
 * for a command, which the web shows as one; null for anything else. Pure, so it is unit-tested.
 */
export function commandText(content: unknown[], commands: { name: string }[]): unknown[] | null {
  const texts = content.filter((b) => (b as { type?: string }).type === 'text')
  if (texts.length !== 1 || content.length !== 1) return null
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(((texts[0] as { text?: string }).text ?? '').trim())
  if (!m || !commands.some((x) => x.name === m[1])) return null
  return [{ type: 'text', text: `<command-name>/${m[1]}</command-name>\n<command-args>${m[2]?.trim() ?? ''}</command-args>` }]
}

/**
 * A teammate's message never runs a command: a custom command can run shell blocks outside the agent's permission
 * flow, so the guest gate would never see them. A prompt starting with "/" runs one, so theirs never starts with it.
 * (The server already puts its note about the teammate first; this keeps it so whatever comes first.)
 */
export function notACommand(prompt: Record<string, unknown>[]): Record<string, unknown>[] {
  const first = prompt[0] as { type?: string; text?: string } | undefined
  return first?.type === 'text' && first.text?.trimStart().startsWith('/') ? [{ type: 'text', text: 'A teammate wrote:' }, ...prompt] : prompt
}

/**
 * What runs without asking in each permission mode, like Claude Code's: reads always, edits in Accept edits, all in
 * Bypass. DevDash's tools too, except the personal agent's that reach past its own conversation (other sessions, its
 * schedules): those ask, as they do in Claude Code.
 */
const READS = new Set(['Read', 'Grep', 'Glob', 'LS', 'TodoWrite', 'WebSearch', 'Task', 'skill', 'Skill'])
const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'patch', 'apply_patch'])
const REACHES = /^mcp__plugin_devdash_devdash__(net_|session_(create|send|stop|settings|archive)$|schedule_(create|update|delete)$|skill_(update|remove)$)/
export function autoAllowed(mode: string, tool: string) {
  if (mode === 'bypassPermissions') return true
  if (READS.has(tool) || tool.startsWith('mcp__plugin_devdash_devdash__') && !REACHES.test(tool)) return true
  return mode === 'acceptEdits' && EDITS.has(tool)
}

/**
 * OpenCode's question form (elicitation/create) as Claude Code's AskUserQuestion, so the same card asks it, and the
 * card's answers ({question: "label, label" | typed text}) back as the form's content. Pure, so they are unit-tested.
 */
type Form = { properties?: Record<string, { type?: string; title?: string; description?: string; oneOf?: { const: string; title?: string; description?: string }[]; items?: { anyOf?: { const: string; title?: string; description?: string }[]; oneOf?: { const: string; title?: string; description?: string }[] } }> }
export function formQuestions(schema: Form, message?: string) {
  const props = schema.properties ?? {}
  return Object.entries(props).filter(([k]) => !k.endsWith('_custom')).map(([key, p]) => {
    const choices = p.oneOf ?? p.items?.anyOf ?? p.items?.oneOf ?? []
    return {
      key, question: p.description || p.title || message || key, header: p.title, multiSelect: p.type === 'array',
      options: choices.map((o) => ({ label: o.title ?? o.const, description: o.description, value: o.const })),
    }
  })
}
export function formAnswer(qs: ReturnType<typeof formQuestions>, answers: Record<string, string>, schema: Form) {
  const content: Record<string, unknown> = {}
  for (const q of qs) {
    // Without the note autopilot or Hamasa add to an answer ("Bun (answered by Autopilot for Ann, by their rules: …)"):
    // the form takes only its own labels. The reason can hold ")" and ", ", so the note runs to the end.
    const said = (answers[q.question] ?? '').replace(/ \(answered by [\s\S]*$/, '').trim()
    const byLabel = new Map(q.options.map((o) => [o.label, o.value]))
    const parts = q.multiSelect ? said.split(', ') : [said]
    const picked = parts.map((p) => byLabel.get(p)).filter((v): v is string => !!v)
    const typed = picked.length === parts.length ? '' : said
    if (q.multiSelect) content[q.key] = picked
    else if (picked[0]) content[q.key] = picked[0]
    if (typed && schema.properties?.[`${q.key}_custom`]) content[`${q.key}_custom`] = typed
    else if (typed && !q.options.length) content[q.key] = typed
  }
  return content
}

/**
 * DevDash's MCP server for a session, its memory tools as the member chose (DEVDASH_MEMORY), and claude-mem's
 * read-only recall when their memory includes claude-mem and it's installed (it records only in Claude Code).
 */
export function sessionMcp(l: Pick<Launch, 'id' | 'harness' | 'openToOthers'>, mem: MemorySettings, claudeMem: () => ReturnType<typeof searchServer> = () => searchServer(profileNames())) {
  const mcp: Parameters<Agent['sessionEnv']>[0]['mcp'] = {
    devdash: { type: 'local', command: [process.execPath, join(PLUGIN_DIR, 'mcp', 'devdash.mjs')], environment: { DEVDASH_AGENT_SOCKET: process.env.DEVDASH_AGENT_SOCKET ?? '', DEVDASH_SESSION_ID: l.id, DEVDASH_MEMORY: toolsOf(mem) } },
  }
  // Not where a teammate's turn runs past the guest gate (an agent that asks only beyond its mode, opened to them):
  // claude-mem holds the owner's own memory. Elsewhere its filter asks the agent before each call, and refuses in a
  // teammate's turn (compacks.ts tool).
  const cm = claudeMemOn(mem) && !(AGENTS[l.harness ?? '']?.asksBeyondMode && l.openToOthers) ? claudeMem() : null
  if (cm) mcp['claude-mem'] = { type: 'local', command: cm.command, environment: { ...cm.env, DEVDASH_AGENT_SOCKET: process.env.DEVDASH_AGENT_SOCKET ?? '', DEVDASH_SESSION_ID: l.id } }
  return mcp
}

async function startChat(l: Launch): Promise<Chat> {
  validate(l)
  const agent = agentOf(l.harness!)
  await ensureStorage(l)
  const tn = await setupTailnet(l).catch((err: Error) => { console.error(`[${l.id.slice(0, 8)}] tailnet:`, err.message); return null })
  // DevDash's rules for the session, read by the agent as instructions; rewritten at every start (they change with sharing).
  const dir = join(homedir(), '.cache', 'devdash', 'sessions', l.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const rulesFile = join(dir, 'devdash-rules.md')
  const rules = systemAppend(l)
  writeFileSync(rulesFile, rules, { mode: 0o600 })
  const mcp = sessionMcp(l, memoryOf(l))
  for (const [name, s] of Object.entries(tn?.mcpServers ?? {})) mcp[name] = { type: 'remote', url: (s as { url: string }).url }
  const hideSkills = (await sessionSkills(l.cwd).catch(() => null))?.hide
  const skillsDir = await skillsFolder(agent, dir, l.cwd, hideSkills)
  const params = { ...(agent.sessionParams?.({ rules, mcp }) ?? { mcpServers: [] }), ...(skillsDir ? { additionalDirectories: [skillsDir] } : {}) }
  const child = spawn(agent.bin, agent.acpArgs, {
    cwd: l.cwd,
    env: { ...process.env, ...agent.profileEnv(l.profile), DEVDASH_SESSION_ID: l.id, ...(tn?.env ?? {}), ...agent.sessionEnv({ rulesFile, mcp, hideSkills, permissionMode: l.permissionMode, cwd: l.cwd, profile: l.profile, fullContext: l.fullContext }) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stderr!.on('data', (d: Buffer) => console.error(`[${l.id.slice(0, 8)}] ${d.toString().trimEnd().slice(0, 2000)}`))
  let c: Chat | undefined
  const rpc = new Rpc(child, {
    notify: (method, params) => {
      if (c && method === 'session/update') update(c, params)
      // Its plan limits changed (Codex: after each model call): the next look at Usage needs no process of its own.
      if (method === 'quota/status_update' && Array.isArray(params.pools)) limitsCache.set(`${l.harness}:${l.profile}`, { at: Date.now(), pools: params.pools as Pool[] })
    },
    request: async (method, params) => {
      if (!c) throw new Error('not ready')
      if (method === 'session/request_permission') return permission(c, params)
      if (method === 'elicitation/create') return question(c, params)
      throw notFound(method)
    },
  })
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)))
  const failed = (err: Error) => {
    child.kill()
    teardownTailnet(l.id)
    throw new Error(`${agent.name} didn't start: ${withSignIn(err.message)}`)
  }
  const init = await Promise.race([
    rpc.request<{ agentCapabilities?: { loadSession?: boolean; quota?: object } }>('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
      clientInfo: { name: 'DevDash', version: '1' },
    }),
    exited.then((code) => Promise.reject(new Error(`it exited (${code})`))),
  ]).catch(failed)

  const t = (sessionId: string, parent?: string) => new Transcriber((msg, live) => {
    if (!c) return
    if (c.replay) return void (!live && c.replay.push(msg))
    if (!parent) watchCompaction(c, msg)
    // Results aren't kept: the server saves each turn's numbers and puts them back in the history itself.
    if (!live && msg.type !== 'result') keep(l, [msg])
    c.lastActive = Date.now()
    emit({ ev: 'claude.msg', id: l.id, msg })
  }, { model: () => c?.model ?? null, mcpServers: Object.keys(mcp), sessionId, explain: (text) => agent.explain?.(text, true) ?? null, ...(parent ? { parent } : {}) })
  c = {
    launch: { ...l, started: true }, agent, child, rpc, sessionId: l.nativeId ?? '', t: t(l.nativeId ?? ''), children: new Map(),
    status: 'idle', pending: new Map(), guest: null, lastActive: Date.now(), queue: [], turn: false, lastTaken: 0,
    cost: null, model: l.model ?? null, config: [], fresh: !l.started, mcpNames: Object.keys(mcp), modes: null, replay: null, stopping: false, always: loadAlways(l.id), commands: agent.commands,
    quota: !!init.agentCapabilities?.quota, startedAt: Date.now(), authFailed: false, followUp: null,
    teammate: false, mem: memoryOf(l), ctx: null, compactedAt: 0, compactedHow: '', compactSteps: new Set(),
    childTranscriber: t, done: exited.then(() => {}),
  }
  const chat = c

  // An existing session: load it, which replays it. What the agent's terminal app added since is added to ours.
  let opened: { sessionId?: string; configOptions?: Config[]; modes?: Modes }
  if (l.nativeId) {
    // Never a new conversation in its place (another account, a deleted thread, a sign-in gone): the message would go
    // there without what came before. Nothing is sent; the owner retries, or starts a new conversation (nativeId null).
    const reopenFailed = (err: Error) => {
      child.kill()
      teardownTailnet(l.id)
      throw Object.assign(new Error(`${agent.name} couldn't reopen the earlier conversation: ${withSignIn(err.message)}`), { code: 'reopen_failed' })
    }
    if (!init.agentCapabilities?.loadSession) reopenFailed(new Error("it can't load a saved conversation."))
    chat.replay = []
    opened = await rpc.request<{ configOptions?: Config[]; modes?: Modes }>('session/load', { sessionId: l.nativeId, cwd: l.cwd, ...params }).catch(reopenFailed)
    chat.t.flush()
    const extra = newFromReplay(readTranscript(l.id), chat.replay as HistoryMessage[])
    chat.replay = null
    keep(l, extra as unknown as Record<string, unknown>[])
    chat.t = t(l.nativeId) // the live turns start from a clean slate, not the replay's
  } else {
    opened = await rpc.request<{ sessionId: string; configOptions?: Config[]; modes?: Modes }>('session/new', { cwd: l.cwd, ...params }).catch(failed)
    chat.sessionId = opened.sessionId!
    chat.t = t(chat.sessionId)
    emit({ ev: 'claude.native', id: l.id, nativeId: chat.sessionId })
    if (l.started) {
      // The owner chose a new conversation after the earlier one couldn't be reopened: say so where it continues.
      const text = `${agent.name} starts a new conversation from here, without the earlier messages.`
      keep(l, [{ type: 'user', uuid: randomUUID(), isSynthetic: true, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } }])
    }
  }
  chat.config = opened.configOptions ?? []
  chat.modes = opened.modes ?? null
  remember(chat, chat.sessionId !== l.nativeId)
  await startOptions(chat, l)
  await applyMode(chat).catch(failed)
  chats.set(l.id, chat)
  void chat.done.then(() => closed(chat))
  return chat
}

const option = (c: Chat, category: string) => c.config.find((o) => o.category === category)
/** Effort is the model's own levels (OpenCode calls them variants: "high", "max", "minimal"…, and "default"). */
const levelsOf = (c: Chat) => (option(c, 'thought_level')?.options ?? []).map((x) => x.value).filter((v) => v !== 'default')
const FAST = 'fast-mode' // Codex's, on models with a fast tier: "on" or "off"
/**
 * Model, effort and fast mode as the session's settings say, before its first prompt. Nothing here stops it: a choice
 * the agent won't take is said, and dropped (the server forgets it too).
 */
async function startOptions(c: Chat, l: Launch) {
  const dropped: Record<string, null> = {}
  const say = (err: Error) => emit({ ev: 'claude.status', id: l.id, status: c.status, detail: err.message.slice(0, 300) })
  // A loaded session runs on what it ran on last: Default and Auto are the agent's own again (when it has said what they are).
  await applyModel(c, l.model ?? null).catch((err: Error) => { if (l.model) { say(err); dropped.model = null } })
  if (l.effort) await applyEffort(c, l.effort).catch(async (err: Error) => { say(err); dropped.effort = null; await autoEffort(c).catch(() => {}) })
  else if (c.sessionId === l.nativeId) await autoEffort(c).catch(() => {})
  // A model without fast mode keeps the choice for one that has it.
  if (l.fast && c.config.some((x) => x.id === FAST)) await applyFast(c, true).catch(say)
  c.launch = { ...c.launch, ...dropped }
  reportEfforts(c, dropped)
}
/** `model` null: the agent's own default, the one its fresh sessions start on. Throws unless the agent took it. */
async function applyModel(c: Chat, model: string | null) {
  const o = option(c, 'model')
  if (o?.currentValue) c.model = o.currentValue
  const want = model ?? known(c).model
  if (!o || !want || want === o.currentValue) {
    if (model && !o) throw new Error(`${c.agent.name} doesn't let DevDash choose its model.`)
    if (!want && o) throw new Error(`${c.agent.name} hasn't said which model is its default yet. It does when one of your sessions starts fresh.`)
    return
  }
  await setConfig(c, o.id, want).catch((err: Error) => { throw new Error(`Model ${want} isn't available: ${err.message}`) })
  const now = option(c, 'model')?.currentValue
  if (now) c.model = now
  if (now !== want) throw new Error(`${c.agent.name} stayed on ${now ?? 'its model'}: it didn't take ${want}.`)
}
/** A level of this model, confirmed: throws (with the levels it has) when the agent doesn't take it. */
async function applyEffort(c: Chat, effort: string) {
  const o = option(c, 'thought_level')
  const levels = levelsOf(c)
  if (!o) throw new Error(`${c.model ?? 'This model'} has no separate effort control in ${c.agent.name}.`)
  if (!levels.includes(effort)) throw new Error(`${effort} isn't one of ${c.model ?? 'this model'}'s effort levels. Choose ${levels.join(', ')} or Auto.`)
  if (o.currentValue === effort) return
  await setConfig(c, o.id, effort).catch((err: Error) => { throw new Error(`${c.agent.name} didn't take effort ${effort}: ${err.message}`) })
  const now = option(c, 'thought_level')?.currentValue
  if (now !== effort) throw new Error(`${c.agent.name} stayed on ${now ?? 'its own'} effort: it didn't take ${effort}.`)
}
/**
 * Auto: the level the agent picks itself. OpenCode has a "default" variant. Others have none, so it is the level a fresh
 * session starts on (known()), carried to this model the way the agent carries it when the model changes: its own
 * model at its own level, then back to this one. Throws when that isn't known yet.
 */
async function autoEffort(c: Chat) {
  const o = option(c, 'thought_level')
  if (!o) return
  if (o.options?.some((x) => x.value === 'default')) {
    if (o.currentValue !== 'default') await setConfig(c, o.id, 'default')
    return
  }
  const k = known(c)
  const m = option(c, 'model')
  if (!k.model || !k.effort) throw new Error(`${c.agent.name} hasn't said what its own effort level is yet. It does when one of your sessions starts fresh.`)
  const model = c.model
  if (model && model !== k.model && m) await setConfig(c, m.id, k.model)
  if (option(c, 'thought_level')?.currentValue !== k.effort) await setConfig(c, o.id, k.effort)
  if (model && model !== k.model && m) await setConfig(c, m.id, model)
  if (option(c, 'model')?.currentValue !== (model ?? k.model)) throw new Error(`${c.agent.name} didn't go back to ${model}.`)
}
/** After the model changed: the chosen level if this model has it, else Auto (and the choice is dropped). */
async function keepEffort(c: Chat, dropped: Record<string, null>) {
  const e = c.launch.effort
  if (e && levelsOf(c).includes(e)) return applyEffort(c, e)
  if (e) dropped.effort = null
  await autoEffort(c).catch((err: Error) => emit({ ev: 'claude.status', id: c.launch.id, status: c.status, detail: err.message.slice(0, 300) }))
}
async function applyFast(c: Chat, on: boolean) {
  const o = c.config.find((x) => x.id === FAST)
  if (!o) {
    if (on) throw new Error(`${c.model ?? 'This model'} has no fast mode in ${c.agent.name}.`)
    return
  }
  const want = on ? 'on' : 'off'
  if (String(o.currentValue) !== want) await setConfig(c, o.id, want).catch((err: Error) => { throw new Error(`${c.agent.name} didn't turn fast mode ${want}: ${err.message}`) })
  if (String(c.config.find((x) => x.id === FAST)?.currentValue) !== want) throw new Error(`${c.agent.name} didn't turn fast mode ${want}.`)
}
/**
 * What it runs on, for the server: the current model's effort levels, and its fast mode ("on", "off"; null: this model
 * has none). `dropped`: choices it couldn't take, which the session forgets.
 */
function reportEfforts(c: Chat, dropped: Record<string, null> = {}) {
  const efforts = levelsOf(c)
  const f = c.config.find((x) => x.id === FAST)?.currentValue
  const fast = f === undefined ? null : String(f) === 'on' || String(f) === 'true' ? 'on' : 'off'
  const key = JSON.stringify([efforts, fast])
  if (key === c.effortsSent && !Object.keys(dropped).length) return
  c.effortsSent = key
  emit({ ev: 'claude.efforts', id: c.launch.id, efforts, fast, ...dropped })
}
/** The agent's mode: a config option (OpenCode), else ACP's session modes. */
const modeOf = (c: Chat) => option(c, 'mode')?.currentValue ?? c.modes?.currentModeId
async function applyMode(c: Chat) {
  const o = option(c, 'mode')
  const want = c.agent.modeFor(c.launch.permissionMode)
  if (o) {
    // Codex's adapter groups its options when the member has permission profiles of their own.
    const offered = (o.options ?? []).flatMap((x) => (x as { options?: { value: string }[] }).options ?? [x])
    if (o.currentValue !== want && offered.some((x) => x.value === want)) await setConfig(c, o.id, want).catch(() => {})
  } else if (c.modes?.currentModeId !== want && (c.modes ? c.modes.availableModes?.some((m) => m.id === want) : c.agent.strictMode)) {
    // A strict agent that said nothing of its modes (a reloaded session may not) is asked anyway: its yes is the answer.
    await c.rpc.request('session/set_mode', { sessionId: c.sessionId, modeId: want }).then(() => { c.modes = { ...c.modes, currentModeId: want } }, () => {})
  }
  // Codex plans in its own Plan collaboration mode too.
  const collab = option(c, 'collaboration_mode')
  const plan = c.launch.permissionMode === 'plan' ? 'plan' : 'default'
  if (collab && collab.currentValue !== plan) await setConfig(c, collab.id, plan).catch(() => {})
  if (c.agent.strictMode && modeOf(c) !== want) {
    throw new Error(`it couldn't be put in its ${want} mode, which this session's permissions need (it was in ${modeOf(c) ?? 'no mode it said'}).`)
  }
}
/** A strict agent that changed its own mode (or was changed elsewhere) goes back to the session's, or stops. */
function keepMode(c: Chat) {
  if (!c.agent.strictMode || c.replay || modeOf(c) === c.agent.modeFor(c.launch.permissionMode)) return
  void applyMode(c).catch((err: Error) => {
    setStatus(c, c.launch.id, 'error', `${c.agent.name} stopped: ${err.message}`.slice(0, 300))
    void stopChat(c)
  })
}
/**
 * The models a session of an agent without a model list reported, for its profile's model picker. Kept in the member's
 * home, so the picker has them before the agent's first session after a restart too.
 */
const modelsFile = () => join(homedir(), '.local', 'share', 'devdash', 'agent-models.json')
let reportedModels: Map<string, NonNullable<Config['options']>> | null = null
function reported() {
  if (!reportedModels) {
    try { reportedModels = new Map(Object.entries(JSON.parse(readFileSync(modelsFile(), 'utf8')) as Record<string, NonNullable<Config['options']>>)) } catch { reportedModels = new Map() }
  }
  return reportedModels
}
/** `fresh`: it just started a new session, on the agent's own model and effort, before DevDash changed either. */
function remember(c: Chat, fresh = false) {
  rememberEfforts(c, fresh)
  const models = option(c, 'model')?.options
  const key = `${c.launch.harness}:${c.launch.profile}`
  if (c.agent.models || !models?.length || JSON.stringify(reported().get(key)) === JSON.stringify(models)) return
  reported().set(key, models)
  mkdirSync(join(homedir(), '.local', 'share', 'devdash'), { recursive: true, mode: 0o700 })
  writeFileSync(modelsFile(), JSON.stringify(Object.fromEntries(reported())), { mode: 0o600 })
}
/**
 * Per profile of an agent, what its sessions said: each model's effort levels ([]: no separate control), for the
 * pickers before a session runs; and the model and level a fresh session starts on, which Default and Auto go back to.
 * Agents report levels only for the model a session is on, so a model none of the member's sessions ran isn't known.
 */
type Known = { model?: string; effort?: string | null; efforts: Record<string, string[]> }
const effortsFile = () => join(homedir(), '.local', 'share', 'devdash', 'agent-efforts.json')
let knownAll: Record<string, Known> | null = null
function knownOf(key: string): Known {
  if (!knownAll) {
    try { knownAll = JSON.parse(readFileSync(effortsFile(), 'utf8')) as Record<string, Known> } catch { knownAll = {} }
  }
  return (knownAll[key] ??= { efforts: {} })
}
const known = (c: Chat) => knownOf(`${c.launch.harness}:${c.launch.profile}`)
function rememberEfforts(c: Chat, fresh: boolean) {
  const k = known(c)
  const before = JSON.stringify(k)
  const model = option(c, 'model')?.currentValue
  if (model) k.efforts[model] = levelsOf(c)
  if (fresh && model) Object.assign(k, { model, effort: option(c, 'thought_level')?.currentValue ?? null })
  if (JSON.stringify(k) === before) return
  mkdirSync(join(homedir(), '.local', 'share', 'devdash'), { recursive: true, mode: 0o700 })
  writeFileSync(effortsFile(), JSON.stringify(knownAll), { mode: 0o600 })
}
async function setConfig(c: Chat, configId: string, value: string) {
  const r = await c.rpc.request<{ configOptions?: Config[] }>('session/set_config_option', { sessionId: c.sessionId, configId, value })
  // An adapter that answers with nothing took it (the ACP schema has it answer with every option).
  c.config = r?.configOptions ?? c.config.map((o) => (o.id === configId ? { ...o, currentValue: value } : o))
  rememberEfforts(c, false)
}

/** The transcriber for an update: the session's own, or a subagent's (child session), nested under its Task step. */
function transcriberFor(c: Chat, u: Record<string, unknown>) {
  const child = ((u._meta ?? {}) as Record<string, { id?: string } | undefined>)['opencode/child-session']?.id
  if (!child) return c.t
  let t = c.children.get(child)
  if (!t) {
    t = c.childTranscriber(child, c.t.claimTask() ?? undefined)
    c.children.set(child, t)
  }
  return t
}

function update(c: Chat, p: Record<string, unknown>) {
  const u = (p.update ?? {}) as Record<string, unknown>
  const id = c.launch.id
  c.lastActive = Date.now()
  // A subagent's own context or compaction isn't the session's (OpenCode's child sessions report through it).
  const child = !!((u._meta ?? {}) as Record<string, unknown>)['opencode/child-session']
  switch (u.sessionUpdate) {
    case 'user_message_chunk': {
      // Only in a replay (the agent's own record of the conversation): DevDash keeps the prompts it sends itself.
      const text = (u.content as { text?: string } | undefined)?.text
      if (c.replay && text) c.t.userText(text, typeof u.messageId === 'string' ? `${u.messageId}` : undefined)
      return
    }
    case 'usage_update': {
      const used = Number(u.used), size = Number(u.size)
      const cost = u.cost as { amount?: number; currency?: string } | undefined
      if (cost?.currency === 'USD' && typeof cost.amount === 'number') c.cost = cost.amount
      if (Number.isFinite(used) && Number.isFinite(size) && size > 0 && !c.replay) {
        emit({ ev: 'claude.context', id, percent: Math.round((used / size) * 100), tokens: used, max: size })
        if (!child && ledger.tokenDrop(c.ctx, used)) compacted(c, 'tokens')
        if (!child) c.ctx = used
      }
      return
    }
    case 'session_info_update': {
      if (typeof u.title === 'string' && u.title.trim() && !c.replay) emit({ ev: 'claude.title', id, title: u.title.trim().slice(0, 120) })
      const meta = (u._meta ?? {}) as Record<string, { error?: { message?: string; willRetry?: boolean }; status?: string; threadStatus?: { type?: string } } | null | undefined>
      const thread = meta.codex?.threadStatus?.type
      if (thread && !c.replay) threadStatus(c, thread)
      // Codex says here what went wrong in a turn no prompt of ours started (its thread going on by itself, a compaction
      // failing in it): unsaid, that turn would end as if it had finished, its open step "failed" with no reason.
      const failed = meta.codex?.error
      if (failed?.message && !c.replay) {
        if (failed.willRetry) setStatus(c, id, 'working', `Retrying: ${failed.message}`.slice(0, 300))
        else if (c.followUp) c.followUp.error = (c.agent.explain?.(failed.message) ?? failed.message).slice(0, 500)
      }
      if ('opencode/retry' in meta && !c.replay) {
        const r = meta['opencode/retry']
        setStatus(c, id, 'working', r ? `Retrying: ${r.error?.message ?? 'the model call failed'}`.slice(0, 300) : undefined)
      }
      if (meta['opencode/compaction']?.status === 'completed' && !child) {
        if (c.replay) {
          c.t.flush()
          c.replay.push({ type: 'system', subtype: 'compact_boundary', uuid: randomUUID() })
        } else compacted(c, 'signal')
      }
      return
    }
    case 'config_option_update':
      if (Array.isArray(u.configOptions)) c.config = u.configOptions as Config[]
      if (option(c, 'model')?.currentValue) c.model = option(c, 'model')!.currentValue!
      reportEfforts(c)
      remember(c)
      keepMode(c)
      return
    case 'current_mode_update':
      if (c.modes && typeof u.currentModeId === 'string') c.modes.currentModeId = u.currentModeId
      keepMode(c)
      return
    case 'available_commands_update':
      // Built-in, the member's and the project's own commands; the composer offers them, a prompt naming one runs it.
      if (Array.isArray(u.availableCommands)) {
        c.commands = (u.availableCommands as { name: string; description?: string; input?: { hint?: string } | null }[]).map((x) => ({
          name: x.name, description: x.description ?? '', ...(x.input?.hint ? { argumentHint: x.input.hint } : {}),
        }))
        commandCache.set(`${c.launch.harness}:${c.launch.profile}`, c.commands)
        // Codex names its skills $name: kept for the Skills page, which shows its own read-only.
        if (c.launch.harness === 'codex') void skills.rememberReported(`codex:${c.launch.profile}`, c.commands.filter((x) => x.name.startsWith('$')), c.launch.id).catch(() => {})
      }
      return
    default:
      transcriberFor(c, u).update(u)
  }
}

/**
 * A compaction: OpenCode says so, Codex's "Compact conversation" step finishes, and for any agent the context falls by
 * over a third (ledger.tokenDrop; Antigravity says nothing else). One compaction counts once: a fall just before or after
 * a signal is the same one, and a signal starts the meter afresh. Its note is where the web shows "Memory restored".
 * The restore itself goes in front of the owner's next message (runTurns): ACP has no hook to answer mid-turn.
 */
export function compacted(c: Pick<Chat, 'launch' | 'ctx' | 'compactedAt' | 'compactedHow' | 't' | 'mem'>, how: 'signal' | 'step' | 'tokens') {
  const now = Date.now()
  if (how !== 'tokens') c.ctx = null
  if (now - c.compactedAt < 120_000 && (how === 'tokens' || c.compactedHow === 'tokens')) return false
  c.compactedAt = now
  c.compactedHow = how
  ledger.compacted(c.launch.id, `${c.launch.harness} ${how}`, restoreOn(c.mem))
  c.t.flush()
  const note = { type: 'system', subtype: 'compact_boundary', uuid: randomUUID() }
  keep(c.launch, [note])
  emit({ ev: 'claude.msg', id: c.launch.id, msg: note })
  return true
}
/** Codex's compaction is a step of its own: started, then finished (its result) without an error. */
function watchCompaction(c: Chat, msg: Record<string, unknown>) {
  const content = (msg.message as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return
  for (const b of content as { type?: string; id?: string; name?: string; tool_use_id?: string; is_error?: boolean }[]) {
    if (b.type === 'tool_use' && b.name === 'Compact conversation' && b.id) c.compactSteps.add(b.id)
    // After the transcriber is done writing this message: the note goes after the step.
    if (b.type === 'tool_result' && c.compactSteps.delete(b.tool_use_id ?? '') && !b.is_error) queueMicrotask(() => compacted(c, 'step'))
  }
}

/**
 * Codex's thread can take a turn of its own after the prompt's ended (a /goal going on): it says so as its status, active
 * then idle, with no prompt to answer. That turn shows as work, and ends as a turn, kept once, when it is idle again.
 * A prompt's own turn is runTurns' to end.
 */
function threadStatus(c: Chat, type: string) {
  if (c.turn) return
  if (type !== 'active') return endFollowUp(c)
  if (c.followUp || c.stopping) return
  c.followUp = { at: Date.now(), cancelled: false }
  setStatus(c, c.launch.id, 'working')
}
function endFollowUp(c: Chat) {
  const f = c.followUp
  if (!f) return
  c.followUp = null
  for (const t of c.children.values()) t.flush()
  c.children.clear()
  if (c.t.said || f.error) c.t.end({ stopReason: f.cancelled ? 'cancelled' : 'end_turn', durationMs: Date.now() - f.at, costUsd: c.cost, fresh: c.fresh, error: f.error })
  if (!c.pending.size && !c.turn) setStatus(c, c.launch.id, 'idle')
}

/**
 * Asks the person (or, for what would use the owner's access in a teammate's turn, the owner) and waits. `always`:
 * the card offers "Always allow" too (the web shows it when there are suggestions).
 */
function ask(c: Chat, toolName: string, input: Record<string, unknown>, o: { askedBy?: Guest; always?: string } = {}) {
  return new Promise<PermissionResult>((resolve) => {
    const requestId = randomUUID()
    const extra = { ...(o.askedBy ? { ownerOnly: true, askedBy: o.askedBy } : {}), ...(o.always ? { suggestions: [{ always: o.always }] } : {}) }
    c.pending.set(requestId, { requestId, toolName, input, resolve, ...extra })
    setStatus(c, c.launch.id, 'waiting')
    emit({ ev: 'claude.permission', id: c.launch.id, requestId, toolName, input, ...extra })
  })
}

/**
 * What "Always allow" covers, like Claude Code's rules: a command by its program and subcommand ("git status", "npm
 * test"), a fetch by its site, anything else by its tool. Pure, so it is unit-tested.
 */
const SUBCOMMANDS = new Set(['git', 'gh', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'deno', 'cargo', 'go', 'pip', 'pip3', 'uv', 'poetry',
  'docker', 'podman', 'kubectl', 'flutter', 'dart', 'gradle', 'mvn', 'make', 'devdash', 'systemctl', 'brew', 'apt', 'apt-get', 'rclone', 'tailscale'])
export function alwaysKey(tool: string, input: Record<string, unknown>) {
  if (tool === 'Bash' && typeof input.command === 'string') {
    const words = input.command.trim().split(/\s+/)
    // A program with subcommands is allowed per subcommand (git status, not all of git); others as a whole.
    const sub = SUBCOMMANDS.has(words[0] ?? '') && words[1] && /^[a-z][\w:.-]*$/i.test(words[1]) ? ` ${words[1]}` : ''
    return `Bash(${words[0] ?? ''}${sub})`
  }
  if (tool === 'WebFetch' && typeof input.url === 'string') {
    try { return `WebFetch(${new URL(input.url).hostname})` } catch { return 'WebFetch' }
  }
  return tool
}
/**
 * DevDash keeps "Always allow" itself, per session (and across its restarts), rather than letting the agent save it:
 * an agent that stops asking would let a teammate's later turn skip the guest gate, which this never does.
 */
const alwaysFile = (id: string) => join(homedir(), '.cache', 'devdash', 'sessions', id, 'always.json')
function loadAlways(id: string): Set<string> {
  try { return new Set(JSON.parse(readFileSync(alwaysFile(id), 'utf8')) as string[]) } catch { return new Set() }
}
function saveAlways(c: Chat, key: string) {
  c.always.add(key)
  mkdirSync(join(homedir(), '.cache', 'devdash', 'sessions', c.launch.id), { recursive: true, mode: 0o700 })
  writeFileSync(alwaysFile(c.launch.id), JSON.stringify([...c.always]), { mode: 0o600 })
}

/**
 * A role's limits (a team role's session): `tools` are the built-in tools it has, `allow` the ones that run without
 * asking; MCP tools aren't limited by `tools`, as in Claude Code. Pure, so it is unit-tested.
 */
export function policyDecision(policy: Launch['toolPolicy'], tool: string, input: Record<string, unknown> = {}): 'deny' | 'allow' | null {
  if (!policy) return null
  if (policy.tools && !tool.startsWith('mcp__') && tool !== 'AskUserQuestion' && !policy.tools.includes(tool)) return 'deny'
  return policy.allow && allowedBy(policy.allow, tool, input) ? 'allow' : null
}

/**
 * Claude Code's allow rules: a tool ("Read"), a whole MCP server ("mcp__plugin_devdash_devdash") or one of its tools, a
 * command by prefix ("Bash(git log:*)") or exactly ("Bash(npm test)"), a fetch by site ("WebFetch(domain:x.com)"). A
 * command with several parts (a pipe, &&, ;) is allowed only when every part is. Pure, so it is unit-tested.
 */
export function allowedBy(rules: string[], tool: string, input: Record<string, unknown>): boolean {
  const parsed = rules.map((r) => /^([\w-]+)(?:\((.*)\))?$/.exec(r.trim())).filter((m): m is RegExpExecArray => !!m)
  if (parsed.some(([, name, spec]) => spec === undefined && (name === tool || (name!.startsWith('mcp__') && tool.startsWith(`${name}__`))))) return true
  const specs = parsed.filter(([, name, spec]) => name === tool && spec !== undefined).map(([, , spec]) => spec!)
  if (!specs.length) return false
  if (tool === 'Bash' && typeof input.command === 'string') {
    const parts = input.command.split(/\s*(?:&&|\|\||;|\|)\s*/).map((p) => p.trim()).filter(Boolean)
    return parts.length > 0 && parts.every((part) => specs.some((s) => (s.endsWith(':*') ? part === s.slice(0, -2) || part.startsWith(`${s.slice(0, -2)} `) : part === s)))
  }
  if (tool === 'WebFetch' && typeof input.url === 'string') {
    let host = ''
    try { host = new URL(input.url).hostname } catch { return false }
    return specs.some((s) => s.startsWith('domain:') && (host === s.slice(7) || host.endsWith(`.${s.slice(7)}`)))
  }
  return false
}

async function permission(c: Chat, p: Record<string, unknown>) {
  const tc = (p.toolCall ?? {}) as ToolCall
  const options = (p.options ?? []) as { optionId: string; kind: string }[]
  const pick = (kind: string) => {
    const o = options.find((x) => x.kind === kind)
    // A refusal it didn't offer is a cancel: never an answer it could take for a yes.
    if (!o && kind.startsWith('reject')) return { outcome: { outcome: 'cancelled' } }
    return { outcome: { outcome: 'selected', optionId: o?.optionId ?? kind } }
  }
  const { name, input, known, kind } = transcriberFor(c, tc as unknown as Record<string, unknown>).describe(tc)
  // A question asks through its form right after (elicitation/create): letting the tool run is what lets it ask.
  if (name === 'AskUserQuestion') return pick('allow_once')
  const l = c.launch
  const policy = policyDecision(l.toolPolicy, name, input)
  if (policy === 'deny') return pick('reject_once')
  // Plan reads and plans: a strict agent's edits (by name, or by ACP kind: edit, delete, move) are refused here too, and
  // so is anything but a read from one that asks only beyond its mode (asksBeyondMode: its asks are to leave Read-only).
  const edits = EDITS.has(name) || ['edit', 'delete', 'move'].includes(kind ?? '')
  if (l.permissionMode === 'plan' && ((c.agent.strictMode && edits) || (c.agent.asksBeyondMode && !autoAllowed('plan', name)))) return pick('reject_once')
  if (c.guest && !guestMay(name, input, {
    cwd: l.cwd, tailnet: !!l.reachTailnet, caps: l.guestCaps, tailnetMcps: (l.tailnetMcps ?? []).map((m) => m.name), sessionId: l.id,
  })) {
    const r = await ask(c, name, input, { askedBy: c.guest })
    return pick(r.behavior === 'allow' ? 'allow_once' : 'reject_once')
  }
  // A strict agent's only from what the call says it does: from a title alone, "Always allow" could cover calls that
  // only share a word.
  const key = known || !c.agent.strictMode ? alwaysKey(name, input) : null
  if (policy === 'allow') return pick('allow_once')
  // "Don't ask" (a team role's shift, which nobody watches): what isn't allowed up front is denied, as in Claude Code.
  if (l.permissionMode === 'dontAsk') return pick('reject_once')
  if (autoAllowed(l.permissionMode, name) || (key && c.always.has(key))) return pick('allow_once')
  const r = await ask(c, name, input, key ? { always: key } : {})
  if (key && r.behavior === 'allow' && r.updatedPermissions?.length) saveAlways(c, key)
  return pick(r.behavior === 'allow' ? 'allow_once' : 'reject_once')
}

async function question(c: Chat, p: Record<string, unknown>) {
  const schema = (p.requestedSchema ?? {}) as Form
  const qs = formQuestions(schema, typeof p.message === 'string' ? p.message : undefined)
  if (!qs.length) return { action: 'decline' }
  const r = await ask(c, 'AskUserQuestion', { questions: qs.map(({ question, header, multiSelect, options }) => ({ question, header, multiSelect, options: options.map(({ label, description }) => ({ label, description })) })) })
  if (r.behavior !== 'allow') return { action: 'decline' }
  const answers = ((r.updatedInput ?? {}).answers ?? {}) as Record<string, string>
  return { action: 'accept', content: formAnswer(qs, answers, schema) }
}

async function runTurns(c: Chat) {
  if (c.turn) return
  c.turn = true
  try {
    while (c.queue.length && !c.rpc.closed) {
      const next = c.queue.shift()!
      c.lastTaken = Date.now()
      emit({ ev: 'claude.taken', id: c.launch.id, uuids: [next.uuid] }) // the server stops keeping it to send again
      setStatus(c, c.launch.id, 'working')
      const started = Date.now()
      if (!next.owner) c.teammate = true
      try {
        const prompt = next.guest ? notACommand(toPrompt(next.content)) : toPrompt(next.content)
        // After a compaction, the owner's next message carries the session's working state (never a teammate's, nor a
        // command, which must stay first). Only in what the agent gets: DevDash's transcript keeps the message as sent.
        const command = !!commandText(next.content, c.commands) || /^\s*\//.test(String(prompt[0]?.text ?? ''))
        if (!restoreOn(c.mem)) ledger.settle(c.launch.id)
        const restore = next.owner && !command && restoreOn(c.mem)
          ? await compacks.restore(c.launch.id, hookTarget(c.launch)).catch((err: Error) => { console.error(`compacks [${c.launch.id.slice(0, 8)}] restore failed:`, err.message); return null }) : null
        if (restore) prompt.unshift({ type: 'text', text: restore.text })
        // A new session's first message: Compacks' memory of this project goes in front (compacks.ts brief).
        const brief = await compacks.brief({ id: c.launch.id, fresh: c.fresh, owner: next.owner, command, content: next.content, mem: c.mem, cwd: c.launch.cwd })
        if (brief) prompt.unshift({ type: 'text', text: brief })
        const r = await c.rpc.request<{ stopReason: string; usage?: Usage }>('session/prompt', { sessionId: c.sessionId, prompt })
        if (restore) delivered(c, restore)
        for (const t of c.children.values()) t.flush()
        c.t.end({ stopReason: r.stopReason, durationMs: Date.now() - started, costUsd: c.cost, usage: r.usage, fresh: c.fresh })
        compacks.afterTurn(hookTarget(c.launch), c.mem) // Compacks keeps the session's pack for the next session's start
      } catch (err) {
        if (c.stopping) return void c.t.end({ stopReason: 'cancelled', durationMs: Date.now() - started, costUsd: c.cost, fresh: c.fresh })
        const msg = (err as Error).message
        if (/auth/i.test(msg)) c.authFailed = true
        c.t.end({ stopReason: 'error', durationMs: Date.now() - started, costUsd: c.cost, error: c.agent.explain?.(msg) ?? withSignIn(msg).slice(0, 500), fresh: c.fresh })
      }
      c.children.clear()
    }
  } finally {
    c.turn = false
    if (!c.pending.size) setStatus(c, c.launch.id, 'idle')
    endGuest(c)
  }
}

/** Signed out (Codex and Antigravity fail at the start, OpenCode in a turn): where the member fixes it. */
const withSignIn = (msg: string) => (/auth/i.test(msg) ? `${msg.replace(/\.?\s*$/, '.')} Sign in, or connect the model's provider, on the Agent setup page.` : msg)

/** A teammate's turn is over once nothing is queued, waiting or running, and well after the last message was taken. */
function endGuest(c: Chat) {
  if (!c.queue.length && !c.pending.size && !c.turn && Date.now() - c.lastTaken > 3000) { c.guest = null; c.teammate = false }
}

/** A restore the agent took (its prompt went through): counted, and its chip kept after the message in our transcript. */
function delivered(c: Chat, r: { n: number; counts: ledger.Counts }) {
  ledger.delivered(c.launch.id, r.n, r.counts, `${c.launch.harness} next message`)
  const chip = { type: 'system', subtype: 'memory_restored', uuid: randomUUID(), counts: r.counts, text: compacks.chipText(r.counts) }
  keep(c.launch, [chip])
  emit({ ev: 'claude.msg', id: c.launch.id, msg: chip })
}

/** For the memory tools (main.ts): an ACP session's transcript (DevDash's own), and whether a teammate's turn is running. */
export function memoryTarget(id: string): compacks.Target | null {
  if (!existsSync(transcriptFile(id))) return null
  const c = chats.get(id)
  // Not running: its launch (and so the member's choice) is gone; a transcript of DevDash's own in this home is theirs.
  return { file: transcriptFile(id), cwd: c?.launch.cwd ?? homedir(), teammate: !!c && (c.teammate || !!c.guest), memory: c?.mem ?? memoryOf({}) }
}
const hookTarget = (l: Launch): compacks.HookTarget => ({ id: l.id, cwd: l.cwd, file: transcriptFile(l.id) })

function closed(c: Chat) {
  const id = c.launch.id
  if (chats.get(id) === c) chats.delete(id)
  teardownTailnet(id)
  for (const p of c.pending.values()) {
    emit({ ev: 'claude.permission_done', id, requestId: p.requestId })
    p.resolve({ behavior: 'deny', message: 'Session closed' })
  }
  c.pending.clear()
  const crashed = c.status === 'working' && !c.stopping
  drop(c, false) // what it hadn't taken goes with it, as before
  if (c.followUp) c.followUp.cancelled ||= c.stopping
  endFollowUp(c)
  if (c.status !== 'idle' || crashed) setStatus(c, id, crashed ? 'error' : 'idle', crashed ? `${c.agent.name} stopped unexpectedly.` : undefined)
  emit({ ev: 'claude.closed', id })
}

// One start/send/stop at a time per session, like claude.ts: a double tap must not start two processes.
const queues = new Map<string, Promise<unknown>>()
function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(id) ?? Promise.resolve()).catch(() => {}).then(fn)
  queues.set(id, next)
  void next.finally(() => { if (queues.get(id) === next) queues.delete(id) }).catch(() => {})
  return next
}

/**
 * An agent reads its sign-in once, when it starts. After a turn failed for want of one, or a new sign-in to its
 * profile, an idle process goes: the next message starts a fresh one on the same conversation. Never one at work or
 * waiting for an answer; the failed message isn't sent again.
 */
const signedIn = new Map<string, number>()
const retire = (c: Chat) => (c.authFailed || (signedIn.get(`${c.launch.harness}:${c.launch.profile}`) ?? 0) > c.startedAt)
  && !c.turn && !c.followUp && !c.pending.size && !c.queue.length

/**
 * What became of it: queued behind a turn, or starting one now (claude.ts Took). `requeue`: the server sends again what
 * was queued when this agent went away, or when it was stopped; DevDash's transcript already shows it then.
 */
export const send = (l: Launch, content: unknown[], uuid: string, guest: Guest | null = null, requeue = false, from: From = {}) => serial(l.id, async (): Promise<Took> => {
  if (tookAlready(l.id, uuid)) return { duplicate: true, queued: !!chats.get(l.id)?.queue.some((q) => q.uuid === uuid) }
  if (await hasSession(cliSession(l.id))) throw new Error('This session is open in the CLI. Switch to Chat to send from here.')
  // Its gate never sees every call, so a teammate's message can't run as the owner (the server doesn't send one either),
  // unless the owner opened this agent to teammates, knowing that (the server's ownerOnly).
  if (guest && AGENTS[l.harness ?? '']?.asksBeyondMode && !l.openToOthers) throw new Error(`Only the owner, and people with full access, can send in a ${AGENTS[l.harness!]!.name} session.`)
  let c = chats.get(l.id)
  if (c && retire(c)) {
    await stopChat(c)
    l = { ...l, nativeId: c.sessionId || l.nativeId, started: true }
    c = undefined
  }
  c ??= await startChat(l)
  endFollowUp(c) // what its thread said by itself before this message is a turn of its own, kept before it
  c.launch = { ...c.launch, guestCaps: l.guestCaps ?? [] }
  if (guest) c.guest = guest
  else if (!c.turn) endGuest(c)
  // A command is kept as Claude Code keeps one, so the conversation shows it as a command, not as words to the model.
  const command = guest ? null : commandText(content, c.commands)
  if (!requeue || !readTranscript(l.id).some((m) => m.uuid === uuid)) keep(l, [{ type: 'user', uuid, parent_tool_use_id: null, message: { role: 'user', content: command ?? content } }])
  const ahead = c.queue.length
  const queued = c.turn || ahead > 0
  const owner = from.owner ?? !guest
  ledger.sent(l.id, uuid, owner)
  c.queue.push({ content, uuid, guest: !!guest, owner })
  took(l.id, uuid)
  c.lastActive = Date.now()
  setStatus(c, l.id, 'working')
  void runTurns(c)
  return { duplicate: false, queued, ahead }
})

export function answer(id: string, requestId: string, result: PermissionResult, by?: { owner?: boolean }) {
  const c = chats.get(id)
  const p = c?.pending.get(requestId)
  if (!c || !p) throw new Error('This request is no longer waiting for an answer.')
  if (p.ownerOnly && !by?.owner) throw new Error(`Only ${c.launch.ownerName ?? 'the owner'} can answer this: it would use their access.`)
  c.pending.delete(requestId)
  p.resolve(result)
  emit({ ev: 'claude.permission_done', id, requestId })
  setStatus(c, id, 'working')
}

/**
 * What it hadn't taken is dropped. `hold` (a person's Stop): the server keeps them, to send again once the session is
 * resumed; otherwise they're gone, and the server forgets them too.
 */
function drop(c: Chat, hold: boolean) {
  const uuids = c.queue.splice(0).map((q) => q.uuid)
  for (const u of uuids) forget(c.launch.id, u)
  if (uuids.length && !hold) emit({ ev: 'claude.taken', id: c.launch.id, uuids })
}

export async function interrupt(id: string, hold = false) {
  const c = chats.get(id)
  if (!c) return
  drop(c, hold)
  if (c.followUp) c.followUp.cancelled = true // it ends when its thread says it stopped
  c.rpc.notify('session/cancel', { sessionId: c.sessionId })
  for (const p of c.pending.values()) {
    emit({ ev: 'claude.permission_done', id, requestId: p.requestId })
    p.resolve({ behavior: 'deny', message: 'Cancelled' })
  }
  c.pending.clear()
}

/**
 * Applied to the running agent and confirmed, or it throws and nothing changes (model, effort and fast mode). false: no
 * process runs, so it applies when the session next starts.
 */
export async function setOption(id: string, key: string, value: string | boolean | string[] | null) {
  const c = chats.get(id)
  if (!c) return false
  if (key === 'guestCaps') c.launch = { ...c.launch, guestCaps: Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [] }
  else if (key === 'model' || key === 'effort' || key === 'fast') {
    const dropped: Record<string, null> = {}
    try {
      if (key === 'model') {
        await applyModel(c, typeof value === 'string' ? value : null)
        c.launch = { ...c.launch, model: typeof value === 'string' ? value : null }
        await keepEffort(c, dropped)
      } else if (key === 'effort') {
        if (typeof value === 'string') await applyEffort(c, value)
        else await autoEffort(c)
        c.launch = { ...c.launch, effort: typeof value === 'string' ? value : null }
      } else {
        await applyFast(c, value === true)
        c.launch = { ...c.launch, fast: value === true }
      }
    } finally {
      c.launch = { ...c.launch, ...dropped }
      reportEfforts(c, dropped)
    }
  }
  else if (key === 'permissionMode' && typeof value === 'string') {
    c.launch = { ...c.launch, permissionMode: value as Launch['permissionMode'] }
    // A strict agent left in its old mode could do more than the new one allows: it stops, and starts in it next time.
    await applyMode(c).catch(async (err: Error) => {
      await stopChat(c)
      throw new Error(`${c.agent.name} stopped: ${err.message}`)
    })
  }
  return true
}

async function stopChat(c: Chat) {
  c.stopping = true
  await interrupt(c.launch.id)
  c.child.stdin?.end() // the agent exits when its input closes
  const gone = await Promise.race([c.done.then(() => true), new Promise((r) => setTimeout(r, 5000, false))])
  if (!gone) c.child.kill('SIGTERM')
  await c.done
  // Its skills folder is copies, rebuilt at the next start: not kept on disk in between.
  rmSync(join(homedir(), '.cache', 'devdash', 'sessions', c.launch.id, 'skills'), { recursive: true, force: true })
}

export const stop = (id: string) => serial(id, async () => {
  const c = chats.get(id)
  if (c) await stopChat(c)
})

/** CLI mode: the agent's own terminal app on the same session, in tmux; the Chat process goes first. */
export const openCli = (l: Launch, cols: number, rows: number) => serial(l.id, async () => {
  validate(l)
  const agent = agentOf(l.harness!)
  const cliArgs = agent.cliArgs
  if (!cliArgs) throw new Error(`${agent.name} sessions have no CLI mode in DevDash: they run in Chat.`)
  let c = chats.get(l.id)
  let nativeId = c?.sessionId || l.nativeId
  // A session that starts in the CLI is created over ACP first, so DevDash knows its id.
  if (!nativeId) {
    const chat = c = await startChat(l)
    nativeId = c.sessionId
    if (agent.cliSavesOnTitle) {
      await c.rpc.request('session/set_title', { sessionId: nativeId, title: l.title?.trim() || basename(l.cwd) || 'DevDash session' }).catch(async (err: Error) => {
        await stopChat(chat)
        throw new Error(`${agent.name} couldn't save the new conversation for its terminal app (${err.message}). Send a first message in Chat, then switch to the CLI.`)
      })
    }
  }
  if (c) await stopChat(c)
  if (await hasSession(cliSession(l.id))) return
  const tn = await setupTailnet(l).catch(() => null)
  const dir = join(homedir(), '.cache', 'devdash', 'sessions', l.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const rulesFile = join(dir, 'devdash-rules.md')
  writeFileSync(rulesFile, systemAppend(l), { mode: 0o600 })
  const mcp = sessionMcp(l, memoryOf(l))
  for (const [name, s] of Object.entries(tn?.mcpServers ?? {})) mcp[name] = { type: 'remote', url: (s as { url: string }).url }
  const hideSkills = (await sessionSkills(l.cwd).catch(() => null))?.hide
  await skillsFolder(agent, dir, l.cwd, hideSkills) // the same folder its conversation was started with, up to date
  const env = { ...agent.profileEnv(l.profile), DEVDASH_SESSION_ID: l.id, ...(tn?.env ?? {}), ...agent.sessionEnv({ rulesFile, mcp, cliMode: l.permissionMode, nativeId, hideSkills }) }
  try {
    await tmux('new-session', '-d', '-s', cliSession(l.id), '-c', l.cwd, '-x', String(cols), '-y', String(rows),
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), agent.bin, ...cliArgs(nativeId, { rulesFile, mcp, cliMode: l.permissionMode, hideSkills, cwd: l.cwd, profile: l.profile, fullContext: l.fullContext }))
  } catch (err) {
    if (!/duplicate session/.test((err as Error).message)) throw new Error(`Could not start ${agent.name}'s terminal app. Try again in a moment.`)
  }
  emit({ ev: 'claude.status', id: l.id, status: 'idle', mode: 'cli' })
  watchCli(l.id)
})

/**
 * What an agent's terminal app reports through its DevDash plugin (packages/opencode-plugin): its status, as Claude
 * Code's hook names (claude.ts hook), and its title. Chat mode reports its own, so a running Chat process wins.
 */
const CLI_STATUS: Record<string, Status> = { UserPromptSubmit: 'working', PreToolUse: 'working', Notification: 'waiting', Stop: 'idle' }
export function cliHook(p: { session_id?: unknown; hook_event_name?: unknown; title?: unknown }) {
  const id = p.session_id
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id) || chats.has(id)) return
  if (typeof p.title === 'string' && p.title.trim()) {
    titles.set(id, p.title.trim().slice(0, 120))
    emit({ ev: 'claude.title', id, title: p.title.trim().slice(0, 120) })
  }
  const status = typeof p.hook_event_name === 'string' ? CLI_STATUS[p.hook_event_name] : undefined
  if (status) emit({ ev: 'claude.status', id, status })
}

/**
 * Claude Code's CLI says when it exits (its SessionEnd hook); the agents' terminal apps don't, so their tmux session is
 * watched: once it's gone, the session is back in Chat ("stopped" tells the server so).
 */
const watched = new Set<string>()
function watchCli(id: string) {
  if (watched.has(id)) return
  watched.add(id)
  const timer = setInterval(() => void hasSession(cliSession(id)).then((alive) => {
    if (alive) return
    clearInterval(timer)
    watched.delete(id)
    if (!chats.has(id)) emit({ ev: 'claude.status', id, status: 'stopped' }) // a Chat turn already took over: it reports itself
  }, () => {}), 3000)
  timer.unref()
}

/** A page of the session's history, from DevDash's own transcript: the last `turns` prompts before `before`. */
export function history(l: Launch, o: { before?: string; turns?: number } = {}) {
  if (!/^[0-9a-f-]{36}$/.test(l.id)) throw new Error('invalid session')
  const all = readTranscript(l.id)
  const { start, end } = pageOf(all, o)
  return { messages: all.slice(start, end), more: start > 0 }
}

const titles = new Map<string, string>()
export const title = (l: Launch) => ({ title: titles.get(l.id) ?? null })
export const rename = (l: Launch, t: string) => void titles.set(l.id, t.slice(0, 120))

export const snapshot = () => [...chats.values()].map((c) => ({
  id: c.launch.id, mode: 'chat', status: c.status, remote: null, tasks: [],
  pending: [...c.pending.values()].map(({ resolve: _, ...p }) => p),
}))
/** Drops queued messages the person discarded (a stopped session's). */
export function discard(id: string, uuids: string[]) {
  const c = chats.get(id)
  if (c) c.queue = c.queue.filter((q) => !uuids.includes(q.uuid))
  for (const u of uuids) forget(id, u)
}
export const pendingFor = (id: string) => [...(chats.get(id)?.pending.values() ?? [])].map(({ resolve: _, ...p }) => p)
/** Sessions a restart onto new code waits for (main.ts): answering, or waiting for an answer. */
export const busy = () => ({
  answering: [...chats.values()].filter((c) => c.status === 'working').length,
  waiting: [...chats.values()].filter((c) => c.status === 'waiting').length,
})

const commandCache = new Map<string, Command[]>()
const modelCache = new Map<string, { at: number; models: { value: string; displayName: string; description?: string; group?: string }[] }>()
/** Commands and models for a profile of an agent: its models from every provider the profile has connected. */
export async function commandsAndModels(harness: string, profile: string) {
  if (!PROFILE_RE.test(profile)) throw new Error('invalid profile')
  const agent = agentOf(harness)
  const key = `${harness}:${profile}`
  const hit = modelCache.get(key)
  if (agent.models && (!hit || Date.now() - hit.at > 5 * 60_000)) {
    const ids = await agent.models(profile)
    const listed = ids.map((v) => ({ value: v, displayName: v.split('/').slice(1).join('/'), description: v, group: v.split('/')[0] }))
    modelCache.set(key, { at: Date.now(), models: [{ value: '', displayName: 'Default', description: `${agent.name}'s own default` }, ...listed] })
  }
  // An agent without a model list: the ones its last session offered (none before its first), as it named them.
  const models = modelCache.get(key)?.models ?? [{ value: '', displayName: 'Default', description: `${agent.name}'s own default` },
    ...(reported().get(key) ?? []).map((o) => ({ value: o.value, displayName: o.name ?? o.value, group: (o.name ?? o.value).split(/[\s-]/)[0], ...(o.description ? { description: o.description } : {}) }))]
  // Each model's effort levels as its sessions reported them; the default's are those of the model it is.
  const k = knownOf(key)
  const withLevels = models.map((m) => {
    const levels = k.efforts[m.value || (k.model ?? '')]
    const def = !m.value && k.model ? { description: `${reported().get(key)?.find((o) => o.value === k.model)?.name ?? k.model} · ${agent.name}'s own default` } : {}
    return { ...m, ...def, ...(levels ? { supportedEffortLevels: levels } : {}) }
  })
  return { commands: commandCache.get(key) ?? agent.commands, models: withLevels }
}

/** Each ACP agent, whether it's installed, and its profiles with the providers each has connected. */
const providerCache = new Map<string, { at: number; list: Promise<string[]> }>()
const providersOf = (harness: string, a: Agent, profile: string) => {
  const key = `${harness}:${profile}`
  const hit = providerCache.get(key)
  if (hit && Date.now() - hit.at < 15_000) return hit.list
  const list = a.providers(profile)
  providerCache.set(key, { at: Date.now(), list })
  return list
}
export async function agents() {
  return Promise.all(Object.entries(AGENTS).map(async ([harness, a]) => {
    if (!a.installed()) return { harness, installed: false, version: null, profiles: [] }
    const profiles = await Promise.all(a.profileNames().map(async (name) => ({ name, providers: await providersOf(harness, a, name) })))
    return {
      harness, installed: true, version: await a.version(), profiles, providers: profiles.find((p) => p.name === 'default')?.providers ?? [],
      blocked: a.blocked?.() ?? null, sandbox: (await a.sandbox?.()) ?? null,
    }
  }))
}

/** "PT5H" → "5-hour limit", "P7D" → "Weekly limit": an ISO 8601 window as Claude's limits are named. Pure, tested. */
export function windowName(w: string | null | undefined): string | null {
  const m = /^P(?:T(\d+)([HM])|(\d+)([DWM]))$/.exec(w ?? '')
  if (!m) return null
  const n = Number(m[1] ?? m[3])
  const unit = { H: 'hour', M: m[1] ? 'minute' : 'month', D: 'day', W: 'week' }[(m[2] ?? m[4])!]!
  if ((unit === 'day' && n === 7) || (unit === 'week' && n === 1)) return 'Weekly limit'
  if (n === 1 && (unit === 'day' || unit === 'month')) return unit === 'day' ? 'Daily limit' : 'Monthly limit'
  return `${n}-${unit} limit`
}
/**
 * Quota pools as the plan limits the web shows for Claude (its /usage shape): one bar per meter that says how much is
 * used, named by its pool and window. A pool that only has a state (Codex's credits) has nothing to draw. Pure, tested.
 */
export function planLimits(pools: Pool[]) {
  const limits = pools.flatMap((p) => p.meters.filter((m) => typeof m.usedPercent === 'number').map((m) => ({
    kind: m.meterId,
    label: [p.label, windowName(m.window) ?? m.label ?? 'Limit'].filter(Boolean).join(', '),
    percent: m.usedPercent!, resets_at: m.resetsAt ?? null,
    ...(m.status === 'exceeded' ? { severity: 'critical' } : m.status === 'warning' ? { severity: 'warning' } : {}),
  })))
  return { plan: null, available: limits.length > 0, limits: { limits } }
}
const limitsCache = new Map<string, { at: number; pools: Pool[] }>()
/** A profile's plan limits, as its agent reports them (none from an agent that reports none). Cached for 5 minutes. */
export async function limits(harness: string, profile: string) {
  if (!PROFILE_RE.test(profile)) throw new Error('invalid profile')
  const agent = agentOf(harness)
  const key = `${harness}:${profile}`
  const hit = limitsCache.get(key)
  // Long enough: its windows are hours and weeks, and a running Codex session pushes changes (quota/status_update).
  if (hit && Date.now() - hit.at < 5 * 60_000) return planLimits(hit.pools)
  const pools = agent.limits === 'acp' ? await quotaStatus(harness, agent, profile) : agent.limits ? await agent.limits(profile) : []
  limitsCache.set(key, { at: Date.now(), pools })
  return planLimits(pools)
}
/** ACP's quota/status: asked of a running session of the profile, or of the agent started for it alone (no session, no prompt). */
async function quotaStatus(harness: string, agent: Agent, profile: string): Promise<Pool[]> {
  const running = [...chats.values()].find((c) => c.launch.harness === harness && c.launch.profile === profile && c.quota)
  if (running) return (await running.rpc.request<{ pools?: Pool[] }>('quota/status', {})).pools ?? []
  const child = spawn(agent.bin, agent.acpArgs, { cwd: homedir(), env: { ...process.env, ...agent.profileEnv(profile) }, stdio: ['pipe', 'pipe', 'pipe'] })
  const timer = setTimeout(() => child.kill(), 40_000) // the Rpc rejects once it's gone
  const rpc = new Rpc(child, { notify: () => {}, request: async (method) => { throw notFound(method) } })
  try {
    const init = await rpc.request<{ agentCapabilities?: { quota?: object } }>('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
    if (!init.agentCapabilities?.quota) return []
    return (await rpc.request<{ pools?: Pool[] }>('quota/status', {})).pools ?? []
  } finally {
    clearTimeout(timer)
    child.stdin?.end()
    setTimeout(() => child.kill(), 5000).unref()
  }
}

/**
 * One answer to one prompt, for small jobs DevDash does with an agent (a digest, drafted instructions): every tool
 * denied, no MCP, and the session it needed deleted afterwards so it never shows in the member's own lists.
 */
/** `open`: the member opened this agent to automations (the server's agent_open), so its small jobs may run on it. */
export async function complete(harness: string, profile: string, prompt: string, o: { model?: string; system?: string; open?: boolean } = {}) {
  if (!PROFILE_RE.test(profile)) throw new Error('invalid profile')
  const agent = agentOf(harness)
  if (agent.oneOffs === false && !o.open) throw new Error(`${agent.name} isn't used for DevDash's own small jobs: they run on Claude Code or OpenCode.`)
  const dir = join(homedir(), '.cache', 'devdash', 'complete')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const rulesFile = join(dir, `${randomUUID()}.md`)
  writeFileSync(rulesFile, o.system ?? '', { mode: 0o600 })
  const child = spawn(agent.bin, agent.acpArgs, {
    cwd: homedir(), stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...agent.profileEnv(profile), ...agent.sessionEnv({ rulesFile, mcp: {}, noTools: true }) },
  })
  let text = ''
  const rpc = new Rpc(child, {
    notify: (method, p) => {
      const u = (p.update ?? {}) as { sessionUpdate?: string; content?: { type?: string; text?: string } }
      if (method === 'session/update' && u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text ?? ''
    },
    request: async (method) => {
      if (method === 'session/request_permission') return { outcome: { outcome: 'selected', optionId: 'reject' } }
      throw notFound(method)
    },
  })
  try {
    await rpc.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
    const s = await rpc.request<{ sessionId: string; configOptions?: Config[] }>('session/new', { cwd: homedir(), mcpServers: [] })
    const model = s.configOptions?.find((x) => x.category === 'model')
    if (o.model && model) await rpc.request('session/set_config_option', { sessionId: s.sessionId, configId: model.id, value: o.model }).catch(() => {})
    const r = await rpc.request<{ stopReason: string }>('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: prompt }] })
    await rpc.request('session/delete', { sessionId: s.sessionId }).catch(() => {})
    if (r.stopReason !== 'end_turn' || !text.trim()) throw new Error(`${agent.name} could not answer.`)
    return text.trim()
  } finally {
    child.stdin?.end()
    setTimeout(() => child.kill(), 5000).unref()
    rmSync(rulesFile, { force: true })
  }
}

export function createProfile(harness: string, name: string) {
  agentOf(harness).createProfile(name)
}

/** The agent's own sign-in of a kind (its `signIns`), run in a terminal tab (oc-<kind>-<profile>). */
export function loginCommand(harness: string, profile: string, kind = 'login') {
  if (!PROFILE_RE.test(profile)) throw new Error('invalid profile')
  const a = agentOf(harness)
  if (!Object.hasOwn(a.signIns, kind)) throw new Error('unknown sign-in')
  const args = a.loginArgs(a.signIns[kind]!)
  signedIn.set(`${harness}:${profile}`, Date.now())
  // A key read from its input (Codex's --with-api-key): asked for in the tab without showing it, and piped in, never
  // put on a command line.
  if (args.includes('--with-api-key')) {
    const ask = 'read -rsp "Paste your OpenAI API key, then press Enter (it stays hidden): " k && echo && printf %s "$k" | "$0" "$@"'
    return { env: a.profileEnv(profile), args: ['bash', '-c', ask, a.bin, ...args] }
  }
  return { env: a.profileEnv(profile), args: [a.bin, ...args] }
}

/**
 * A browser sign-in started on this server (Sign in with ChatGPT) sends the browser back to http://127.0.0.1:<port>/…,
 * which is the server, not the person's device, so that page never opens. They paste the address their browser ended
 * on; this checks it is such a local sign-in address (and nothing else on the machine). Pure, so it is unit-tested.
 */
export function signInCallback(raw: string): URL {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new Error("That isn't an address. Copy the whole address from your browser's address bar.")
  }
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || Number(u.port) < 1024) {
    throw new Error('That isn\'t a sign-in on this server: the address starts with http://127.0.0.1: or http://localhost: and a port.')
  }
  if (!u.search) throw new Error('That address has no sign-in code in it. Copy it again from the page your browser couldn\'t open.')
  return u
}
/** Delivers that last step to the sign-in waiting in the member's terminal tab, as the member. */
export async function finishSignIn(raw: string) {
  const u = signInCallback(raw)
  const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(15_000) }).catch(() => {
    throw new Error('No sign-in is waiting at that address any more. Start it again from Agent setup.')
  })
  if (res.status >= 400) throw new Error(`The sign-in didn't take it (${res.status}). Start it again from Agent setup.`)
  return { ok: true }
}

setInterval(() => {
  for (const c of chats.values()) if (c.status === 'idle' && !c.pending.size && !c.turn && Date.now() - c.lastActive > IDLE_CLOSE_MS) void stopChat(c)
}, 60_000).unref()
