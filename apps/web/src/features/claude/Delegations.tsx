import { queryOptions, useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { ChevronUp, Split } from 'lucide-react'
import { StatusLight } from '@/components/app/brand'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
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

const light = (s: string | null) => (s === 'working' ? 'live' : s === 'waiting' ? 'waiting' : s === 'error' ? 'error' : 'idle')
const STATE: Record<string, string> = { starting: 'Starting…', denied: 'Declined', failed: "Couldn't start", stopped: 'Stopped from here' }
// Two letters each, so Claude Code and Codex don't share a "C".
const SHORT: Record<string, string> = { claude: 'CC', opencode: 'OC', codex: 'CX', antigravity: 'AG' }

/**
 * The tasks this session handed to other agents, as one pill in a row just above the message box: their agents stacked,
 * how many and how many are running. Its list (title, agent, status, cost) opens on hover with a mouse, on a tap on a
 * touch screen or with the keyboard; a row opens that task. One waiting for an OK is a card above the box instead, with
 * Allow and Deny, so it can't be missed. Running ones first, then the newest.
 */
export function DelegationTray({ children, isOwner, owner, open }: { children: Delegation[]; isOwner: boolean; owner: string; open: (sessionId: string) => void }) {
  // The children's live status comes with every session update (the shell keeps this list in step).
  const sessions = useQuery(sessionsQuery(false)).data?.sessions
  const [shown, setShown] = useState(false)
  const hide = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(hide.current), [])
  if (!children.length) return null
  const statusOf = (d: Delegation) => sessions?.find((x: Session) => x.id === d.sessionId)?.status ?? d.status
  const isRunning = (d: Delegation) => d.state === 'started' && ['working', 'waiting'].includes(statusOf(d) ?? '')
  const asking = children.filter((d) => d.state === 'asking')
  const rest = children.filter((d) => d.state !== 'asking').sort((a, b) => Number(isRunning(b)) - Number(isRunning(a)) || b.createdAt - a.createdAt)
  const running = rest.filter(isRunning).length
  // A mouse opens it by hovering (and it stays while the pointer is on the list); touch and keys open it with a tap or Enter.
  const hover = (show: boolean) => (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return
    clearTimeout(hide.current)
    if (show) setShown(true)
    else hide.current = setTimeout(() => setShown(false), 200)
  }
  return (
    <>
      {asking.length > 0 && <div className="mb-2 flex flex-col gap-2">{asking.map((d) => <Approval key={d.id} d={d} isOwner={isOwner} owner={owner} />)}</div>}
      {rest.length > 0 && (
        // Its own row above the box, never over the conversation: only its list, opened, covers anything.
        <div className="mb-1.5 flex justify-end">
          <Popover open={shown} onOpenChange={setShown}>
            <PopoverTrigger asChild onPointerEnter={hover(true)} onPointerLeave={hover(false)}>
              <button type="button" aria-label={`${rest.length} delegated ${rest.length === 1 ? 'task' : 'tasks'}${running ? `, ${running} running` : ''}`}
                className="flex h-9 items-center gap-2 rounded-full bg-surface/90 py-1 pr-3 pl-1.5 text-xs shadow-sm ring-1 ring-border backdrop-blur transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none data-[state=open]:bg-surface-2">
                <span className="flex -space-x-1" aria-hidden>
                  {rest.slice(0, 3).map((d) => (
                    <span key={d.id} className={cn('flex size-6 items-center justify-center rounded-full bg-surface-2 text-[8.5px] leading-none font-semibold tracking-tighter ring-2 ring-background',
                      isRunning(d) ? 'text-live' : statusOf(d) === 'error' || d.state === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>
                      {SHORT[d.agent] ?? '•'}
                    </span>
                  ))}
                  {rest.length > 3 && <span className="flex size-6 items-center justify-center rounded-full bg-surface-2 text-[8.5px] font-semibold tracking-tighter text-muted-foreground ring-2 ring-background">+{rest.length - 3}</span>}
                </span>
                <Split className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="whitespace-nowrap tabular-nums">
                  {rest.length}<span className="hidden sm:inline"> delegated</span>{running ? <> · <span className="text-live">{running} running</span></> : null}
                </span>
                <ChevronUp className="size-3.5 shrink-0 text-muted-foreground transition-transform [[data-state=open]_&]:rotate-180" aria-hidden />
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="end" className="w-80 max-w-[calc(100vw-1.5rem)] p-1.5" onOpenAutoFocus={(e) => e.preventDefault()}
              onPointerEnter={hover(true)} onPointerLeave={hover(false)}>
              <ul className="flex max-h-[min(22rem,50vh)] flex-col overflow-y-auto" aria-label="Delegated tasks">
                {rest.map((d) => <li key={d.id}><Row d={d} status={statusOf(d)} open={(id) => { setShown(false); open(id) }} /></li>)}
              </ul>
            </PopoverContent>
          </Popover>
        </div>
      )}
    </>
  )
}

/** One task in the list: its light and title, then its agent, status and cost; opens the child session. */
function Row({ d, status, open }: { d: Delegation; status: string | null; open: (sessionId: string) => void }) {
  const agent = HARNESS[harnessOf({ harness: d.agent })].label
  const label = STATE[d.state] ?? (status === 'archived' ? 'Archived' : status ? STATUS_LABEL[status as Session['status']] ?? status : '')
  const running = status === 'working' || status === 'waiting'
  const facts = [d.byHand ? `${agent}, by hand` : agent, label, relativeTime(d.createdAt), d.worktree === 'new' ? 'own worktree' : null,
    modeLabel(d.permissionMode), !running && d.cost ? `$${d.cost.toFixed(2)}` : null].filter(Boolean).join(' · ')
  return (
    <button type="button" disabled={!d.sessionId} onClick={() => d.sessionId && open(d.sessionId)}
      className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-start text-sm transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none disabled:opacity-60 [@media(pointer:coarse)]:py-2.5">
      <StatusLight state={d.state === 'started' ? light(status) : d.state === 'failed' ? 'error' : 'idle'} className="mt-1" />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{d.title}</span>
        <span className="block truncate text-xs text-muted-foreground">{facts}</span>
      </span>
    </button>
  )
}

/** An agent asks to hand a task to another: only the member allows it (never autopilot or a teammate). */
function Approval({ d, isOwner, owner }: { d: Delegation; isOwner: boolean; owner: string }) {
  const decide = useMutation({
    mutationFn: (allow: boolean) => unwrap(api.api.delegation[':id'].decide.$post({ param: { id: String(d.id) }, json: { allow } })),
    onError: (e) => toast.error(e.message),
  })
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-attention/50 bg-attention-soft px-3 py-2.5 text-sm">
      <div className="flex items-center gap-2">
        <Split className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium">{d.title}</span>
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <StatusLight state="waiting" />{isOwner ? `${HARNESS[harnessOf({ harness: d.agent })].label} waits for your OK` : `Waiting for ${owner}`}
        </span>
      </div>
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
