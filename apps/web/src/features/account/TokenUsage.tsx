import { useState, type ReactNode } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { ArrowDownRight, ArrowUpRight, ChevronRight } from 'lucide-react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Skeleton } from '@/components/ui/skeleton'
import { api, unwrap } from '@/lib/api'
import { cn } from '@/lib/utils'
import { HARNESS, HARNESSES, type Harness } from '../claude/harness'

// Your token use over a week, a month, 90 days or a year: every agent's Chat answers in your own sessions.

const WINDOWS = [{ days: '7', label: 'Week' }, { days: '30', label: 'Month' }, { days: '90', label: '90 days' }, { days: '365', label: 'Year' }] as const
type Days = (typeof WINDOWS)[number]['days']
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone

const tokensQuery = (days: Days) => ({
  queryKey: ['claude', 'tokens', days, tz],
  queryFn: () => unwrap(api.api.claude.tokens.$get({ query: { days, tz } })).then((r) => r.usage),
  staleTime: 60_000,
  placeholderData: keepPreviousData,
})
type Usage = Awaited<ReturnType<ReturnType<typeof tokensQuery>['queryFn']>>
type Tally = Usage['totals']
type Slice = Usage['harnesses'][number]

const total = (t: Tally) => t.input + t.output + t.cacheRead + t.cacheWrite
const big = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n))
const usd = (n: number) => (n >= 100 ? `$${Math.round(n).toLocaleString()}` : `$${n.toFixed(2)}`)
// The colour follows the agent, never its rank: the same agent is the same colour in every window.
const color = (h: string) => `var(--series-${HARNESSES.indexOf(h as Harness) + 1})`
const agentName = (h: string) => HARNESS[h as Harness]?.label ?? h
const dateLabel = (d: string, withYear = false) =>
  new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) })

export function TokenUsage() {
  const [days, setDays] = useState<Days>('30')
  const q = useQuery(tokensQuery(days))
  const u = q.data
  return (
    <div className="flex flex-col gap-5">
      <ToggleGroup type="single" spacing={1} value={days} onValueChange={(v) => v && setDays(v as Days)} aria-label="Period"
        className="w-full rounded-full bg-background p-1 sm:w-fit">
        {WINDOWS.map((w) => <ToggleGroupItem key={w.days} value={w.days} className="min-w-fit flex-1 rounded-full px-4">{w.label}</ToggleGroupItem>)}
      </ToggleGroup>
      {!u ? (q.isError ? <p className="text-sm text-destructive">Couldn't load your usage: {q.error.message}</p> : <Skeleton className="h-72 rounded-xl" />) : (
        <div className={cn('flex flex-col gap-6 transition-opacity', q.isPlaceholderData && 'opacity-60')}>
          <Headline u={u} />
          {u.totals.answers + u.totals.failed === 0 ? (
            <p className="text-sm text-muted-foreground">No answers in this period yet.</p>
          ) : (
            <>
              <Bars u={u} />
              <div className="flex flex-col gap-1">
                <Breakdown title="By agent" rows={u.harnesses} name={agentName} dot={color} open />
                <Breakdown title="By model" rows={u.models} />
                <Breakdown title="By where it ran" rows={u.sources} />
                <Breakdown title="By project" rows={u.projects} />
              </div>
            </>
          )}
          <p className="text-xs text-pretty text-muted-foreground">
            Answers in Chat in your own sessions, on every agent, Hamasa and delegated tasks included. Work in a
            session opened in the terminal (CLI) isn't seen by DevDash. Cost is what the answers would cost on the API, where
            the agent reports it; Codex and Antigravity don't.
          </p>
        </div>
      )}
    </div>
  )
}

/** The four numbers: tokens (and the change since the period before), output, answers and API-equivalent cost. */
function Headline({ u }: { u: Usage }) {
  const now = total(u.totals), before = total(u.previous)
  const change = before > 0 ? Math.round(((now - before) / before) * 100) : null
  const Arrow = change !== null && change < 0 ? ArrowDownRight : ArrowUpRight
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-4">
      <Stat label="Tokens" value={big(now)}
        sub={change !== null ? <span className="inline-flex items-center gap-0.5"><Arrow className="size-3" />{Math.abs(change)}% vs the {u.days} days before</span> : null} />
      <Stat label="Written by the model" value={big(u.totals.output)} sub={`${big(u.totals.input)} read fresh`} />
      <Stat label="Answers" value={u.totals.answers.toLocaleString()}
        sub={u.totals.failed ? `${u.totals.failed.toLocaleString()} more didn't finish` : `${big(u.totals.cacheRead)} read from cache`} />
      <Stat label="API equivalent" value={u.totals.costed ? usd(u.totals.cost) : '—'}
        sub={u.totals.costed < u.totals.answers + u.totals.failed ? `${(u.totals.answers + u.totals.failed - u.totals.costed).toLocaleString()} without a cost` : null} />
    </dl>
  )
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-2xl font-semibold tracking-tight tabular-nums">{value}</dd>
      {sub && <dd className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">{sub}</dd>}
    </div>
  )
}

/** Tokens per day (per week over a year), stacked by agent. Hover or tap a bar for its numbers. */
function Bars({ u }: { u: Usage }) {
  const [active, setActive] = useState<number | null>(null)
  const used = HARNESSES.filter((h) => u.buckets.some((b) => b.byHarness[h]))
  const sums = u.buckets.map((b) => Object.values(b.byHarness).reduce((a, n) => a + n, 0))
  const max = Math.max(...sums, 1)
  const many = u.buckets.length > 45
  const a = active !== null ? u.buckets[active] : null
  const unit = u.step === 7 ? 'Week of' : ''
  return (
    <figure className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <figcaption>Tokens per {u.step === 7 ? 'week' : 'day'}</figcaption>
        {used.length > 1 && (
          <ul className="flex flex-wrap gap-x-3 gap-y-1" aria-label="Agents">
            {used.map((h) => <li key={h} className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full" style={{ background: color(h) }} />{agentName(h)}</li>)}
          </ul>
        )}
      </div>
      <div className="relative mt-3">
        <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-border" />
        <span className="pointer-events-none absolute top-0 left-0 -translate-y-full pb-0.5 text-[10px] text-muted-foreground tabular-nums">{big(max)}</span>
        <div role="img" aria-label={`Tokens per ${u.step === 7 ? 'week' : 'day'}, stacked by agent`}
          className={cn('flex h-40 items-end', many ? 'gap-px' : 'gap-0.5')} onPointerLeave={() => setActive(null)}>
          {u.buckets.map((b, i) => (
            // The whole column is the hit target, not just the coloured part.
            <button type="button" key={b.date} aria-label={`${dateLabel(b.date)}: ${big(sums[i]!)} tokens`}
              className="group flex h-full min-w-0 flex-1 flex-col justify-end outline-none"
              onPointerEnter={() => setActive(i)} onFocus={() => setActive(i)} onClick={() => setActive(i)}>
              <span className={cn('flex flex-col-reverse gap-0.5 overflow-hidden rounded-t-[4px] transition-opacity', active !== null && active !== i && 'opacity-50')}
                style={{ height: `${(sums[i]! / max) * 100}%` }}>
                {HARNESSES.filter((h) => b.byHarness[h]).map((h) => (
                  <span key={h} className="w-full shrink-0" style={{ background: color(h), flexGrow: b.byHarness[h], minHeight: 1 }} />
                ))}
              </span>
              {!sums[i] && <span className="h-px w-full bg-border" />}
            </button>
          ))}
        </div>
        {a && active !== null && (
          <div className="pointer-events-none absolute bottom-full z-10 mb-2 w-max max-w-56 rounded-lg bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md ring-1 ring-border"
            style={{ left: `${((active + 0.5) / u.buckets.length) * 100}%`, transform: `translateX(-${Math.min(100, Math.max(0, ((active + 0.5) / u.buckets.length) * 100))}%)` }}>
            <div className="mb-1 font-medium">{unit} {dateLabel(a.date, u.days === 365)}</div>
            {HARNESSES.filter((h) => a.byHarness[h]).map((h) => (
              <div key={h} className="flex items-center gap-2 tabular-nums">
                <span className="size-2 rounded-full" style={{ background: color(h) }} />{agentName(h)}<span className="ml-auto pl-3">{big(a.byHarness[h]!)}</span>
              </div>
            ))}
            {!sums[active] && <div className="text-muted-foreground">Nothing</div>}
          </div>
        )}
      </div>
      <div className="flex justify-between text-[10px] text-muted-foreground tabular-nums">
        <span>{dateLabel(u.buckets[0]!.date, u.days === 365)}</span><span>{dateLabel(u.buckets.at(-1)!.date, u.days === 365)}</span>
      </div>
      <table className="sr-only">
        <caption>Tokens per {u.step === 7 ? 'week' : 'day'} by agent</caption>
        <thead><tr><th>{u.step === 7 ? 'Week of' : 'Day'}</th>{used.map((h) => <th key={h}>{agentName(h)}</th>)}</tr></thead>
        <tbody>{u.buckets.map((b) => <tr key={b.date}><td>{b.date}</td>{used.map((h) => <td key={h}>{b.byHarness[h] ?? 0}</td>)}</tr>)}</tbody>
      </table>
    </figure>
  )
}

const SHOWN = 3

/**
 * One way of cutting it, folded to a line (what leads, and how many there are) until opened: then each row's tokens
 * as a bar against the biggest, the top three first and the rest a tap away.
 */
function Breakdown({ title, rows, name = (k) => k, dot, open = false }: {
  title: string; rows: Slice[]; name?: (key: string) => string; dot?: (key: string) => string; open?: boolean
}) {
  const [all, setAll] = useState(false)
  const max = Math.max(...rows.map(total), 1)
  const label = (r: Slice) => (dot ? name(r.key) : r.name)
  const top = rows[0]
  return (
    <Collapsible defaultOpen={open} className="group/bd min-w-0">
      <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm outline-none hover:bg-background focus-visible:ring-2 focus-visible:ring-ring -mx-2 box-content">
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/bd:rotate-90" />
        <span className="font-medium">{title}</span>
        {top && (
          <span className="ml-auto min-w-0 truncate text-xs text-muted-foreground group-data-[state=open]/bd:hidden">
            {label(top)}{total(top) ? ` · ${big(total(top))}` : ''}{rows.length > 1 ? ` and ${rows.length - 1} more` : ''}
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="flex flex-col gap-2.5 pt-1 pb-3 pl-6">
          {(all ? rows : rows.slice(0, SHOWN)).map((r) => {
            const t = total(r)
            return (
              <li key={r.key} className="min-w-0">
                <div className="flex items-baseline gap-2 text-sm">
                  {dot && <span className="size-2 shrink-0 self-center rounded-full" style={{ background: dot(r.key) }} />}
                  <span className="min-w-0 truncate">{label(r)}</span>
                  <span className="ml-auto shrink-0 tabular-nums">{t ? big(t) : <span className="text-muted-foreground">not reported</span>}</span>
                </div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-background">
                  <div className="h-full rounded-full bg-foreground/70" style={{ width: `${(t / max) * 100}%`, ...(dot ? { background: dot(r.key) } : {}) }} />
                </div>
                <div className="mt-1 flex gap-3 text-xs text-muted-foreground tabular-nums">
                  <span>{r.answers.toLocaleString()} {r.answers === 1 ? 'answer' : 'answers'}</span>
                  {r.failed > 0 && <span>{r.failed.toLocaleString()} didn't finish</span>}
                  {t > 0 && <span>{big(r.output)} written</span>}
                  {r.costed > 0 && <span className="ml-auto">{usd(r.cost)}</span>}
                </div>
              </li>
            )
          })}
          {rows.length > SHOWN && (
            <li><button type="button" className="text-xs font-medium text-muted-foreground hover:text-foreground" onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show ${rows.length - SHOWN} more`}
            </button></li>
          )}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}
