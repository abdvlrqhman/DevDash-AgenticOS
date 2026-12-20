import { execFile } from 'node:child_process'
import { readFileSync, readlinkSync, statfsSync, statSync } from 'node:fs'
import { cpus, loadavg, uptime } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Db } from '../../core/db.ts'
import { AppError } from '../../core/http.ts'
import { requestLine } from '../../core/unix.ts'
import type { AgentsService } from '../agents/service.ts'
import type { ServicesService } from '../services/service.ts'
import type { BrowserService } from '../browser/service.ts'
import { memoryHealth } from '../claude/service.ts'

const run = promisify(execFile)
/** Google's release manifests for Antigravity's CLI, as its own installer reads them (antigravity.google/cli/install.sh). */
const AGY_MANIFESTS = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
const read = (path: string) => { try { return readFileSync(path, 'utf8') } catch { return null } }
/** The oldest Compacks DevDash works with: the same as apps/agent compacks.ts VERSION and the update script's floor. */
export const COMPACKS_VERSION = '0.2.1'
/** The release this server runs (/opt/devdash/releases/<id>, the real path it started from): agents should run it too. */
export const RELEASE = basename(resolve(import.meta.dirname, '../../../../..'))

/**
 * The newest release with a major version on GitHub's registry: for ghcr.io/m1k1o/neko/chromium and 3, the highest
 * 3.x.y tag. shortcut: ghcr.io images only; anything else reads as "could not check".
 */
export async function newestRelease(image: string, major: number, get: typeof fetch = fetch): Promise<string | null> {
  const repo = /^ghcr\.io\/([a-z0-9._/-]+?)(?::[\w.-]+)?$/.exec(image)?.[1]
  if (!repo || !Number.isInteger(major)) return null
  const opts = { signal: AbortSignal.timeout(8000) }
  const { token } = await (await get(`https://ghcr.io/token?scope=repository:${repo}:pull`, opts)).json() as { token?: string }
  const { tags } = await (await get(`https://ghcr.io/v2/${repo}/tags/list?n=1000`, { ...opts, headers: { authorization: `Bearer ${token}` } })).json() as { tags?: string[] }
  const re = new RegExp(`^${major}\\.(\\d+)\\.(\\d+)$`)
  const found = (tags ?? []).map((t) => re.exec(t)).filter((m): m is RegExpExecArray => !!m).map((m) => [Number(m[1]), Number(m[2])] as const)
  const best = found.sort((a, b) => b[0] - a[0] || b[1] - a[1])[0]
  return best ? `${major}.${best[0]}.${best[1]}` : null
}

/** One look at the server's health: resources, versions, backups and the parts of DevDash that run on it. */
export function statusService({ db, agents, services, browser, runDir, dataDir, version }: {
  db: Db; agents: AgentsService; services: ServicesService; browser: BrowserService; runDir: string; dataDir: string; version: string
}) {
  const members = db.prepare('select username, name from users where disabled_at is null order by name')

  function memory() {
    const info = read('/proc/meminfo')
    const kb = (k: string) => Number(info?.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? 0) * 1024
    return info ? { total: kb('MemTotal'), available: kb('MemAvailable'), swapTotal: kb('SwapTotal'), swapFree: kb('SwapFree') } : null
  }
  function disk() {
    try {
      const s = statfsSync('/')
      return { total: s.blocks * s.bsize, free: s.bavail * s.bsize }
    } catch { return null }
  }
  function release() {
    try {
      const target = readlinkSync('/opt/devdash/current')
      return { id: target.split('/').pop() ?? target, since: Math.floor(statSync(target).mtimeMs / 1000) }
    } catch { return null }
  }

  type Holds = { answering: number; waiting: number; background: number; uploads: number }
  /**
   * Whether a member's agent still runs older code than this server after a deploy, and what it waits for before it
   * restarts onto the new (apps/agent/src/main.ts). Null holds: an agent from before it could say, older by definition,
   * which can't be restarted from here either.
   */
  async function agentUpdate(username: string, timeoutMs = 10_000): Promise<{ behind: boolean; holds: Holds | null }> {
    const s = await agents.request<Partial<Holds> & { release?: string; upgrading?: boolean }>(username, { op: 'agent.state' }, timeoutMs)
      .catch((err: Error) => { if (err.message === 'unknown op') return null; throw err })
    const behind = s?.release !== RELEASE
    // The deploy's request to restart can miss an agent (it was starting): asked again, it does update by itself.
    if (behind && !s?.upgrading) void agents.request(username, { op: 'upgrade' }, 10_000).catch(() => {})
    return { behind, holds: s && { answering: s.answering ?? 0, waiting: s.waiting ?? 0, background: s.background ?? 0, uploads: s.uploads ?? 0 } }
  }
  const helper = <T>(cmd: string, args?: Record<string, unknown>, timeoutMs = 15_000) => requestLine<{ ok: boolean; error?: string } & T>(join(runDir, 'helper.sock'), { cmd, args }, timeoutMs)
    .then((r) => { if (!r.ok) throw new Error(r.error ?? `${cmd} failed`); return r })

  /**
   * Something installed for everyone and updated by an admin from the Server page: the version it runs (asked once per
   * update, not on every page load), the installed and newest versions, and its helper job (<name>-update[-status]).
   */
  function agentInstall(o: {
    name: string; read: () => Promise<string | null>; newest: () => Promise<string | null>
    /** The installed package's version, when it isn't the one it runs (Claude Code's SDK). Default: `read`. */
    installed?: () => string | null
    afterUpdate?: () => Promise<unknown>
  }) {
    let running: { at: number; version: string | null } = { at: 0, version: null }
    let latest: { at: number; version: string | null } = { at: 0, version: null }
    async function version() {
      if (Date.now() - running.at < 10 * 60_000) return running.version
      running = { at: Date.now(), version: await o.read().catch(() => null) }
      return running.version
    }
    async function newest() {
      if (Date.now() - latest.at < 60 * 60_000) return latest.version
      const v = await o.newest().catch(() => null)
      latest = { at: Date.now(), version: v ?? latest.version }
      return latest.version
    }
    // The job's unit: running, or how the last run ended (a failed oneshot stays "failed" until the next run).
    const askStatus = () => helper<{ state: string; result: string }>(`${o.name}-update-status`).then(
      (r) => ({ running: r.state === 'activating' || r.state === 'active', failed: r.state === 'failed' }),
      () => ({ running: false, failed: false }),
    )
    const askUpdating = () => askStatus().then((s) => s.running)
    // Each helper call starts a root process: the Server page (polled every 15 s) reuses the answer for 30 s.
    let statusSeen = { at: 0, value: { running: false, failed: false } }
    let watching = false
    async function status() {
      if (watching) return { running: true, failed: false }
      if (Date.now() - statusSeen.at > 30_000) statusSeen = { at: Date.now(), value: await askStatus() }
      return statusSeen.value
    }
    // After an update finishes: read the version again, then whatever the agent needs (Claude: agents restart onto it).
    async function watch() {
      if (watching) return
      watching = true
      try {
        const started = Date.now()
        do {
          await new Promise((r) => setTimeout(r, 5000))
        } while ((await askUpdating()) && Date.now() - started < 20 * 60_000)
        running = { at: 0, version: null }
        statusSeen = { at: 0, value: { running: false, failed: false } }
        await o.afterUpdate?.()
      } finally {
        watching = false
      }
    }
    return {
      version,
      state: async () => {
        const s = await status()
        return { installed: o.installed ? o.installed() : await version(), latest: await newest(), updating: s.running, failed: s.failed }
      },
      async update() {
        if (await askUpdating()) return
        await helper(`${o.name}-update`, { version: await newest() }) // the browser's needs it; the agents' look it up themselves
        void watch().catch((err) => console.error(`${o.name} update:`, err))
      },
    }
  }
  /** Whether version a is at least b (x.y.z). */
  const newer = (a: string, b: string) => { const n = (v: string) => v.split('.').map(Number).reduce((t, x) => t * 1000 + x, 0); return n(a) >= n(b) }
  const ran = (bin: string) => () => run(bin, ['--version'], { timeout: 10_000 }).then((r) => r.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null)
  const npmLatest = (pkg: string) => () => fetch(`https://registry.npmjs.org/${pkg}/latest`, { signal: AbortSignal.timeout(5000) })
    .then((r) => r.json() as Promise<{ version?: string }>).then((j) => j.version ?? null)
  // The installed package version names its folder.
  const linked = (name: string) => () => { try { return readlinkSync(`/opt/devdash/${name}/current`).split('/').pop() ?? null } catch { return null } }
  // Claude Code comes from the Agent SDK package; agents restart onto a new one once no turn runs.
  const claude = agentInstall({
    name: 'claude', read: ran('/opt/devdash/claude/current/bin/claude'), installed: linked('claude'), newest: npmLatest('@anthropic-ai/claude-agent-sdk'),
    afterUpdate: () => agents.upgradeAll((members.all() as { username: string }[]).map((m) => m.username)),
  })
  // OpenCode starts a new process per session, so a new version applies to the next session by itself.
  const opencode = agentInstall({ name: 'opencode', read: ran('/opt/devdash/opencode/current/bin/opencode'), installed: linked('opencode'), newest: npmLatest('@opencode/cli') })
  // Codex likewise, through its ACP adapter (deploy/codex-update.sh): the adapter's version names the install.
  const codex = agentInstall({ name: 'codex', read: ran('/opt/devdash/codex/current/bin/codex-acp'), installed: linked('codex'), newest: npmLatest('@agentclientprotocol/codex-acp') })
  // Antigravity's newest is what Google's release manifest names (deploy/antigravity-update.sh installs that one).
  const antigravity = agentInstall({
    name: 'antigravity', read: ran('/opt/devdash/antigravity/current/bin/agy'), installed: linked('antigravity'),
    newest: () => fetch(`${AGY_MANIFESTS}/linux_${process.arch === 'arm64' ? 'arm64' : 'amd64'}.json`, { signal: AbortSignal.timeout(5000) })
      .then((r) => r.json() as Promise<{ version?: string }>).then((j) => (/^\d+\.\d+\.\d+$/.test(j.version ?? '') ? j.version! : null)),
  })
  // Compacks, every member's memory (deploy/compacks-update.sh): its newest is the project's latest GitHub release, which
  // the update installs; never below the version this DevDash needs (apps/agent compacks.ts VERSION). Sessions run it
  // fresh for each step, so a new version applies at once.
  const compacks = agentInstall({
    name: 'compacks', read: ran('/opt/devdash/compacks/current/bin/compacks'), installed: linked('compacks'),
    newest: () => fetch('https://api.github.com/repos/abdvlrqhman/compacks/releases/latest', { headers: { 'user-agent': 'devdash' }, signal: AbortSignal.timeout(5000) })
      .then((r) => r.json() as Promise<{ tag_name?: string }>)
      .then((j) => { const v = j.tag_name?.replace(/^v/, '') ?? ''; return /^\d+\.\d+\.\d+$/.test(v) && newer(v, COMPACKS_VERSION) ? v : COMPACKS_VERSION })
      .catch(() => COMPACKS_VERSION),
  })
  // The team browser: neko's image. An update downloads its newest release of the major version the root helper speaks
  // (its settings and API), which the browser runs from its next start.
  let neko: { image: string; major: number } | null = null
  const teamBrowser = agentInstall({
    name: 'browser',
    read: () => helper<{ image: string; major: number; version: string | null }>('browser-version').then((r) => { neko = r; return r.version }),
    newest: async () => (neko ? newestRelease(neko.image, neko.major) : null),
  })

  return {
    release,

    async get(admin: boolean) {
      const [agentStates, browserState] = await Promise.all([
        Promise.all((members.all() as { username: string; name: string }[]).map(async (m) => {
          const [update, memory] = await Promise.all([
            agentUpdate(m.username, 5000).catch(() => null),
            memoryHealth(agents, m.username, 5000).catch(() => null),
          ])
          return { name: m.name, username: m.username, ok: !!update, update, memory }
        })),
        browser.status().catch(() => ({ running: false })),
      ])
      const svc = services.list({ id: 0, role: 'admin' })
      const backup = read(join(dataDir, 'backup-status.json'))
      return {
        host: { uptime: Math.floor(uptime()), load: loadavg(), cpus: cpus().length, memory: memory(), disk: disk() },
        software: {
          devdash: version, release: release(), claude: await claude.version(), node: process.versions.node,
          claudeSdk: await claude.state(),
          opencode: { version: await opencode.version(), ...(await opencode.state()) },
          codex: { version: await codex.version(), ...(await codex.state()) },
          antigravity: { version: await antigravity.version(), ...(await antigravity.state()) },
          compacks: { version: await compacks.version(), ...(await compacks.state()) },
          browser: await teamBrowser.state(),
        },
        backup: backup ? JSON.parse(backup) as { at: number; ok: boolean; snapshot: string; bytes: number; offsite: boolean; note: string } : null,
        agents: agentStates,
        services: { total: svc.length, running: svc.filter((s) => s.state === 'running').length, crashed: svc.filter((s) => s.state === 'crashed').map((s) => s.name) },
        browser: browserState,
        canAct: admin,
      }
    },

    agentUpdate: (username: string) => agentUpdate(username),
    /**
     * "Restart now": a member's agent onto this server's code without waiting. Answers it was running are cut short and
     * resumed when it's back (claude/service.ts reconcile; one waiting for an answer isn't). Only that member, or an admin
     * for anyone.
     */
    async restartAgent(by: { username: string; role: string }, username: string) {
      if (by.username !== username && by.role !== 'admin') throw new AppError(403, 'forbidden', "Only an admin can restart someone else's agent.")
      if (!(members.all() as { username: string }[]).some((m) => m.username === username)) throw new AppError(404, 'not_found', 'There is no such member.')
      await agents.request(username, { op: 'agent.restart' }, 10_000).catch((err: Error) => {
        throw err.message === 'unknown op' ? new AppError(409, 'agent_too_old', 'This agent is from before it could be restarted from here. It updates by itself once its sessions finish.') : err
      })
    },

    /** Admins: Claude Code to the latest version for everyone. Running sessions keep their version until they restart. */
    updateClaude: () => claude.update(),
    /** Admins: install OpenCode, or update it to the latest version, for everyone. */
    updateOpencode: () => opencode.update(),
    /** Admins: install Codex, or update it to the latest version, for everyone. */
    updateCodex: () => codex.update(),
    /** Admins: install Antigravity's CLI, or update it to its latest release, for everyone. */
    updateAntigravity: () => antigravity.update(),
    /** Admins: install Compacks, or update it to the version this DevDash is built for, for everyone. */
    updateCompacks: () => compacks.update(),
    /** Admins: the team browser to the newest release of its version line. */
    updateBrowser: () => teamBrowser.update(),

    async backupNow() {
      const r = await requestLine<{ ok: boolean; error?: string }>(join(runDir, 'helper.sock'), { cmd: 'backup-run' }, 30_000)
      if (!r.ok) throw new Error(r.error ?? 'Could not start the backup.')
    },
  }
}

export type StatusService = ReturnType<typeof statusService>
