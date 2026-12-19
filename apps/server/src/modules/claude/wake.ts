// Waking a member's session from outside its turn: a detached job (`devdash session send|after`, apps/agent/src/session-cli.ts)
// and another of their sessions (the session_message tool, packages/claude-plugin/mcp/devdash.mjs). Both go through
// claude.send, so the message takes the session's queue: queued while it works, starting a turn when it's idle.
import type { Db } from '../../core/db.ts'
import { AppError } from '../../core/http.ts'
import type { AgentsService } from '../agents/service.ts'
import type { User } from '../auth/repo.ts'
import type { NotificationKind } from '../notifications/service.ts'
import type { SessionRow } from './repo.ts'
import { agentName, sendNote, soloAgent, type ClaudeService, type SendOut } from './service.ts'

const TEXT_MAX = 8000
/** A job's messages into one session, and one session's into another, per 10 minutes: enough to report, not to flood. */
export const JOB_MAX = 10
export const PAIR_MAX = 5
const WINDOW_MS = 10 * 60_000
/** Sessions passing messages on without the member in between: A→B→A→B stops here. */
export const MAX_HOPS = 4
const HOP_MS = 30 * 60_000

/** The first line of a message from a job or another session (apps/web transcript.ts shows these as events, not as the member). */
export const jobText = (text: string) => `(DevDash) Job: ${text}`
export const peerText = (from: SessionRow, text: string) =>
  `(DevDash) Message from session "${from.title}" (${agentName(from.harness)}, id ${from.id}). Not from ${from.owner_name.split(' ')[0]}: answer with session_message to that id if it needs an answer.\n\n${text}`

type Ctx = { sessionId?: string | null; args?: Record<string, unknown> }

export function registerWake({ db, agents, claude, notify, owe = () => {}, now = Date.now }: {
  db: Db; agents: AgentsService; claude: ClaudeService
  notify: (userId: number, kind: NotificationKind, n: { title: string; body?: string; url?: string; tag?: string }) => Promise<void>
  /** A delegated child woken this way owes its parent a report again (delegation.owe). */
  owe?: (sessionId: string) => void
  now?: () => number
}) {
  const userByName = db.prepare('select id, email, username, name, role from users where username = ? and disabled_at is null')
  const userOf = (username: string) => {
    const u = userByName.get(username) as User | undefined
    if (!u) throw new AppError(403, 'forbidden', 'Your DevDash account is disabled.')
    return u
  }
  // shortcut: counted in memory, so a server restart forgets them; fine for flood control, move to the db if it must hold longer.
  const hits = new Map<string, number[]>()
  const allow = (key: string, max: number) => {
    const t = now()
    const recent = (hits.get(key) ?? []).filter((at) => t - at < WINDOW_MS)
    if (recent.length >= max) return false
    hits.set(key, [...recent, t])
    return true
  }
  const hops = new Map<string, { n: number; at: number }>()

  /** One of the member's own sessions that isn't archived; the same answer for another's and for none (no probing). */
  function own(user: User, id: unknown, { cli = false } = {}) {
    if (typeof id !== 'string' || !id.trim()) throw new AppError(400, 'bad_args', 'Give the session id.')
    let s: SessionRow | undefined
    try { s = claude.session(user, id.trim()) } catch { s = undefined }
    if (!s || s.owner_id !== user.id) throw new AppError(404, 'not_found', `There is no session ${id.trim()} of yours.`)
    if (s.archived) throw new AppError(409, 'archived', `"${s.title}" is archived: bring it back in DevDash first.`)
    if (s.mode === 'cli' && !cli) throw new AppError(409, 'cli_mode', `"${s.title}" is open in its terminal (CLI): it takes messages again once it's back in Chat.`)
    return s
  }
  const text = (v: unknown) => {
    const t = typeof v === 'string' ? v.trim() : ''
    if (!t) throw new AppError(400, 'bad_args', 'Give the message.')
    return t.length > TEXT_MAX ? `${t.slice(0, TEXT_MAX - 1)}…` : t
  }
  async function deliver(user: User, s: SessionRow, message: string, out: SendOut = {}) {
    // by 'devdash': not the member's own word (autopilot, typed-only tools and Hamasa's follow-ups tell the difference).
    await claude.send(user, s.id, message, [], [], [], { by: 'devdash', out })
    owe(s.id)
    return out.queued ? `queued: "${s.title}" is busy and takes it after ${out.ahead ? `this turn and ${out.ahead} more` : 'this turn'}` : `"${s.title}" starts on it now`
  }

  /**
   * `devdash session send` and `after`, from any of the member's own processes (their agent's socket says who). `from`:
   * the DEVDASH_SESSION_ID the job inherited, i.e. the session that started it. `check`: only whether it could send.
   *
   * Gates. Codex (ownerOnly) keeps teammates out, not the owner: a job the member runs is their own automation, so it
   * reaches their own Codex sessions. Antigravity (soloAgent) takes only what its owner types, so a job reaches it only
   * when they opened it to automations, or when the job was started by that very session (its id in `from`): the session
   * waking itself with its own command's result, like its own background command would. `from` is the environment's
   * word, not proof (any process of the member can set it); the socket still guarantees it is the member's own account.
   * Teammates' words must not come back as the owner's: a guest turn needs the owner's approval to run `devdash session`
   * (apps/agent/src/guest.ts DRASTIC, a command-line check a script can get round), and while the session, or the one
   * the job came from, is in a teammate's turn, the news goes to the owner as a notification instead of into it. So does
   * news for a session open in its terminal, which takes no messages from DevDash, and for one a person stopped.
   */
  agents.onRpc('session.send', async (username, params) => {
    const p = (params ?? {}) as { id?: unknown; text?: unknown; from?: unknown; check?: unknown; after?: unknown }
    const user = userOf(username)
    const s = own(user, p.id, { cli: true })
    if (soloAgent(s.harness, claude.opened(user.id)) && p.from !== s.id) {
      throw new AppError(403, 'solo', `${agentName(s.harness)} sessions take only what you type, or a job started from that session itself. To let jobs and other sessions reach them, turn on "Let teammates and automations use my ${agentName(s.harness)} sessions" in Agent setup.`)
    }
    // An `after` job out for it: a session Hamasa follows isn't done while one runs (claude.background).
    if (p.after === 'start' || p.after === 'end') claude.job(s.id, p.after === 'start' ? 1 : -1)
    if (p.check) return { ok: true, title: s.title }
    const body = text(p.text)
    if (!allow(`job:${s.id}`, JOB_MAX)) throw new AppError(429, 'too_many', `Jobs sent "${s.title}" ${JOB_MAX} messages in the last 10 minutes: wait, or put it all in one.`)
    const from = typeof p.from === 'string' && p.from !== s.id ? (() => { try { return claude.session(user, p.from as string) } catch { return undefined } })() : undefined
    const aside = s.mode === 'cli' ? 'it is open in its terminal'
      : s.stopped_by ? 'it was stopped, and stays stopped until you resume it'
      : claude.teammateTurn(s) || (from && claude.teammateTurn(from)) ? "a teammate's request is running there" : null
    if (aside) {
      const line = body.split('\n')[0]!
      void notify(user.id, 'finished', { title: `Job · ${s.title}`, body: line.length > 200 ? `${line.slice(0, 199)}…` : line, url: `/sessions/${s.id}`, tag: `job:${s.id}` }).catch((err) => console.error('notify:', err))
      return { ok: true, title: s.title, note: `not sent into it, ${aside}: you got a notification instead` }
    }
    return { ok: true, title: s.title, note: await deliver(user, s, jobText(body)) }
  })

  // The tools every agent has (devdash.mjs). The calling session is the source: one of the member's own listed sessions
  // (not Hamasa's, which has session_send, nor a team role's or a delegated task's, which report through DevDash).
  const source = (username: string, c: Ctx) => {
    const user = userOf(username)
    const s = c.sessionId ? (() => { try { return claude.session(user, c.sessionId!) } catch { return undefined } })() : undefined
    if (!s || s.owner_id !== user.id || !s.listed) throw new AppError(403, 'not_here', `This works only in ${user.name.split(' ')[0]}'s own sessions (not Hamasa's, a team role's or a delegated task's).`)
    // A teammate's request must not reach the owner's other sessions, where it would run as the owner.
    if (claude.teammateTurn(s)) throw new AppError(403, 'teammate_turn', `This turn is a teammate's request: only ${user.name.split(' ')[0]}'s own turns message other sessions.`)
    return { user, s }
  }
  agents.onRpc('mcp.sessions_mine', (username, params) => {
    const { user, s } = source(username, (params ?? {}) as Ctx)
    const opened = claude.opened(user.id)
    return claude.list(user, false).filter((x) => x.owner.id === user.id && x.id !== s.id).slice(0, 50).map((x) => ({
      id: x.id, title: x.title, agent: x.harness, status: x.status, project: x.project?.slug ?? null, folder: x.worktree ?? x.cwd,
      ...(soloAgent(x.harness, opened) ? { messages: 'only what the person types' } : x.mode === 'cli' ? { messages: 'not while open in its terminal' } : {}),
    }))
  })
  // Stopping another of the member's own sessions, on any agent (Codex and Antigravity too: stopping is the safe
  // direction). Like their Stop button: it stays stopped until they write in it or resume it. Never a teammate's.
  agents.onRpc('mcp.session_interrupt', async (username, params) => {
    const c = (params ?? {}) as Ctx
    const { user, s } = source(username, c)
    const t = own(user, c.args?.id, { cli: true })
    if (t.id === s.id) throw new AppError(400, 'bad_args', 'That is this session: just end your turn.')
    if (!t.listed) throw new AppError(403, 'not_here', `"${t.title}" isn't one of the sessions in your list (Hamasa's, a team role's or a delegated task's): use the tools for those.`)
    await claude.interrupt(user, t.id, { hold: true })
    return `Stopped "${t.title}". It stays stopped until ${user.name.split(' ')[0]} writes in it or resumes it.`
  })
  agents.onRpc('mcp.session_message', async (username, params) => {
    const c = (params ?? {}) as Ctx
    const { user, s } = source(username, c)
    const a = c.args ?? {}
    const body = text(a.text)
    const t = own(user, a.id)
    if (t.id === s.id) throw new AppError(400, 'bad_args', 'That is this session: just carry on.')
    if (!t.listed) throw new AppError(403, 'not_here', `"${t.title}" isn't one of the sessions in your list (Hamasa's, a team role's or a delegated task's): use the tools for those.`)
    if (soloAgent(t.harness, claude.opened(user.id))) throw new AppError(403, 'solo', `${agentName(t.harness)} sessions take only what ${user.name.split(' ')[0]} types in them, unless they open it to automations in Agent setup.`)
    // How many sessions in a row passed this on without the member: their own message in the source starts again at 0.
    const was = hops.get(s.id)
    const n = (claude.typedByOwner(s.id) || !was || now() - was.at > HOP_MS ? 0 : was.n) + 1
    if (n > MAX_HOPS) throw new AppError(429, 'too_many_hops', `Your sessions have passed messages on ${MAX_HOPS} times without ${user.name.split(' ')[0]}: stop here and tell them where it stands.`)
    if (!allow(`pair:${s.id}:${t.id}`, PAIR_MAX)) throw new AppError(429, 'too_many', `This session sent "${t.title}" ${PAIR_MAX} messages in the last 10 minutes: wait for its answer.`)
    const out: SendOut = {}
    await deliver(user, t, peerText(s, body), out)
    hops.set(t.id, { n, at: now() })
    return `${sendNote(out)}. Its answer, if any, comes here the same way.`
  })
}
