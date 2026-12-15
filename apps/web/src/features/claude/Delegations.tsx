import { queryOptions, useMutation } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Bot, ChevronUp, Split } from 'lucide-react'
import { StatusLight } from '@/components/app/brand'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { api, unwrap } from '@/lib/api'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useNow } from '@/lib/use-now'
import { took } from './Blocks'
import { modeLabel, relativeTime, STATUS_LABEL, type Session } from './data'
import { HARNESS, harnessOf } from './harness'
import type { Subagent } from './transcript'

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
const isRunning = (d: Delegation) => d.state === 'starting' || (d.state === 'started' && ['working', 'waiting'].includes(d.status ?? ''))
const kindOf = (a: Subagent) => a.type.replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase())

type Agents = { children: Delegation[]; subagents: Subagent[]; open: (sessionId: string) => void; openSubagent: (a: Subagent) => void }
/** The delegations in the list (not the ones waiting for an OK), running ones first, then the newest; and what's still going. */
function sorted({ children, subagents }: Pick<Agents, 'children' | 'subagents'>) {
  const asking = children.filter((d) => d.state === 'asking')
  const delegated = children.filter((d) => d.state !== 'asking').sort((a, b) => Number(isRunning(b)) - Number(isRunning(a)) || b.createdAt - a.createdAt)
  const running = delegated.filter(isRunning).length + subagents.filter((a) => a.running).length
  return { asking, delegated, running, total: delegated.length + subagents.length, active: running > 0 || asking.length > 0 }
}

/**
 * The agents working for this session: the tasks it handed to other agents and its own Claude Code subagents. While
 * any runs (or a delegation waits for an OK), one pill in a row just above the message box: their agents stacked, how
 * many and how many are running. Once all are done the row goes and a chip under the box (AgentsChip) keeps them one tap
 * away; `chip`: that chip is there (the box has its footer row), else the pill stays. One waiting for an OK is a card
 * above the box instead, with Allow and Deny, so it can't be missed.
 */
export function DelegationTray({ isOwner, owner, chip, ...agents }: Agents & { isOwner: boolean; owner: string; chip: boolean }) {
  const { asking, delegated, running, total, active } = sorted(agents)
  return (
    <>
      {total > 0 && (active || !chip) && (
        // Its own row above the box, never over the conversation: only its list, opened, covers anything.
        <div className="mb-1.5 flex justify-end">
          <AgentList {...agents} delegated={delegated} align="end"
            label={`${total} ${total === 1 ? 'agent' : 'agents'}${running ? `, ${running} running` : ''}`}
            className="h-9 gap-2 bg-surface/90 py-1 pr-3 pl-1.5 shadow-sm ring-1 ring-border backdrop-blur hover:bg-surface-2 data-[state=open]:bg-surface-2">
            <span className="flex -space-x-1" aria-hidden>
              {[...delegated.filter(isRunning), ...agents.subagents.filter((a) => a.running), ...delegated.filter((d) => !isRunning(d)), ...agents.subagents.filter((a) => !a.running)].slice(0, 3).map((x) => (
                'toolUseId' in x
                  ? <span key={x.toolUseId} className={cn('flex size-6 items-center justify-center rounded-full bg-surface-2 ring-2 ring-background', x.running ? 'text-live' : x.failed ? 'text-destructive' : 'text-muted-foreground')}><Bot className="size-3.5" /></span>
                  : <span key={x.id} className={cn('flex size-6 items-center justify-center rounded-full bg-surface-2 text-[8.5px] leading-none font-semibold tracking-tighter ring-2 ring-background',
                    isRunning(x) ? 'text-live' : x.status === 'error' || x.state === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>{SHORT[x.agent] ?? '•'}</span>
              ))}
              {total > 3 && <span className="flex size-6 items-center justify-center rounded-full bg-surface-2 text-[8.5px] font-semibold tracking-tighter text-muted-foreground ring-2 ring-background">+{total - 3}</span>}
            </span>
            <span className="whitespace-nowrap tabular-nums">
              {total}<span className="hidden sm:inline"> {total === 1 ? 'agent' : 'agents'}</span>{running ? <> · <span className="text-live">{running} running</span></> : null}
            </span>
            <ChevronUp className="size-3.5 shrink-0 text-muted-foreground transition-transform [[data-state=open]_&]:rotate-180" aria-hidden />
          </AgentList>
        </div>
      )}
      {/* Under the pill, by the box: its opened list never sits over Allow and Deny. */}
      {asking.length > 0 && <div className="mb-2 flex flex-col gap-2">{asking.map((d) => <Approval key={d.id} d={d} isOwner={isOwner} owner={owner} />)}</div>}
    </>
  )
}

/** Under the message box, once every agent has finished: "3 agents", the same list on a tap, taking no room of its own. */
export function AgentsChip(agents: Agents) {
  const { delegated, total, active } = sorted(agents)
  if (!total || active) return null
  return (
    <AgentList {...agents} delegated={delegated} align="start" label={`${total} ${total === 1 ? 'agent' : 'agents'}, all finished`}
      className="h-6 gap-1.5 px-2 text-muted-foreground hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground">
      <Bot className="size-3.5" aria-hidden />{total} {total === 1 ? 'agent' : 'agents'}
    </AgentList>
  )
}

/** The trigger and its list: other agents' tasks, then subagents. Opens on hover with a mouse, on a tap or with Enter. */
function AgentList({ delegated, subagents, open, openSubagent, align, label, className, children }: Omit<Agents, 'children'> & {
  delegated: Delegation[]; align: 'start' | 'end'; label: string; className: string; children: React.ReactNode
}) {
  const [shown, setShown] = useState(false)
  const hide = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(hide.current), [])
  // A mouse opens it by hovering (and it stays while the pointer is on the list); touch and keys open it with a tap or Enter.
  const hover = (show: boolean) => (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return
    clearTimeout(hide.current)
    if (show) setShown(true)
    else hide.current = setTimeout(() => setShown(false), 200)
  }
  const pick = (fn: () => void) => { setShown(false); fn() }
  const heading = 'px-2.5 pt-1.5 pb-1 text-xs font-medium text-muted-foreground'
  return (
    <Popover open={shown} onOpenChange={setShown}>
      <PopoverTrigger asChild onPointerEnter={hover(true)} onPointerLeave={hover(false)}>
        <button type="button" aria-label={label}
          className={cn('flex items-center rounded-full text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none', className)}>
          {children}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align={align} className="w-80 max-w-[calc(100vw-1.5rem)] p-1.5" onOpenAutoFocus={(e) => e.preventDefault()}
        onPointerEnter={hover(true)} onPointerLeave={hover(false)}>
        <div className="flex max-h-[min(22rem,50vh)] flex-col overflow-y-auto">
          {delegated.length > 0 && <>
            <p className={heading} aria-hidden>Other agents</p>
            <ul aria-label="Other agents">{delegated.map((d) => <li key={d.id}><Row d={d} open={(id) => pick(() => open(id))} /></li>)}</ul>
          </>}
          {subagents.length > 0 && <>
            <p className={cn(heading, delegated.length > 0 && 'mt-1 border-t pt-2')} aria-hidden>Subagents</p>
            <ul aria-label="Subagents">{subagents.map((a) => <li key={a.toolUseId}><SubRow a={a} open={() => pick(() => openSubagent(a))} /></li>)}</ul>
          </>}
        </div>
      </PopoverContent>
    </Popover>
  )
}

const rowClass = 'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-start text-sm transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none disabled:opacity-60 [@media(pointer:coarse)]:py-2.5'

/** One task in the list: its light and title, then its agent, status and cost; opens the child session. */
function Row({ d, open }: { d: Delegation; open: (sessionId: string) => void }) {
  const status = d.status
  const agent = HARNESS[harnessOf({ harness: d.agent })].label
  const label = STATE[d.state] ?? (status === 'archived' ? 'Archived' : status ? STATUS_LABEL[status as Session['status']] ?? status : '')
  const running = status === 'working' || status === 'waiting'
  const now = useNow(running)
  // Cost before the rest, so a narrow list cuts the mode, not what it cost. Running: for how long since it was handed over.
  const facts = [d.byHand ? `${agent}, by hand` : agent, running ? `${label} for ${took(Math.max(0, Math.round(now / 1000 - d.createdAt)))}` : label,
    !running && d.cost ? `$${d.cost.toFixed(2)}` : null, relativeTime(d.createdAt),
    d.worktree === 'new' ? 'own worktree' : null, modeLabel(d.permissionMode)].filter(Boolean).join(' · ')
  return (
    <button type="button" disabled={!d.sessionId} onClick={() => d.sessionId && open(d.sessionId)} className={rowClass}>
      <StatusLight state={d.state === 'started' ? light(status) : d.state === 'failed' ? 'error' : 'idle'} className="mt-1" />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{d.title}</span>
        <span className="block truncate text-xs text-muted-foreground">{facts}</span>
      </span>
    </button>
  )
}

/** One of the session's subagents: what it was asked, its kind, whether it still runs and how many steps it took; opens its conversation. */
function SubRow({ a, open }: { a: Subagent; open: () => void }) {
  const now = useNow(a.running && !!a.startedAt)
  const secs = (to: number) => took(Math.max(0, Math.round((to - a.startedAt!) / 1000)))
  // How long: so far while it runs, the whole run once it answered (a background one's end isn't known here).
  const time = !a.startedAt ? null : a.running ? `for ${secs(now)}` : a.endedAt ? `in ${secs(a.endedAt)}` : null
  const facts = [kindOf(a), [a.running ? 'Running' : a.failed ? 'Stopped with an error' : 'Finished', time].filter(Boolean).join(' '), a.steps ? `${a.steps} ${a.steps === 1 ? 'step' : 'steps'}` : null].filter(Boolean).join(' · ')
  return (
    <button type="button" onClick={open} className={rowClass}>
      <StatusLight state={a.running ? 'live' : a.failed ? 'error' : 'idle'} className="mt-1" />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{a.description || kindOf(a)}</span>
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
