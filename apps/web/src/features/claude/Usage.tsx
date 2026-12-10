import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ArrowUpRight, RotateCw } from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import { api, unwrap } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ErrorAlert } from '../auth/LoginPage'
import type { Harness } from './harness'
import { SessionUsage } from './SessionUsage'
import { LimitWindowRow } from './LimitWindowRow'
import {
  groupLimitWindows,
  providerColor,
  providerLabel,
  selectSessionLimitsForModel,
  t3UsageLimitsQuery,
  useLiveT3Usage,
} from './t3-usage'

type Limit = { kind: string; percent: number | null; severity?: string; resets_at: string | null; is_active?: boolean; scope?: { model?: { display_name?: string | null } | null } | null }
type Window = { utilization: number | null; resets_at: string | null } | null

export const usageQuery = (profile: string) => ({
  queryKey: ['claude', 'usage', profile],
  queryFn: () => unwrap(api.api.claude.usage[':profile'].$get({ param: { profile } })),
  staleTime: 60_000,
  refetchInterval: 120_000,
})

export const sessionUsageQuery = (id: string, working = false) => ({
  queryKey: ['claude', 'session-usage', id],
  queryFn: () => unwrap(api.api.claude.sessions[':id'].usage.$get({ param: { id } })),
  staleTime: working ? 1_500 : 8_000,
  refetchInterval: working ? 2_500 : 12_000,
})

function CodingSessionUsage({ id, working }: { id: string; working?: boolean }) {
  const q = useQuery(sessionUsageQuery(id, working))

  if (q.isPending) return <Skeleton className="h-10" />
  if (q.error) return <ErrorAlert error={q.error} />
  const u = q.data.usage
  const input = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens

  return <SessionUsage turns={u.turns} cost={u.cost} tokens={{ input, output: u.outputTokens }} />
}

function label(l: Limit) {
  if (l.kind === 'session') return '5-hour limit'
  if (l.kind === 'weekly_all') return 'Weekly, all models'
  if (l.kind === 'weekly_scoped') return `Weekly, ${l.scope?.model?.display_name ?? 'one model'}`
  return l.kind.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
}

function resets(iso: string | null) {
  if (!iso) return null
  const ms = new Date(iso).getTime() - Date.now()
  if (ms <= 0) return 'Resets now'
  const h = Math.floor(ms / 3_600_000)
  const m = Math.round((ms % 3_600_000) / 60_000)
  if (h < 24) return `Resets in ${h ? `${h} h ` : ''}${m} min`
  return `Resets ${new Date(iso).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`
}

export function PlanUsage({
  profile,
  sessionId,
  className,
  limits = true,
  harness,
  model,
  working,
}: {
  profile: string
  sessionId?: string
  className?: string
  limits?: boolean
  harness?: Harness
  model?: string | null
  working?: boolean
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-4', className)}>
      {sessionId && <CodingSessionUsage id={sessionId} working={working} />}
      {harness === 't3code' ? (
        <div className="flex flex-col gap-3">
          {sessionId && (
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">T3 Code limits</h3>
              <Link to="/usage" className="inline-flex items-center gap-0.5 text-xs font-medium text-foreground/80 transition-colors hover:text-foreground">
                Tokens &amp; price<ArrowUpRight className="size-3" />
              </Link>
            </div>
          )}
          <T3SessionLimits model={model} />
        </div>
      ) : (
        limits && (
          <div className="flex flex-col gap-3">
            {sessionId && <h3 className="text-xs font-medium text-muted-foreground">Plan limits</h3>}
            <PlanLimits profile={profile} />
          </div>
        )
      )}
    </div>
  )
}

function T3SessionLimits({ model }: { model?: string | null }) {
  useLiveT3Usage()
  const q = useQuery(t3UsageLimitsQuery())
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 10_000)
    return () => clearInterval(id)
  }, [])

  if (q.isPending) return <div className="flex flex-col gap-3">{[0, 1].map((i) => <Skeleton key={i} className="h-9" />)}</div>
  if (q.error) return <ErrorAlert error={q.error} />
  if (!q.data.connected) {
    return <p className="text-xs text-muted-foreground">T3 Code is not connected yet.</p>
  }

  const selected = selectSessionLimitsForModel(q.data.accounts, model, q.data.defaultModel)

  if (selected.kind === 'no_windows_for_provider') {
    const acct = selected.account
    const color = providerColor(acct?.driver ?? selected.driver, acct?.accentColor)
    const name = acct?.displayName || acct?.label || providerLabel(selected.driver)
    const msg = acct?.unavailable?.reason === 'probeFailed'
      ? (acct.unavailable.message || 'Could not read rate limits right now.')
      : selected.driver === 'opencode'
        ? 'No subscription rate limits (billed per token).'
        : (acct?.unavailable?.message || 'No rate-limit windows reported for this model.')
    return (
      <div className="flex min-w-0 flex-col gap-1.5 text-xs">
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 font-medium">
          <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
          <span className="shrink-0">{name}</span>
          {acct?.plan && <span className="min-w-0 truncate font-normal text-muted-foreground">· {acct.plan}</span>}
        </span>
        <p className="break-words text-muted-foreground">{msg}</p>
      </div>
    )
  }

  if (!selected.accounts.length) {
    return (
      <div className="flex flex-col gap-2 text-xs text-muted-foreground">
        <p>No live rate-limit windows reported by your T3 Code providers right now.</p>
        <Link to="/usage" className="inline-flex items-center gap-1 font-medium text-foreground hover:underline">
          Open T3 Usage<ArrowUpRight className="size-3" />
        </Link>
      </div>
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {q.data.refreshing && (
        <div className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <RotateCw className="size-3 animate-spin" />
          <span>Syncing live provider limits…</span>
        </div>
      )}
      {selected.accounts.map(({ account: acct, poolLabel, windows }) => {
        const color = providerColor(acct.driver, acct.accentColor)
        const groups = poolLabel ? null : groupLimitWindows(windows)
        const showGroups = !poolLabel && groups !== null && (groups.length > 1 || (groups.length === 1 && groups[0]!.group !== null))
        return (
          <div key={acct.id} className="flex min-w-0 flex-col gap-2.5">
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
                <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 font-medium">
                  <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
                  <span className="shrink-0">{acct.displayName || acct.label || providerLabel(acct.driver)}</span>
                  {acct.plan && <span className="min-w-0 truncate font-normal text-muted-foreground">· {acct.plan}</span>}
                </span>
                {acct.resetCredits && acct.resetCredits.availableCount > 0 && (
                  <Link to="/usage" search={{ tab: 'limits' }} className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground hover:text-foreground">
                    {acct.resetCredits.availableCount} reset{acct.resetCredits.availableCount === 1 ? '' : 's'}
                  </Link>
                )}
              </div>
              {poolLabel && (
                <span className="truncate pl-3.5 text-[11px] text-muted-foreground">{poolLabel}</span>
              )}
            </div>
            {showGroups ? (
              <div className="flex flex-col gap-3">
                {groups!.map((grp) => (
                  <div key={grp.key} className="flex flex-col gap-2">
                    {grp.group && <span className="text-[11px] font-medium text-muted-foreground">{grp.group}</span>}
                    <div className="flex flex-col gap-2.5">
                      {grp.windows.map((w) => (
                        <LimitWindowRow key={w.id} window={w} color={color} nowMs={nowMs} compact />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                {windows.map((w) => (
                  <LimitWindowRow key={w.id} window={w} color={color} nowMs={nowMs} compact />
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function PlanLimits({ profile }: { profile: string }) {
  const q = useQuery(usageQuery(profile))
  if (q.isPending) return <div className="flex flex-col gap-3">{[0, 1].map((i) => <Skeleton key={i} className="h-9" />)}</div>
  if (q.error) return <ErrorAlert error={q.error} />
  const u = q.data.usage
  if (!u.available || !u.limits) return <p className="text-muted-foreground">This profile has no plan limits to show (API key or another provider).</p>

  const raw = u.limits as Record<string, unknown>
  let limits = (Array.isArray(raw.limits) ? raw.limits : []) as Limit[]
  if (!limits.length) {
    const w = (k: string) => raw[k] as Window
    limits = [['session', w('five_hour')], ['weekly_all', w('seven_day')]]
      .filter(([, v]) => v)
      .map(([kind, v]) => ({ kind: kind as string, percent: (v as Window)!.utilization, resets_at: (v as Window)!.resets_at }))
  }
  return (
    <div className="flex flex-col gap-3">
      {limits.map((l) => {
        const pct = Math.min(100, Math.max(0, l.percent ?? 0))
        const hot = l.severity === 'critical' || pct >= 90
        return (
          <div key={l.kind} className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium">{label(l)}</span>
              <span className="tabular-nums text-muted-foreground">{Math.round(pct)}%</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div className={cn('h-full rounded-full transition-all', hot ? 'bg-destructive' : pct >= 75 ? 'bg-attention' : 'bg-foreground')} style={{ width: `${pct}%` }} />
            </div>
            {l.resets_at && <span className="text-xs text-muted-foreground">{resets(l.resets_at)}</span>}
          </div>
        )
      })}
    </div>
  )
}
