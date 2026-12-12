import { connect } from 'node:net'
import type { Db } from '../../core/db.ts'
import type { Hub } from '../../core/hub.ts'
import { AppError } from '../../core/http.ts'
import type { AgentsService } from '../agents/service.ts'
import type { User } from '../auth/repo.ts'
import type { NotificationsService } from '../notifications/service.ts'
import { listeningPorts, parseEnv } from './ports.ts'

export const NAME_RE = /^[a-z][a-z0-9-]{0,30}$/
const PORTS = { from: 20000, to: 20999 }
const TICK_MS = 15_000
const MAX_RESTARTS = 5 // within RESTART_WINDOW_MS, then it is marked crashed until someone starts it again
const RESTART_WINDOW_MS = 10 * 60_000

type Row = {
  id: number; name: string; owner_id: number; owner_username: string; owner_name: string; cwd: string; command: string; port: number
  desired: 'running' | 'stopped'; created_at: number; session_id: string | null; session_title: string | null; autostart: number; restart: number; env: string
  public: number; private: number
}
export type Options = { autostart?: boolean; restart?: boolean; env?: string; public?: boolean }
export type State = 'running' | 'starting' | 'stopped' | 'crashed' | 'unknown'
type Runtime = { state: State; listening: boolean; exitCode: number | null; error: string | null; restarts: number[] }

function checkEnv(text: string) {
  try {
    parseEnv(text)
  } catch (err) {
    throw new AppError(400, 'invalid_env', (err as Error).message)
  }
  return text.trim()
}

const SELECT = `select s.*, u.username as owner_username, u.name as owner_name, c.title as session_title
  from services s join users u on u.id = s.owner_id left join claude_sessions c on c.id = s.session_id`

/**
 * The services center. The registry lives here; the processes run in each owner's agent (tmux, as the owner),
 * so they survive DevDash restarts. A monitor keeps every service whose desired state is "running" up.
 */
export function servicesService({ db, agents, hub, notify, previewUrl, basePath, sees, projectOf }: {
  db: Db; agents: AgentsService; hub: Hub; notify: NotificationsService['notify']; previewUrl: (name: string) => string; basePath: (name: string) => string
  /** Whether a member may use a service besides its owner (projects seesFolder): its project's people, else its session's. */
  sees?: (userId: number, cwd: string, sessionId: string | null) => boolean
  /** The name of the project a folder is in, if any: who can open the service, for its page. */
  projectOf?: (cwd: string) => string | null
}) {
  // A private service is its owner's alone, whatever its project's or session's sharing.
  const mayList = (s: Pick<Row, 'owner_id' | 'cwd' | 'session_id' | 'private'>, u: Pick<User, 'id'>) =>
    s.owner_id === u.id || (!s.private && (!sees || sees(u.id, s.cwd, s.session_id)))
  const q = {
    all: db.prepare(`${SELECT} order by s.name`),
    byName: db.prepare(`${SELECT} where s.name = ?`),
    ports: db.prepare('select port from services'),
    insert: db.prepare('insert into services (name, owner_id, cwd, command, port, session_id, autostart, restart, env, private) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    desired: db.prepare('update services set desired = ? where id = ?'),
    edit: db.prepare('update services set command = ?, cwd = ?, autostart = ?, restart = ?, env = ?, public = ? where id = ?'),
    // Going private turns its public link off: "only its owner" and "anyone with the link" can't both hold.
    private: db.prepare('update services set private = ?1, public = iif(?1, 0, public) where id = ?2'),
    ownSession: db.prepare('select 1 from claude_sessions where id = ? and owner_id = ?'),
    remove: db.prepare('delete from services where id = ?'),
    user: db.prepare("select id, username, name, role from users where username = ? and disabled_at is null"),
  }
  const runtime = new Map<string, Runtime>()
  const rt = (name: string) => {
    let r = runtime.get(name)
    if (!r) runtime.set(name, (r = { state: 'unknown', listening: false, exitCode: null, error: null, restarts: [] }))
    return r
  }
  const changed = () => hub.publish('services', { type: 'changed' })

  const missing = (name: string) => new AppError(404, 'not_found', `There is no service called ${name}.`)
  const get = (name: string) => {
    const s = q.byName.get(name) as Row | undefined
    if (!s) throw missing(name)
    return s
  }
  const canControl = (u: Pick<User, 'id' | 'role'>, s: Row) => u.id === s.owner_id || u.role === 'admin'
  /** A private service, its output included, doesn't exist for anyone but its owner and admins (who can change it). */
  const reach = (u: Pick<User, 'id' | 'role'>, name: string) => {
    const s = get(name)
    if (s.private && !canControl(u, s)) throw missing(name)
    return s
  }
  // Reading it (its logs): whoever sees it in the list, plus its owner and admins.
  const look = (u: Pick<User, 'id' | 'role'>, name: string) => {
    const s = get(name)
    if (!mayList(s, u) && !canControl(u, s)) throw missing(name)
    return s
  }
  const control = (u: Pick<User, 'id' | 'role'>, name: string) => {
    const s = reach(u, name)
    if (!canControl(u, s)) throw new AppError(403, 'forbidden', `${name} belongs to ${s.owner_name}. Only they or an admin can change it.`)
    return s
  }
  const dto = (s: Row, u: Pick<User, 'id' | 'role'>) => {
    const r = rt(s.name)
    const mine = canControl(u, s)
    return {
      name: s.name, cwd: s.cwd, command: s.command, port: s.port, desired: s.desired, createdAt: s.created_at,
      owner: { id: s.owner_id, username: s.owner_username, name: s.owner_name },
      session: s.session_id ? { id: s.session_id, title: s.session_title ?? 'Claude session' } : null,
      autostart: s.autostart === 1, restart: s.restart === 1, public: s.public === 1, private: s.private === 1, previewUrl: previewUrl(s.name), project: projectOf?.(s.cwd) ?? null,
      env: mine ? s.env : null, // may hold secrets: only for whoever can change the service
      state: s.desired === 'stopped' && r.state !== 'running' ? 'stopped' as State : r.state,
      listening: r.listening, exitCode: r.exitCode, error: r.error, canControl: canControl(u, s),
    }
  }

  const start = (s: Row) => agents.request(s.owner_username, {
    op: 'service.start', name: s.name, cwd: s.cwd, command: s.command, port: s.port, env: parseEnv(s.env), url: previewUrl(s.name), basePath: basePath(s.name),
  })
  const stop = (s: Row) => agents.request(s.owner_username, { op: 'service.stop', name: s.name }, 30_000)

  const probe = (port: number) => new Promise<boolean>((resolve) => {
    const sock = connect({ host: '127.0.0.1', port })
    const done = (ok: boolean) => { sock.destroy(); resolve(ok) }
    sock.setTimeout(500, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })

  // One pass of the keeper: look at every service, restart the ones that should run but don't.
  let ticking = false
  async function tick() {
    if (ticking) return
    ticking = true
    try {
      const rows = q.all.all() as Row[]
      let dirty = false
      for (const owner of new Set(rows.map((r) => r.owner_username))) {
        let live: Record<string, { dead: boolean; code: number | null }>
        try {
          live = (await agents.request<{ services: typeof live }>(owner, { op: 'service.status' }, 10_000)).services
        } catch {
          continue // agent unreachable right now; try again next tick
        }
        for (const s of rows.filter((r) => r.owner_username === owner)) {
          const r = rt(s.name)
          const before = JSON.stringify(r)
          const l = live[s.name]
          if (l && !l.dead) {
            r.state = 'running'
            r.error = null
            r.listening = await probe(s.port)
          } else if (s.desired === 'stopped') {
            Object.assign(r, { state: 'stopped', listening: false })
          } else if (!l && !s.autostart) {
            // Gone without being stopped: the server restarted. This one waits for someone to start it.
            q.desired.run('stopped', s.id)
            Object.assign(r, { state: 'stopped', listening: false })
          } else if (l?.dead && !s.restart) {
            Object.assign(r, { state: 'crashed', listening: false, exitCode: l.code })
          } else {
            r.listening = false
            r.exitCode = l?.code ?? r.exitCode
            r.restarts = r.restarts.filter((t) => Date.now() - t < RESTART_WINDOW_MS)
            if (r.restarts.length >= MAX_RESTARTS) {
              if (r.state !== 'crashed') {
                r.state = 'crashed'
                void notify(s.owner_id, 'errors', { title: `${s.name} keeps crashing`, body: `Stopped restarting it after ${MAX_RESTARTS} tries. Check its logs.`, url: `/services/${s.name}`, tag: `service:${s.name}` })
              }
            } else {
              r.restarts.push(Date.now())
              r.state = 'starting'
              try {
                await start(s)
              } catch (err) {
                r.error = (err as Error).message
              }
            }
          }
          if (JSON.stringify(r) !== before) dirty = true
        }
      }
      if (dirty) changed()
    } finally {
      ticking = false
    }
  }
  setInterval(() => void tick(), TICK_MS).unref()
  // After an action, look again soon so the page shows "running" and "listening" without waiting a whole tick.
  const soon = () => { for (const ms of [1500, 5000]) setTimeout(() => void tick(), ms).unref() }

  function nextPort() {
    // Skip ports DevDash handed out and anything else already listening on the server (other tools, Docker).
    const used = new Set([...(q.ports.all() as { port: number }[]).map((r) => r.port), ...listeningPorts().map((p) => p.port)])
    for (let p = PORTS.from; p <= PORTS.to; p++) if (!used.has(p)) return p
    throw new AppError(409, 'no_ports', 'All service ports are taken. Remove services you no longer need.')
  }

  const api = {
    list: (u: Pick<User, 'id' | 'role'>) => (q.all.all() as Row[]).filter((s) => mayList(s, u)).map((s) => dto(s, u)),
    get: (u: Pick<User, 'id' | 'role'>, name: string) => {
      const s = get(name)
      if (!mayList(s, u)) throw missing(name)
      return dto(s, u)
    },

    async create(u: Pick<User, 'id' | 'role' | 'username'>, input: { name: string; cwd: string; command: string; sessionId?: string; private?: boolean } & Options) {
      if (!NAME_RE.test(input.name)) throw new AppError(400, 'invalid_name', 'Use lowercase letters, digits and dashes, starting with a letter (up to 31).')
      if (q.byName.get(input.name)) throw new AppError(409, 'taken', `${input.name} already exists. Pick another name.`)
      const env = checkEnv(input.env ?? '')
      // The owner's agent resolves ~ and checks the folder exists for them.
      const { path } = await agents.request<{ path: string }>(u.username, { op: 'fs.dir', path: input.cwd })
      const session = input.sessionId && q.ownSession.get(input.sessionId, u.id) ? input.sessionId : null
      q.insert.run(input.name, u.id, path, input.command, nextPort(), session, input.autostart === false ? 0 : 1, input.restart === false ? 0 : 1, env, input.private === true ? 1 : 0)
      const s = get(input.name)
      rt(s.name).state = 'starting'
      try {
        await start(s)
      } catch (err) {
        rt(s.name).error = (err as Error).message
      }
      changed()
      soon()
      return dto(s, u)
    },

    async edit(u: Pick<User, 'id' | 'role'>, name: string, input: { command?: string; cwd?: string } & Options) {
      const s = control(u, name)
      if (input.public && s.private) throw new AppError(409, 'private', `Only ${s.owner_name} can open ${name}, so it can't have a public link. Let everyone it's shared with open it first.`)
      const cwd = input.cwd === undefined ? s.cwd : (await agents.request<{ path: string }>(s.owner_username, { op: 'fs.dir', path: input.cwd })).path
      const flag = (v: boolean | undefined, old: number) => (v === undefined ? old : v ? 1 : 0)
      q.edit.run(input.command ?? s.command, cwd, flag(input.autostart, s.autostart), flag(input.restart, s.restart), input.env === undefined ? s.env : checkEnv(input.env), flag(input.public, s.public), s.id)
      if (s.desired === 'running') await api.restart(u, name)
      else changed()
      return dto(get(name), u)
    },

    /** Only its owner can open it (on), or whoever its project or session is shared with (off). No restart: it's checked on every request. */
    setPrivate(u: Pick<User, 'id' | 'role'>, name: string, on: boolean) {
      q.private.run(on ? 1 : 0, control(u, name).id)
      changed()
      return dto(get(name), u)
    },

    async start(u: Pick<User, 'id' | 'role'>, name: string) {
      const s = control(u, name)
      q.desired.run('running', s.id)
      Object.assign(rt(name), { state: 'starting', restarts: [], error: null })
      await start(get(name))
      changed()
      soon()
      return dto(get(name), u)
    },

    async stop(u: Pick<User, 'id' | 'role'>, name: string) {
      const s = control(u, name)
      q.desired.run('stopped', s.id)
      await stop(s)
      Object.assign(rt(name), { state: 'stopped', listening: false })
      changed()
      return dto(get(name), u)
    },

    async restart(u: Pick<User, 'id' | 'role'>, name: string) {
      const s = control(u, name)
      await stop(s)
      return api.start(u, name)
    },

    async remove(u: Pick<User, 'id' | 'role'>, name: string) {
      const s = control(u, name)
      await stop(s)
      q.remove.run(s.id)
      runtime.delete(name)
      changed()
    },

    async logs(u: Pick<User, 'id' | 'role'>, name: string, lines: number) {
      const s = look(u, name)
      return (await agents.request<{ text: string }>(s.owner_username, { op: 'service.logs', name, lines })).text
    },

    /** Every port in use on the server, and which service (if any) holds it. */
    /** Every port in use (none may be picked twice), named only when `u` may see the service (a private project's hides). */
    ports(u?: Pick<User, 'id'>) {
      const byPort = new Map((q.all.all() as Row[]).map((s) => [s.port, !u || mayList(s, u) ? s.name : '(not shared with you)']))
      return listeningPorts().map((p) => ({ ...p, service: byPort.get(p.port) ?? null }))
    },

    /** Services that run from one of these folders or inside one (projects/trash.ts). */
    inFolders: (folders: string[]) => (q.all.all() as Row[])
      .filter((s) => folders.some((f) => s.cwd === f || s.cwd.startsWith(`${f}/`)))
      .map((s) => ({ name: s.name, owner: s.owner_name, ownerUsername: s.owner_username, state: rt(s.name).state, desired: s.desired })),

    /** Stops and removes a service whatever its owner: only for a project being deleted, after its owner was told. */
    async removeForProject(name: string) {
      const s = get(name)
      await stop(s).catch(() => {})
      q.remove.run(s.id)
      runtime.delete(name)
      changed()
    },

    /** Folders services run from or name in their command (a mounted build, say): never cleaned up from under them. */
    foldersInUse: () => (q.all.all() as Row[]).flatMap((s) => [s.cwd, ...(s.command.match(/\/[^\s'":]+/g) ?? [])]),

    /** Who may open the live log view, and on whose agent it runs. */
    logsAccess: (u: User, name: string) => look(u, name).owner_username,
  }

  // The same actions for the `devdash service` command, called through the member's own agent (no token needed).
  const asUser = (username: string) => {
    const u = q.user.get(username) as Pick<User, 'id' | 'username' | 'role'> | undefined
    if (!u) throw new AppError(403, 'forbidden', 'Unknown member.')
    return u
  }
  const p = (v: unknown) => (v ?? {}) as Record<string, string>
  agents.onRpc('services.list', (username) => ({ services: api.list(asUser(username)) }))
  agents.onRpc('services.add', (username, v) => {
    const o = (v ?? {}) as { name: string; cwd: string; command: string; sessionId?: string; env?: string; autostart?: boolean; restart?: boolean; private?: boolean }
    return api.create(asUser(username), o)
  })
  agents.onRpc('services.private', (username, v) => api.setPrivate(asUser(username), p(v).name!, (v as { on?: unknown } | null)?.on === true))
  agents.onRpc('services.ports', (username) => ({ ports: api.ports(asUser(username)) }))
  agents.onRpc('services.start', (username, v) => api.start(asUser(username), p(v).name!))
  agents.onRpc('services.stop', (username, v) => api.stop(asUser(username), p(v).name!))
  agents.onRpc('services.restart', (username, v) => api.restart(asUser(username), p(v).name!))
  agents.onRpc('services.remove', async (username, v) => (await api.remove(asUser(username), p(v).name!), {}))
  agents.onRpc('services.logs', async (username, v) => ({ text: await api.logs(asUser(username), p(v).name!, Number(p(v).lines) || 200) }))

  void tick()
  return api
}

export type ServicesService = ReturnType<typeof servicesService>
