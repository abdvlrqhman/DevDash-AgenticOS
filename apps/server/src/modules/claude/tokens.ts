import type { Db } from '../../core/db.ts'
import { localParts } from '../../core/schedule.ts'

// A member's token use over the last 7, 30, 90 or 365 days, from the answers saved in claude_turns (every agent's
// Chat answers; a CLI session's work isn't seen by DevDash). Only the member's own sessions: their agent and their plan.

export const TOKEN_WINDOWS = [7, 30, 90, 365] as const
export type TokenWindow = (typeof TOKEN_WINDOWS)[number]

type Row = {
  created_at: number; ok: number; harness: string; model: string | null; project: string | null; source: string
  input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; turn_cost_usd: number | null
}
/** `answers`: turns that finished; `failed`: ones that errored or were stopped (their tokens still count). */
export type Tally = { input: number; output: number; cacheRead: number; cacheWrite: number; answers: number; failed: number; cost: number; costed: number }
export type Slice = Tally & { key: string; name: string }

const DAY = 86_400
const tally = (): Tally => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, answers: 0, failed: 0, cost: 0, costed: 0 })
function add(t: Tally, r: Row) {
  t.input += r.input_tokens
  t.output += r.output_tokens
  t.cacheRead += r.cache_read_tokens
  t.cacheWrite += r.cache_write_tokens
  if (r.ok) t.answers++
  else t.failed++
  if (r.turn_cost_usd !== null) { t.cost += r.turn_cost_usd; t.costed++ }
}
export const totalOf = (t: Tally) => t.input + t.output + t.cacheRead + t.cacheWrite

/** Groups rows by `keyOf`, biggest first. */
function slices(rows: Row[], keyOf: (r: Row) => [string, string]): Slice[] {
  const by = new Map<string, Slice>()
  for (const r of rows) {
    const [key, name] = keyOf(r)
    let s = by.get(key)
    if (!s) by.set(key, (s = { key, name, ...tally() }))
    add(s, r)
  }
  return [...by.values()].sort((a, b) => totalOf(b) - totalOf(a) || b.answers + b.failed - a.answers - a.failed)
}

/** The model as it's known to people: Claude Code saves `claude-opus-5-5[1m]`-style ids, others `provider/model`. */
const modelName = (m: string | null) => (m ? m.replace(/\[1m\]$/, '').replace(/^[a-z-]+\//, '') : 'Unknown')
const SOURCES: Record<string, string> = { session: 'Your sessions', assistant: 'Hamasa', delegated: 'Delegated tasks', proposal: 'Team roles' }

export function tokenUsage(db: Db, userId: number, days: TokenWindow, tz: string, nowMs = Date.now()) {
  const now = Math.floor(nowMs / 1000)
  // The window is whole local days, today included; the one before it (same length) is for the change since then.
  const todayStart = now - (localParts(tz, nowMs).minute * 60 + (now % 60))
  const from = todayStart - (days - 1) * DAY
  const prevFrom = from - days * DAY
  const rows = db.prepare(`
    select t.created_at, t.ok, s.harness, t.model, p.name as project, t.input_tokens, t.output_tokens, t.cache_read_tokens,
      t.cache_write_tokens, t.turn_cost_usd,
      case when s.origin_kind = 'assistant' then 'assistant' when s.origin_kind = 'proposal' then 'proposal'
        when exists (select 1 from claude_delegations d where d.child_id = s.id) then 'delegated' else 'session' end as source
    from claude_turns t join claude_sessions s on s.id = t.session_id left join projects p on p.id = s.project_id
    where s.owner_id = ? and t.created_at >= ? order by t.created_at`).all(userId, prevFrom) as Row[]
  const now_ = rows.filter((r) => r.created_at >= from)
  const previous = tally()
  for (const r of rows) if (r.created_at < from) add(previous, r)
  const totals = tally()
  for (const r of now_) add(totals, r)

  // Bars: a day each, or a week each over a year. Keyed by the local date the bar starts on.
  const step = days === 365 ? 7 : 1
  const buckets: { date: string; byHarness: Record<string, number> }[] = []
  for (let i = 0; i < Math.ceil(days / step); i++) {
    // Noon of each day, so a daylight-saving hour never lands it on the wrong date.
    buckets.push({ date: localParts(tz, (from + i * step * DAY + DAY / 2) * 1000).date, byHarness: {} })
  }
  const index = new Map(buckets.map((b, i) => [b.date, i]))
  for (const r of now_) {
    const date = localParts(tz, r.created_at * 1000).date
    // A date not in the list is inside a week bar (or a DST edge): the bar on or before it.
    let i = index.get(date)
    if (i === undefined) i = Math.min(buckets.length - 1, Math.max(0, Math.floor((r.created_at - from) / DAY / step)))
    const b = buckets[i]!.byHarness
    b[r.harness] = (b[r.harness] ?? 0) + r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_write_tokens
  }

  return {
    days, step, from, to: now, totals, previous, buckets,
    harnesses: slices(now_, (r) => [r.harness, r.harness]),
    models: slices(now_, (r) => [modelName(r.model), modelName(r.model)]).slice(0, 12),
    sources: slices(now_, (r) => [r.source, SOURCES[r.source] ?? r.source]),
    projects: slices(now_, (r) => [r.project ?? '', r.project ?? 'No project']).slice(0, 12),
  }
}
export type TokenUsage = ReturnType<typeof tokenUsage>
