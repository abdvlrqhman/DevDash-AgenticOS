import { createContext, useContext } from 'react'
import { queryOptions, useMutation, useQuery } from '@tanstack/react-query'
import { ChevronRight, Split } from 'lucide-react'
import { StatusLight } from '@/components/app/brand'
import { Button } from '@/components/ui/button'
import { api, unwrap } from '@/lib/api'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { modeLabel, relativeTime, sessionsQuery, STATUS_LABEL, type Session } from './data'
import { HARNESS, harnessOf } from './harness'

/** A session's delegations (the tasks it handed to other agents) and the session it was itself delegated from. */
export const delegationsQuery = (sessionId: string) => queryOptions({
  queryKey: ['claude', 'delegations', sessionId],
  queryFn: () => unwrap(api.api.delegation.sessions[':id'].$get({ param: { id: sessionId } })),
})
export type Delegation = Awaited<ReturnType<NonNullable<ReturnType<typeof delegationsQuery>['queryFn']>>>['children'][number]

/** What a delegation card in the transcript needs from its page: the cards by id, and how to open a child. */
export const DelegationCtx = createContext<{ byId: Map<number, Delegation>; isOwner: boolean; owner: string; open: (sessionId: string) => void } | null>(null)

const light = (s: string | null) => (s === 'working' ? 'live' : s === 'waiting' ? 'waiting' : s === 'error' ? 'error' : 'idle')
const STATE: Record<string, string> = { starting: 'Starting…', denied: 'Declined', failed: "Couldn't start", stopped: 'Stopped from here' }

/** One delegation in the parent's conversation: the agent, the task, its live status and cost; opens the child beside it. */
export function DelegationSlot({ id }: { id: number }) {
  const ctx = useContext(DelegationCtx)
  const d = ctx?.byId.get(id)
  // The child's live status comes with every session update (the shell keeps this list in step).
  const live = useQuery(sessionsQuery(false)).data?.sessions.find((x: Session) => x.id === d?.sessionId)
  if (!ctx || !d) return null
  const status = live?.status ?? d.status
  const running = status === 'working' || status === 'waiting'
  const label = d.state === 'asking' ? (ctx.isOwner ? 'Waiting for your OK' : `Waiting for ${ctx.owner}`)
    : STATE[d.state] ?? (status === 'archived' ? 'Archived' : status ? STATUS_LABEL[status as Session['status']] ?? status : '')
  const agent = HARNESS[harnessOf({ harness: d.agent })].label
  const body = (
    <>
      <div className="flex items-center gap-2">
        <Split className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium">{d.title}</span>
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <StatusLight state={d.state === 'asking' ? 'waiting' : d.state === 'started' ? light(status) : 'idle'} />{label}
        </span>
        {d.sessionId && <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
      </div>
      <p className="pl-6 text-xs text-muted-foreground">
        {[d.byHand ? `Handed to ${agent} by hand` : `Delegated to ${agent}`, relativeTime(d.createdAt), d.worktree === 'new' ? 'own worktree' : null,
          modeLabel(d.permissionMode), !running && d.cost ? `$${d.cost.toFixed(2)}` : null].filter(Boolean).join(' · ')}
      </p>
    </>
  )
  if (d.state === 'asking') return <Approval d={d} isOwner={ctx.isOwner}>{body}</Approval>
  const cls = 'flex w-full flex-col gap-1 rounded-xl border bg-surface px-3 py-2.5 text-start text-sm'
  return d.sessionId
    ? <button type="button" onClick={() => ctx.open(d.sessionId!)} className={cn(cls, 'transition-colors hover:bg-surface-2')} aria-label={`Open ${d.title}`}>{body}</button>
    : <div className={cls}>{body}</div>
}

/** An agent asks to hand a task to another: only the member allows it (never autopilot or a teammate). */
function Approval({ d, isOwner, children }: { d: Delegation; isOwner: boolean; children: React.ReactNode }) {
  const decide = useMutation({
    mutationFn: (allow: boolean) => unwrap(api.api.delegation[':id'].decide.$post({ param: { id: String(d.id) }, json: { allow } })),
    onError: (e) => toast.error(e.message),
  })
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-attention/50 bg-attention-soft px-3 py-2.5 text-sm">
      {children}
      {d.task && <p className="line-clamp-6 pl-6 whitespace-pre-wrap">{d.task}</p>}
      {d.model && <p className="pl-6 text-xs text-muted-foreground">Model: {d.model}</p>}
      {isOwner && (
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="outline" disabled={decide.isPending} onClick={() => decide.mutate(false)}>Deny</Button>
          <Button size="sm" disabled={decide.isPending} onClick={() => decide.mutate(true)}>Allow</Button>
        </div>
      )}
    </div>
  )
}
