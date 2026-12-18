// DevDash agent: one per member, running as that member's Linux user (deploy/systemd/devdash-agent@.service).
// The server talks to it over a Unix socket that systemd creates (mode 0660, group devdash), so only the server and
// the member's own processes (e.g. the DevDash plugin's hooks) can connect.
// Protocol: the first line is a JSON request. Most ops answer with one JSON line; attach ops then stream JSON lines
// both ways ({d} data, {r} resize); `subscribe` keeps the connection open for events.
import { execFile } from 'node:child_process'
import { createServer, type Socket } from 'node:net'
import { basename, resolve } from 'node:path'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import * as claude from './claude.ts'
import * as harness from './harness.ts'
import * as opencode from './opencode.ts'
import * as codex from './codex.ts'
import * as services from './services.ts'
import * as tailscale from './tailscale.ts'
import * as storage from './storage.ts'
import { ops as git } from './git.ts'
import { startJanitor } from './janitor.ts'
import { startTeamFiles } from './team-files.ts'
import { startSharedTools } from './shared-tools.ts'
import * as files from './files.ts'
import * as memory from './memory.ts'
import * as ledger from './ledger.ts'
import * as recall from './recall.ts'
import { backfill, type Known } from './capture.ts'
import { claudeMemDb, importClaudeMem } from './claude-mem-import.ts'
import { claudeMemEnabled } from './memory-mode.ts'
import { existsSync } from 'node:fs'
import * as mentions from './mentions.ts'
import { busy as projectBusy, ops as project } from './project.ts'
import * as sqlite from './sqlite.ts'
import * as skills from './skills.ts'
import * as gh from './gh.ts'
import { attachPty, hasSession, listSessions, send, tmux, TMUX_CONF } from './tmux.ts'

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/
const ADMIN = 'admin'
const ADMIN_IDLE_MS = 15 * 60_000
const term = (name: string) => `t-${name}`
const GH_LOGIN = 'github-login'

// Every process the agent starts (terminals, Claude) can reach this agent, e.g. for plugin hooks.
process.env.DEVDASH_AGENT_SOCKET ??= `/run/devdash/agent-${process.env.USER}.sock`
process.env.DISABLE_AUTOUPDATER = '1'
// The team's shared SDKs and package caches (shared-tools.ts), before any session, terminal or service starts.
startSharedTools()

async function ensureTerminal(name: string, cols: number, rows: number) {
  if (await hasSession(term(name))) return
  const base = ['new-session', '-d', '-s', term(name), '-x', String(cols), '-y', String(rows)]
  if (name === ADMIN) return void (await tmux(...base, 'sudo -i')) // asks for the admin's Linux password
  // Connect GitHub: gh signs in with a one-time code in the browser, then git uses it for https remotes.
  if (name === GH_LOGIN) {
    const script = 'echo "Connect GitHub: open the link below, type the code, and approve. This tab closes by itself." && echo'
      + ' && GH_PROMPT_DISABLED=1 gh auth login --hostname github.com --git-protocol https --web --insecure-storage && gh auth setup-git --hostname github.com'
      + ' && echo && echo "GitHub is connected. This tab closes in a few seconds." && sleep 4'
      + ' || { echo; echo "GitHub sign-in did not finish."; read -r -p "Press Enter to close this tab. " _; }'
    return void (await tmux(...base, '-e', 'BROWSER=echo', 'bash', '-lc', script))
  }
  // OpenCode's sign-ins (oc-<kind>-<profile>: any provider, its own account, its Go key), else a Claude profile's.
  const other = /^oc-(login|acct|go)-(.+)$/.exec(name)
  if (other) {
    const { env, args } = harness.loginCommand('opencode', other[2]!, other[1]!)
    return void (await tmux(...base, ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), ...args))
  }
  // Codex's (cx-<kind>-<profile>: a ChatGPT account by a code or in a browser, an API key).
  const cx = /^cx-(device|chatgpt|key)-(.+)$/.exec(name)
  if (cx) {
    const { env, args } = harness.loginCommand('codex', cx[2]!, cx[1]!)
    return void (await tmux(...base, ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), ...args))
  }
  // Antigravity's own Google sign-in (agy-login-<profile>): a link for any device, and a code to paste back.
  const agy = /^agy-login-(.+)$/.exec(name)
  if (agy) {
    const { env, args } = harness.loginCommand('antigravity', agy[1]!)
    return void (await tmux(...base, ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), ...args))
  }
  if (name.startsWith('login-')) {
    const { env, args } = claude.loginCommand(name.slice(6))
    return void (await tmux(...base, ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), ...args))
  }
  await tmux(...base)
}

type Req = Record<string, unknown> & { op?: string }
const run = promisify(execFile)
const str = (v: unknown, what: string) => {
  if (typeof v !== 'string') throw new Error(`missing ${what}`)
  return v
}

// One-line request/response ops.
/** A teammate who sent a message (the server says; it has checked they may send), or null for the owner or full access. */
const guestFrom = (v: unknown) => {
  const g = v as { id?: unknown; name?: unknown } | null | undefined
  return g && typeof g.id === 'number' && typeof g.name === 'string' ? { id: g.id, name: g.name.slice(0, 120) } : null
}

/** Session ops go to the session's agent: Claude Code (claude.ts), or one driven over ACP (harness.ts). */
const launchOf = (r: Req) => r.launch as claude.Launch
const acp = (r: Req) => harness.isAcp(launchOf(r)?.harness)
/** Ops that only name the session go to whichever driver has it running. */
const running = (id: string) => (harness.has(id) ? harness : claude)

/** Messages teammates sent earlier in the session (told once by the server): never the owner's words in a restore. */
const remember = (r: Req) => {
  const id = (r.launch as { id?: unknown } | undefined)?.id
  if (typeof id === 'string' && Array.isArray(r.others)) for (const u of r.others) if (typeof u === 'string') ledger.sent(id, u, false)
}
const ops: Record<string, (r: Req) => Promise<unknown> | unknown> = {
  'terminals.list': async () => ({
    terminals: (await listSessions()).filter((s) => s.name.startsWith('t-')).map((s) => ({ ...s, name: s.name.slice(2) })),
  }),
  'terminals.kill': async (r) => {
    const name = str(r.name, 'name')
    if (!NAME_RE.test(name)) throw new Error('invalid terminal name')
    await tmux('kill-session', '-t', `=${term(name)}`).catch(() => {})
    return { ok: true }
  },
  // Status from a CLI: Claude Code's hooks, or another agent's DevDash plugin (it says which agent).
  hook: (r) => ((r.payload as { agent?: unknown })?.agent ? harness.cliHook(r.payload as Parameters<typeof harness.cliHook>[0]) : claude.hook(r.payload as Parameters<typeof claude.hook>[0]), { ok: true }),
  upgrade: () => {
    upgrading = true
    return { ok: true }
  },
  // After a deploy the server compares this with its own release, to say when this agent still runs older code.
  'agent.state': () => ({ release: RELEASE, upgrading, ...holds() }),
  // "Restart now": the member chose to cut running answers short; the server resumes them once the new code is back.
  'agent.restart': () => {
    setTimeout(() => process.exit(0), 300) // once this answer is out; systemd starts the new code
    return { ok: true }
  },
  // The member's cloud storage remote (apps/agent/src/storage.ts): set up when they connect, removed when they disconnect.
  'storage.configure': async (r) => ({ changed: await storage.configure(r.storage as storage.Storage) }),
  'storage.remove': async (r) => ({ changed: await storage.remove(str(r.remote, 'remote'), str(r.tokenUrl, 'tokenUrl')) }),
  // duplicate: a message this session already took (a retried send), not sent again. queued: it waits behind a turn.
  // requeue: sent again by the server after a restart or a resume; taken once, if not already in the transcript.
  'claude.send': async (r) => ({ ok: true, ...(await (remember(r), acp(r) ? harness : claude).send(launchOf(r), r.content as unknown[], str(r.uuid, 'uuid'), guestFrom(r.guest), r.requeue === true, {
    ...(typeof r.owner === 'boolean' ? { owner: r.owner } : {}),
  })) }),
  'claude.discard': (r) => {
    const uuids = Array.isArray(r.uuids) ? r.uuids.filter((u): u is string => typeof u === 'string') : []
    claude.discard(str(r.id, 'id'), uuids)
    harness.discard(str(r.id, 'id'), uuids)
    return { ok: true }
  },
  'claude.answer': (r) => (running(str(r.id, 'id')).answer(str(r.id, 'id'), str(r.requestId, 'requestId'), r.result as never, { owner: (r.by as { owner?: unknown } | undefined)?.owner === true }), { ok: true }),
  // hold: a person's Stop, which keeps what was queued for when they resume it.
  'claude.interrupt': async (r) => (await running(str(r.id, 'id')).interrupt(str(r.id, 'id'), r.hold === true), { ok: true }),
  // live false: no process of another agent runs it, so it applies when the session next starts.
  'claude.set': async (r) => ({ ok: true, live: (await running(str(r.id, 'id')).setOption(str(r.id, 'id'), r.key as 'model', (r.value as string | boolean | string[] | null) ?? null)) !== false }),
  'claude.remote': (r) => (acp(r) ? { url: null } : claude.remote(launchOf(r), r.enabled === true)),
  'claude.complete': async (r) => {
    const own = r.own === true ? claude.ownInstructions(harness.isAcp(r.harness) ? 'default' : str(r.profile, 'profile')) : ''
    const system = [typeof r.system === 'string' ? r.system : '', own && `# Their own instructions (their CLAUDE.md, which their sessions follow)\n\n${own}`].filter(Boolean).join('\n\n')
    const o = { model: typeof r.model === 'string' ? r.model : undefined, system: system || undefined }
    return { text: harness.isAcp(r.harness) ? await harness.complete(r.harness, str(r.profile, 'profile'), str(r.prompt, 'prompt'), { ...o, open: r.open === true }) : await claude.complete(str(r.profile, 'profile'), str(r.prompt, 'prompt'), o) }
  },
  'claude.files': async (r) => ({ paths: await mentions.search(str(r.cwd, 'cwd'), typeof r.q === 'string' ? r.q : '') }),
  'sqlite.query': (r) => sqlite.query(r.path, r.sql),
  // Both drivers: Claude's also closes the CLI's tmux session, whichever agent runs in it.
  'claude.stop': async (r) => (await Promise.all([harness.stop(str(r.id, 'id')), claude.stop(str(r.id, 'id'))]), { ok: true }),
  'claude.cli.open': async (r) => (await (acp(r) ? harness : claude).openCli(launchOf(r), Number(r.cols) || 100, Number(r.rows) || 30), { ok: true }),
  'claude.cli.close': async (r) => (await claude.closeCli(str(r.id, 'id')), { ok: true }),
  'claude.pending': (r) => ({ pending: running(str(r.id, 'id')).pendingFor(str(r.id, 'id')) }),
  'claude.history': (r) => (acp(r) ? harness : claude).history(launchOf(r), { before: typeof r.before === 'string' ? r.before : undefined, turns: Number(r.turns) || 0 }),
  // Another agent's subagents are in the transcript itself, nested under their Task step.
  'claude.subagent': (r) => (acp(r) ? { found: false, agentType: null, description: null, messages: [] }
    : claude.subagent(launchOf(r), typeof r.agentId === 'string' ? { agentId: r.agentId } : { toolUseId: str(r.toolUseId, 'toolUseId') })),
  'claude.task.stop': async (r) => (await claude.stopTask(str(r.id, 'id'), str(r.taskId, 'taskId')), { ok: true }),
  'claude.commands': (r) => (harness.isAcp(r.harness) ? harness.commandsAndModels(r.harness, str(r.profile, 'profile')) : claude.commandsAndModels(str(r.profile, 'profile'))),
  'claude.title': (r) => (acp(r) ? harness : claude).title(launchOf(r)),
  'claude.rename': async (r) => (await (acp(r) ? harness : claude).rename(launchOf(r), str(r.title, 'title')), { ok: true }),
  'claude.profiles': async () => ({
    profiles: (await claude.profiles()).map((p) => ({ ...p, memory: memory.enabled(p.name) })),
    agents: await harness.agents().catch(() => []),
  }),
  'claude.memory': async (r) => (await memory.set(str(r.profile, 'profile'), r.enabled === true), { ok: true }),
  'claude.memory.health': async () => ({ health: await memory.health(claude.profileNames()) }),
  'claude.memory.restart': async () => (await memory.restart(claude.profileNames()), { ok: true }),
  // Plan limits: Claude's /usage, or what another agent reports of its plan, in the same shape.
  'claude.usage': async (r) => ({ usage: harness.isAcp(r.harness) ? await harness.limits(r.harness, str(r.profile, 'profile')) : await claude.usage(str(r.profile, 'profile')) }),
  'agent.signin.finish': (r) => harness.finishSignIn(str(r.url, 'url')),
  'claude.profile.create': async (r) => {
    if (harness.isAcp(r.harness)) harness.createProfile(r.harness, str(r.name, 'name'))
    else {
      claude.createProfile(str(r.name, 'name'))
      await skills.syncProfiles().catch(() => {}) // a new profile gets the member's skills too
    }
    return { ok: true }
  },
  // Agent setup's "Remove profile": an OpenCode or Codex profile they added moves to an archive (the server checked nothing uses it).
  'claude.profile.remove': (r) => {
    const mod = r.harness === 'opencode' ? opencode : r.harness === 'codex' ? codex : null
    if (!mod) throw new Error('Only OpenCode and Codex profiles can be removed here.')
    return { archivedTo: mod.removeProfile(str(r.name, 'name')) }
  },
  // Skills for the member's agents (skills.ts): theirs in ~/.claude/skills, or a project's .claude/skills.
  'skills.list': (r) => skills.ops.list(r),
  'skills.get': (r) => skills.ops.get(r),
  'skills.write': (r) => skills.ops.write(r),
  'skills.review.github': (r) => skills.ops.reviewGithub(r),
  'skills.review.upload': (r) => skills.ops.reviewUpload(r),
  'skills.review.get': (r) => skills.ops.reviewGet(r),
  'skills.review.discard': (r) => skills.ops.reviewDiscard(r),
  'skills.install': (r) => skills.ops.install(r),
  'skills.remove': (r) => skills.ops.remove(r),
  'skills.enable': (r) => skills.ops.enable(r),
  'skills.scope': (r) => skills.ops.scope(r),
  'skills.push': (r) => skills.ops.push(r),
  'fs.dir': async (r) => ({ path: await services.dir(r.path) }),
  'fs.roots': () => files.ops.roots(),
  'fs.first': (r) => files.ops.first(r),
  'fs.find': (r) => files.ops.find(r),
  'fs.list': (r) => files.ops.list(r),
  'fs.mkdir': (r) => files.ops.mkdir(r),
  'fs.rename': (r) => files.ops.rename(r),
  'fs.remove': (r) => files.ops.remove(r),
  'fs.exists': (r) => files.ops.exists(r),
  'fs.mkdirp': (r) => files.ops.mkdirp(r),
  'fs.write': (r) => files.ops.write(r),
  'gh.api': (r) => gh.ops.api(r),
  'gh.status': async () => {
    try {
      const { stdout, stderr } = await run('gh', ['auth', 'status', '--hostname', 'github.com'], { timeout: 15_000 })
      const out = stdout + stderr
      return { connected: true, login: out.match(/account (\S+)/)?.[1] ?? out.match(/ as (\S+)/)?.[1] ?? null }
    } catch (err) {
      return { connected: false, login: null, installed: (err as { code?: string }).code !== 'ENOENT' }
    }
  },
  'git.clone': (r) => git.clone(r),
  'git.init': (r) => git.init(r),
  'git.fetch': (r) => git.fetch(r),
  'git.remote.set': (r) => git.remoteSet(r),
  'git.isAncestor': (r) => git.isAncestor(r),
  'git.refs': (r) => git.refs(r),
  'git.log': (r) => git.log(r),
  'git.worktree.add': (r) => git.worktreeAdd(r),
  'git.worktree.remove': (r) => git.worktreeRemove(r),
  'git.branchStat': (r) => git.branchStat(r),
  'git.risks': (r) => git.risks(r),
  'git.branchDiff': (r) => git.branchDiff(r),
  'git.mergeBranch': (r) => git.mergeBranch(r),
  'gh.pr': (r) => gh.ops.pr(r),
  'project.zipChunk': (r) => project.zipChunk(r),
  'project.zipAbort': (r) => project.zipAbort(r),
  'project.fromZip': (r) => project.fromZip(r),
  'service.start': async (r) => (await services.start(r), { ok: true }),
  'service.stop': async (r) => (await services.stop(r), { ok: true }),
  'service.status': async () => ({ services: await services.status() }),
  'service.logs': async (r) => ({ text: await services.logs(r) }),
  // Per-user tailnet: one userspace Tailscale node, isolated to this member. The auth key
  // arrives already decrypted from the server; tailscale.ts never logs it.
  'tailscale.up': (r) => tailscale.up(r),
  'tailscale.status': () => tailscale.status(),
  'tailscale.down': () => tailscale.down(),
  // The member's own memory across sessions (recall.ts), for Account → Memory. The server asks only for the member themself.
  'memory.status': () => ({ stats: recall.stats(), backfill: backfillJob, claudeMem: { enabled: claudeMemEnabled(), data: existsSync(claudeMemDb()) } }),
  'memory.list': (r) => ({
    items: recall.list(typeof r.q === 'string' ? r.q.slice(0, 300) : '', { kind: typeof r.kind === 'string' && r.kind ? r.kind : null, project: typeof r.project === 'string' && r.project ? r.project : null, limit: Number(r.limit) || 50 }),
  }),
  'memory.get': (r) => ({ text: recall.get([Number(r.id)]) }),
  'memory.delete': (r) => ({ deleted: ledger.removeMemory(Number(r.id)) }),
  'memory.clear': () => ({ deleted: ledger.clearMemory() }),
  'memory.import': () => importClaudeMem(),
  'memory.configure': (r) => {
    const days = Number(r.retentionDays)
    if (!Number.isInteger(days) || days < 7 || days > 3650) throw new Error('Retention is 7 to 3650 days.')
    return { pruned: recall.prune(days) }
  },
  // Once, in the background, one transcript at a time: the agent keeps answering its sessions meanwhile.
  'memory.backfill': (r) => {
    if (backfillJob.running) return { started: false, backfill: backfillJob }
    const days = Math.min(Math.max(Number(r.days) || 90, 1), 3650)
    // Messages others sent in the member's sessions (the server knows): never read as the owner's words.
    for (const o of Array.isArray(r.others) ? r.others as { session?: unknown; uuid?: unknown }[] : []) {
      if (typeof o.session === 'string' && typeof o.uuid === 'string' && ledger.ID_RE.test(o.session)) ledger.sent(o.session, o.uuid, false)
    }
    // The server's record of the member's sessions (folder, project, agent): what older transcripts don't say.
    const sessions: Record<string, Known> = {}
    for (const [id, v] of Object.entries(r.sessions && typeof r.sessions === 'object' ? r.sessions as Record<string, Partial<Known>> : {})) {
      const s = (k: keyof Known) => (typeof v?.[k] === 'string' && v[k] ? v[k] : null)
      if (ledger.ID_RE.test(id) && s('cwd')?.startsWith('/')) sessions[id] = { cwd: s('cwd')!, project: s('project'), harness: s('harness'), title: s('title') }
    }
    backfillJob = { running: true, files: 0, entries: 0, error: null, at: Date.now() }
    void backfill({ days, sessions, onFile: () => backfillJob.files++ })
      .then((b) => { backfillJob = { ...backfillJob, running: false, entries: b.entries, at: Date.now() } })
      .catch((err: Error) => { backfillJob = { ...backfillJob, running: false, error: err.message.slice(0, 300), at: Date.now() } })
    return { started: true, backfill: backfillJob }
  },
  // From the member's own processes (the `devdash` command): relayed to the server, which knows who this agent is.
  // The session's own memory (ledger.ts) is answered here: its transcript never leaves this agent.
  rpc: async (r) => {
    const method = str(r.method, 'method')
    if (!ledger.LOCAL_TOOLS.has(method)) return { result: await rpc(method, r.params) }
    const p = (r.params ?? {}) as { sessionId?: unknown; args?: Record<string, unknown> }
    return { result: await ledger.tool(method, p.sessionId, p.args ?? {}, (id) => harness.memoryTarget(id) ?? claude.memoryTarget(id)) }
  },
}

let backfillJob: { running: boolean; files: number; entries: number; error: string | null; at: number | null } = { running: false, files: 0, entries: 0, error: null, at: null }

// Requests to the server over the event connection: {ev:'rpc', rpc, method, params} up, {rpc, result|error} back.
const calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
let nextCall = 0
function rpc(method: string, params: unknown) {
  if (!events || events.destroyed) return Promise.reject(new Error('DevDash is not connected to your account right now. Try again in a minute.'))
  const id = ++nextCall
  return new Promise((resolve, reject) => {
    calls.set(id, { resolve, reject })
    send(events!, { ev: 'rpc', rpc: id, method, params })
    setTimeout(() => calls.delete(id) && reject(new Error('DevDash did not answer in time.')), 60_000).unref()
  })
}
async function readReplies(lines: AsyncIterator<string>) {
  for (let r = await lines.next(); !r.done; r = await lines.next()) {
    try {
      const m = JSON.parse(r.value) as { rpc?: number; result?: unknown; error?: string }
      const call = m.rpc !== undefined ? calls.get(m.rpc) : undefined
      if (!call) continue
      calls.delete(m.rpc!)
      if (m.error) call.reject(new Error(m.error))
      else call.resolve(m.result)
    } catch {
      // not a reply
    }
  }
}

let events: Socket | null = null
const toServer = (ev: Record<string, unknown>) => {
  if (events && !events.destroyed) send(events, ev)
}
claude.setEmitter(toServer)
harness.setEmitter(toServer)

async function handle(conn: Socket) {
  // Once the server hangs up, readline drops its error listener: a later write error would then crash the agent and
  // every Claude session and background command in it.
  conn.on('error', () => conn.destroy())
  conn.setEncoding('utf8')
  const lines = createInterface({ input: conn, crlfDelay: Infinity })[Symbol.asyncIterator]()
  try {
    const first = await lines.next()
    if (first.done) return
    const req = JSON.parse(first.value) as Req

    if (req.op === 'subscribe') {
      // The server's event connection. The newest one wins; it starts with a snapshot to reconcile statuses.
      events?.destroy()
      events = conn
      send(conn, { ev: 'snapshot', sessions: [...(await claude.snapshot()), ...harness.snapshot()] })
      conn.on('close', () => { if (events === conn) events = null })
      return void (await readReplies(lines))
    }
    if (req.op === 'terminal.attach') {
      const name = str(req.name, 'name')
      if (!NAME_RE.test(name)) throw new Error('invalid terminal name')
      await ensureTerminal(name, Number(req.cols) || 80, Number(req.rows) || 24)
      let lastInput = Date.now()
      const idle = name === ADMIN
        ? setInterval(() => {
            if (Date.now() - lastInput > ADMIN_IDLE_MS) void tmux('kill-session', '-t', `=${term(ADMIN)}`).catch(() => {})
          }, 30_000)
        : undefined
      conn.on('close', () => clearInterval(idle))
      return await attachPty(conn, lines, term(name), { cols: Number(req.cols), rows: Number(req.rows), onInput: () => (lastInput = Date.now()) })
    }
    if (req.op === 'fs.read') return await files.read(conn, req.path, req.start, req.end)
    if (req.op === 'gh.download') return await gh.download(conn, req.path, req.name)
    if (req.op === 'service.attach') {
      const name = services.sessionName(req.name)
      if (!(await services.status())[str(req.name, 'name')]) throw new Error('This service is not running.')
      return await attachPty(conn, lines, name, { cols: Number(req.cols), rows: Number(req.rows), readonly: true, services: true })
    }
    if (req.op === 'claude.attach') {
      const id = str(req.id, 'id')
      if (!(await hasSession(claude.cliSession(id)))) throw new Error('This session is not open in the CLI.')
      return await attachPty(conn, lines, claude.cliSession(id), { cols: Number(req.cols), rows: Number(req.rows), readonly: req.readonly === true })
    }

    const fn = req.op && Object.hasOwn(ops, req.op) ? ops[req.op] : undefined
    if (!fn) throw new Error('unknown op')
    send(conn, { ok: true, ...((await fn(req)) as object) })
    conn.end()
  } catch (err) {
    const code = (err as { code?: unknown }).code
    send(conn, { error: (err as Error).message, ...(typeof code === 'string' ? { code } : {}) })
    conn.end()
  }
}

// Deploys ask agents to restart; wait until no Chat turn is running and no .zip is uploading or unpacking, so nobody's
// Claude is cut off mid-answer and nobody's 20 GB upload dies halfway.
let upgrading = false
/** The release this agent's code came from (/opt/devdash/releases/<id>; node runs main.ts from its real path). */
const RELEASE = basename(resolve(import.meta.dirname, '../../..'))
function holds() {
  const c = claude.busy(), h = harness.busy()
  return { answering: c.answering + h.answering, waiting: c.waiting + h.waiting, background: c.background, uploads: projectBusy() }
}
setInterval(() => {
  if (upgrading && !Object.values(holds()).some(Boolean)) process.exit(0) // systemd starts the new code
}, 5_000).unref()

// Apply the current tmux.conf and environment to an already running tmux server (no-op when none is running).
void tmux('source-file', TMUX_CONF).catch(() => {})
for (const k of ['DEVDASH_AGENT_SOCKET', 'DISABLE_AUTOUPDATER']) void tmux('set-environment', '-g', k, process.env[k]!).catch(() => {})

// A peer that hangs up mid-write (the server, a child process) is logged, not fatal: a crash here takes down every Claude
// session of this member, and the background commands (renders, watchers) running in them. Anything else still crashes.
// shortcut: the source of the EPIPE crash loop of 2026-11-25 wasn't found (its trace has no DevDash frames), only contained;
// this log gives a time to match against what was going on, not the source. Find it if these lines show up.
process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  console.error('agent:', err)
  if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') process.exit(1)
})

const server = createServer((conn) => void handle(conn))
if (process.env.LISTEN_FDS === '1') server.listen({ fd: 3 }) // socket activation
else server.listen(process.env.DEVDASH_AGENT_SOCKET)
server.on('listening', () => console.log(`devdash agent for ${process.env.USER} ready`))

// Periodically prune stale, provably-safe Claude Code subagent worktrees so they stop filling the shared disk.
// Session worktrees are only cleaned up once the server says no session or service uses them.
startJanitor(async () => ((await rpc('worktrees.inUse', {})) as { paths?: string[] }).paths ?? [])
// The member's files in the shared projects stay readable and writable by the team (team-files.ts).
startTeamFiles()
// My skills reach every Claude profile (skills.ts): links made or fixed at start, and on every change.
void skills.syncProfiles().catch((err: Error) => console.error('skills:', err.message))
// The member's tailnet node comes back after the server restarts (tailscale.ts resume), if they're connected.
void tailscale.resume().catch((err: Error) => console.error('tailscale:', err.message))
// The member's OpenCode terminal app gets a background server port of its own, not everyone's one (opencode.ts).
void opencode.ensureServicePort().catch((err: Error) => console.error('opencode service port:', err.message))
